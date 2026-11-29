// Demo-mode storage: the DocStore and Auth interfaces of docs/ARCHITECTURE.md §5 on top of Web Storage.
//
// The whole database is one JSON map { [documentPath]: data } saved under a single storage key
// ('af1.demo.db' by default). Its behaviour mimics Cloud Firestore closely, because the domain API
// (js/store/api.js) is tested on this store and then runs unchanged on Firestore:
// - paths: collections have an odd number of segments, documents an even one;
// - setDoc replaces the document, { merge: true } deep-merges plain objects (arrays are replaced);
// - updateDoc needs an existing document, accepts dotted field paths and replaces the fields it names;
// - sentinels (sentinels.js) are resolved when written, never stored, never accepted inside arrays;
// - batch() is all-or-nothing; transaction() buffers its writes, wants every read before the first write
//   and re-runs the function when a document it read changed before the commit (optimistic concurrency);
// - listeners get private deep copies asynchronously: once with the current state, then once per commit
//   that changes what they watch, also when another browser tab writes (through 'storage' events).
//
// The validation helpers are exported and reused by docstore-firebase.js, so both adapters accept and
// reject exactly the same writes, with the same Italian messages.

import { arrayUnion, sentinelKind } from './sentinels.js';

const DEFAULT_DB_KEY = 'af1.demo.db';
const USERS_KEY = 'af1.demo.users';
const SESSION_USER_KEY = 'af1.demo.currentUser';
const LAST_USER_KEY = 'af1.demo.lastUser';

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const RESERVED_NAME = /^__.*__$/;
const FIELD_PATH_FORBIDDEN = /[~*/[\]]/;
const MAX_NESTING = 20; // Firestore: maps and arrays can be nested at most 20 levels deep
const MAX_TRANSACTION_ATTEMPTS = 5; // same default as Firestore's runTransaction
const MAX_DEMO_NAME_LENGTH = 40;

/**
 * Storage interface shared by the demo store and the Firestore adapter (Firestore semantics).
 * Errors are Error objects with `code` ('invalid-argument', 'not-found', 'aborted', 'permission-denied', ...).
 * @typedef {object} DocStore
 * @property {(path: string) => Promise<object|null>} getDoc deep copy of the document with `id`, or null
 * @property {(path: string) => Promise<object[]>} getCollection direct documents of the collection (never those
 *   of its sub-collections), sorted by id, each with `id`
 * @property {(path: string, data: object, options?: { merge?: boolean }) => Promise<void>} setDoc replaces the
 *   document; with { merge: true } nested plain objects are merged (arrays and other values are replaced) and
 *   a missing document is created
 * @property {(path: string, patch: object) => Promise<void>} updateDoc 'not-found' if the document is missing;
 *   every key replaces one field ({ a: { b: 1 } } replaces the whole `a`), dotted keys ('submissions.2')
 *   address nested fields and create the missing maps
 * @property {(path: string) => Promise<void>} deleteDoc no-op when the document does not exist; documents of
 *   sub-collections are not deleted
 * @property {(ops: WriteOp[]) => Promise<void>} batch all-or-nothing, applied in order
 * @property {<T>(fn: (tx: Transaction) => Promise<T>|T) => Promise<T>} transaction writes are buffered and
 *   committed after `fn` resolves; `fn` may run again if a document it read changes ('aborted' after 5 runs)
 * @property {(path: string, onNext: (doc: object|null) => void, onError?: (err: Error) => void) => () => void}
 *   watchDoc first call asynchronous with the current state, then one call per change; returns unsubscribe
 * @property {(path: string, onNext: (docs: object[]) => void, onError?: (err: Error) => void) => () => void}
 *   watchCollection same as watchDoc for the direct documents of a collection
 * @property {() => string} newId 20 characters [A-Za-z0-9]
 */

/**
 * @typedef {{ type: 'set'|'update'|'delete', path: string, data?: object, merge?: boolean }} WriteOp
 */

/**
 * @typedef {object} Transaction
 * @property {(path: string) => Promise<object|null>} get every read must come before the first write
 * @property {(path: string, data: object, options?: { merge?: boolean }) => Transaction} set
 * @property {(path: string, patch: object) => Transaction} update
 * @property {(path: string) => Transaction} delete
 */

/**
 * @typedef {{ uid: string, displayName: string, email: string|null, photoURL: string|null }} AuthUser
 */

/**
 * A validated, privately owned copy of one write. Sentinels are kept (arrayUnion values are copied as well)
 * and Date objects have become milliseconds.
 * @typedef {{ type: 'set', path: string, merge: boolean, data: object }
 *   | { type: 'update', path: string, fields: Array<{ segments: string[], value: unknown }> }
 *   | { type: 'delete', path: string }} PreparedWrite
 */

// ---------------------------------------------------------------------------------------------------------
// Shared helpers (also used by docstore-firebase.js)
// ---------------------------------------------------------------------------------------------------------

/**
 * Builds an Error that carries a Firestore-style code.
 * @param {string} code e.g. 'invalid-argument', 'not-found', 'aborted', 'permission-denied'
 * @param {string} message user-facing message (Italian)
 * @param {unknown} [cause] underlying error, kept as `err.cause`
 * @returns {Error & { code: string }}
 */
export function storeError(code, message, cause) {
  const err = cause === undefined ? new Error(message) : new Error(message, { cause });
  err.code = code;
  return err;
}

/**
 * Random identifier in the style of Firestore auto-ids: characters from [A-Za-z0-9] drawn with
 * crypto.getRandomValues, using rejection sampling so that every character is equally likely.
 * @param {number} [length=20]
 * @returns {string}
 */
export function randomId(length = 20) {
  const limit = Math.floor(256 / ID_ALPHABET.length) * ID_ALPHABET.length;
  const bytes = new Uint8Array(Math.max(16, length * 2));
  let id = '';
  while (id.length < length) {
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && id.length < length; i += 1) {
      if (bytes[i] < limit) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
    }
  }
  return id;
}

/**
 * Validates a slash-separated path and returns its segments. Collection paths have an odd number of
 * segments ('leagues', 'leagues/abc/gps'), document paths an even one ('leagues/abc', 'leagues/abc/gps/1').
 * Segments cannot be empty, '.', '..' or of the reserved form '__name__' (Firestore rules).
 * @param {string} path
 * @param {'doc'|'collection'} [expected] kind required by the caller
 * @returns {string[]}
 * @throws {Error} code 'invalid-argument'
 */
export function parsePath(path, expected) {
  if (typeof path !== 'string' || path === '') {
    throw storeError('invalid-argument', `Percorso non valido (${describe(path)}): serve un testo come "leagues/abc".`);
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw storeError('invalid-argument', `Percorso non valido "${path}": contiene segmenti vuoti.`);
    }
    if (segment === '.' || segment === '..' || RESERVED_NAME.test(segment)) {
      throw storeError('invalid-argument', `Percorso non valido "${path}": il segmento "${segment}" non è ammesso.`);
    }
  }
  const kind = segments.length % 2 === 0 ? 'doc' : 'collection';
  if (expected && kind !== expected) {
    throw storeError(
      'invalid-argument',
      expected === 'doc'
        ? `"${path}" è il percorso di una collezione, non di un documento.`
        : `"${path}" è il percorso di un documento, non di una collezione.`
    );
  }
  return segments;
}

/**
 * Validates a dotted field path used as an updateDoc key ('submissions.2') and returns its segments.
 * @param {string} fieldPath
 * @returns {string[]}
 * @throws {Error} code 'invalid-argument'
 */
export function parseFieldPath(fieldPath) {
  if (typeof fieldPath !== 'string' || fieldPath === '') {
    throw storeError('invalid-argument', `Nome di campo non valido: ${describe(fieldPath)}.`);
  }
  if (FIELD_PATH_FORBIDDEN.test(fieldPath)) {
    throw storeError('invalid-argument', `Nome di campo non valido "${fieldPath}": non può contenere ~ * / [ ].`);
  }
  const segments = fieldPath.split('.');
  if (segments.some((segment) => segment === '')) {
    throw storeError(
      'invalid-argument',
      `Nome di campo non valido "${fieldPath}": non può iniziare o finire con un punto né contenere "..".`
    );
  }
  const reserved = segments.find((segment) => RESERVED_NAME.test(segment));
  if (reserved !== undefined) {
    throw storeError('invalid-argument', `Nome di campo non valido "${fieldPath}": "${reserved}" è un nome riservato.`);
  }
  return segments;
}

/**
 * Reads the `merge` flag of setDoc options, rejecting options this app does not support.
 * @param {{ merge?: boolean }|undefined|null} options
 * @returns {boolean}
 * @throws {Error} code 'invalid-argument'
 */
export function mergeOption(options) {
  if (options === undefined || options === null) return false;
  if (typeof options !== 'object') {
    throw storeError('invalid-argument', 'Opzioni di scrittura non valide: usa { merge: true }.');
  }
  if (hasOwn(options, 'mergeFields')) {
    throw storeError('invalid-argument', 'L’opzione mergeFields non è supportata: usa { merge: true }.');
  }
  return Boolean(options.merge);
}

/**
 * Validates one write the way Firestore does and returns a private deep copy of it.
 * Accepted values: null, booleans, strings, finite numbers, Date (stored as ms), arrays and plain objects,
 * plus the sentinels of sentinels.js outside arrays. Rejected (code 'invalid-argument'): undefined, NaN and
 * Infinity, functions, class instances, arrays directly inside arrays, empty or reserved ('__x__') keys,
 * nesting deeper than 20 levels, deleteField() in a plain set or nested inside an update value, and
 * overlapping update paths ('a' together with 'a.b').
 * @param {WriteOp} op
 * @returns {PreparedWrite}
 * @throws {Error} code 'invalid-argument'
 */
export function prepareWrite(op) {
  if (!op || typeof op !== 'object') {
    throw storeError('invalid-argument', 'Operazione di scrittura non valida.');
  }
  const { type, path } = op;
  if (type !== 'set' && type !== 'update' && type !== 'delete') {
    throw storeError('invalid-argument', `Tipo di operazione sconosciuto: ${describe(type)} (ammessi: set, update, delete).`);
  }
  parsePath(path, 'doc');
  if (type === 'delete') return { type, path };

  const data = op.data;
  if (!isPlainObject(data) || sentinelKind(data) !== null) {
    throw storeError('invalid-argument', `Dati non validi per ${path}: serve un oggetto con i campi del documento.`);
  }
  if (type === 'set') {
    const merge = Boolean(op.merge);
    const ctx = { path, mode: merge ? 'merge' : 'set' };
    return { type, path, merge, data: copyValue(data, ctx, '', false, false, 0) };
  }

  const ctx = { path, mode: 'update' };
  const fields = [];
  for (const key of Object.keys(data)) {
    const segments = parseFieldPath(key);
    const raw = data[key];
    // deleteField() is allowed only as the direct value of an update key (Firestore rule).
    const value = sentinelKind(raw) === 'delete' ? raw : copyValue(raw, ctx, key, false, false, segments.length);
    fields.push({ segments, value });
  }
  for (let i = 0; i < fields.length; i += 1) {
    for (let j = i + 1; j < fields.length; j += 1) {
      const a = fields[i].segments;
      const b = fields[j].segments;
      if (isPrefix(a, b) || isPrefix(b, a)) {
        throw storeError(
          'invalid-argument',
          `Dati non validi per ${path}: i campi "${a.join('.')}" e "${b.join('.')}" si sovrappongono.`
        );
      }
    }
  }
  return { type, path, fields };
}

/**
 * In-memory stand-in for Web Storage ({ getItem, setItem, removeItem, clear, key, length }), used when the
 * browser blocks localStorage/sessionStorage and handy in tests.
 * @param {Record<string, string>} [initial] initial content
 * @returns {{ getItem(key: string): string|null, setItem(key: string, value: string): void,
 *   removeItem(key: string): void, clear(): void, key(index: number): string|null, readonly length: number }}
 */
export function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [String(k), String(v)]));
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => {
      map.set(String(k), String(v));
    },
    removeItem: (k) => {
      map.delete(String(k));
    },
    clear: () => {
      map.clear();
    },
    key: (index) => {
      const keys = [...map.keys()];
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    get length() {
      return map.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Local DocStore
// ---------------------------------------------------------------------------------------------------------

/**
 * Creates the demo DocStore. The database is kept as JSON in `storage` under `key`; every operation reads the
 * current content (cached while unchanged), so several instances or tabs sharing the storage stay consistent.
 * @param {object} [options]
 * @param {{ getItem(key: string): string|null, setItem(key: string, value: string): void }} [options.storage]
 *   defaults to window.localStorage
 * @param {() => number} [options.now] clock used for SERVER_TIME (ms since epoch)
 * @param {string} [options.key='af1.demo.db'] storage key of the database
 * @param {boolean} [options.listenStorageEvents=true] refresh listeners on window 'storage' events (other tabs)
 * @returns {DocStore}
 */
export function createLocalDocStore({
  storage = globalThis.localStorage,
  now = () => Date.now(),
  key = DEFAULT_DB_KEY,
  listenStorageEvents = true,
} = {}) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    throw storeError('invalid-argument', 'Archivio non valido: servono i metodi getItem e setItem.');
  }
  if (typeof now !== 'function') throw storeError('invalid-argument', 'L’orologio (now) deve essere una funzione.');
  if (typeof key !== 'string' || key === '') throw storeError('invalid-argument', 'La chiave del database non è valida.');

  let cachedRaw; // raw JSON last read or written (undefined = nothing cached yet)
  let cachedDb = {}; // parsed database for cachedRaw: treated as immutable, commits build a new map
  const listeners = new Set();
  let storageHandler = null;

  function readDb() {
    let raw;
    try {
      raw = storage.getItem(key);
    } catch (err) {
      throw storeError('unavailable', 'Impossibile leggere i dati della demo salvati nel browser.', err);
    }
    if (raw === cachedRaw) return cachedDb;
    let db = {};
    if (typeof raw === 'string' && raw !== '') {
      try {
        db = sanitizeDb(JSON.parse(raw));
      } catch {
        db = {}; // corrupted demo data: start again from an empty database instead of failing forever
      }
    }
    cachedRaw = raw;
    cachedDb = db;
    return db;
  }

  function writeDb(next) {
    const raw = JSON.stringify(next);
    try {
      storage.setItem(key, raw);
    } catch (err) {
      if (err && err.name === 'QuotaExceededError') {
        throw storeError(
          'resource-exhausted',
          'Spazio di archiviazione del browser esaurito: impossibile salvare i dati della demo.',
          err
        );
      }
      throw storeError('unavailable', 'Impossibile salvare i dati della demo nel browser.', err);
    }
    cachedRaw = raw;
    cachedDb = next;
  }

  /**
   * Applies prepared writes atomically: either every write is stored or none is.
   * @param {PreparedWrite[]} writes
   * @param {Map<string, string>} [reads] transaction reads (path → JSON when read) that must be unchanged
   */
  function commit(writes, reads) {
    const db = readDb();
    if (reads) {
      for (const [path, json] of reads) {
        if (docJson(db, path) !== json) {
          throw storeError('aborted', 'Operazione annullata perché i dati sono cambiati nel frattempo: riprova.');
        }
      }
    }
    if (writes.length === 0) return;
    const at = now();
    const next = { ...db };
    const touched = new Set();
    for (const write of writes) {
      const current = hasOwn(next, write.path) ? next[write.path] : null;
      const doc = applyWrite(current, write, at);
      if (doc === null) delete next[write.path];
      else next[write.path] = doc;
      touched.add(write.path);
    }
    writeDb(next);
    notify(next, touched);
  }

  // ---- listeners -------------------------------------------------------------------------------------

  function snapshotJson(listener, db) {
    if (listener.kind === 'doc') {
      return hasOwn(db, listener.path) ? JSON.stringify(withId(listener.id, db[listener.path])) : 'null';
    }
    return JSON.stringify(collectionDocs(db, listener.path));
  }

  function deliverIfChanged(listener, db) {
    const json = snapshotJson(listener, db);
    if (json === listener.lastJson) return;
    listener.lastJson = json;
    // One microtask per delivery: every callback gets its own fresh copy of the state of this commit.
    queueMicrotask(() => {
      if (listener.active) listener.onNext(JSON.parse(json));
    });
  }

  function affects(listener, touched) {
    if (listener.kind === 'doc') return touched.has(listener.path);
    for (const path of touched) {
      if (path.slice(0, path.lastIndexOf('/')) === listener.path) return true;
    }
    return false;
  }

  function notify(db, touched) {
    for (const listener of [...listeners]) {
      if (touched && !affects(listener, touched)) continue;
      deliverIfChanged(listener, db);
    }
  }

  function detach(listener) {
    if (!listener.active) return;
    listener.active = false;
    listeners.delete(listener);
    if (listeners.size === 0) stopStorageEvents();
  }

  function fail(listener, err) {
    detach(listener);
    queueMicrotask(() => {
      if (listener.unsubscribed) return;
      if (listener.onError) listener.onError(err);
      else console.error(err);
    });
  }

  function refreshAll() {
    let db;
    try {
      db = readDb();
    } catch (err) {
      for (const listener of [...listeners]) fail(listener, err);
      return;
    }
    notify(db, null);
  }

  function startStorageEvents() {
    if (!listenStorageEvents || storageHandler || typeof globalThis.addEventListener !== 'function') return;
    storageHandler = (event) => {
      if (event.key !== null && event.key !== key) return; // key null = the other tab cleared the storage
      if (event.storageArea && event.storageArea !== storage) return;
      refreshAll();
    };
    globalThis.addEventListener('storage', storageHandler);
  }

  function stopStorageEvents() {
    if (!storageHandler) return;
    globalThis.removeEventListener('storage', storageHandler);
    storageHandler = null;
  }

  function listen(kind, path, onNext, onError) {
    const segments = parsePath(path, kind);
    if (typeof onNext !== 'function') {
      throw storeError('invalid-argument', 'Serve una funzione da chiamare a ogni aggiornamento.');
    }
    const listener = {
      kind,
      path,
      id: segments[segments.length - 1],
      onNext,
      onError: typeof onError === 'function' ? onError : null,
      lastJson: undefined,
      active: true,
      unsubscribed: false,
    };
    listeners.add(listener);
    startStorageEvents();
    try {
      deliverIfChanged(listener, readDb());
    } catch (err) {
      fail(listener, err);
    }
    return () => {
      listener.unsubscribed = true;
      detach(listener);
    };
  }

  // ---- transactions ----------------------------------------------------------------------------------

  function openTransaction() {
    const reads = new Map(); // path → JSON of the document at its first read ('null' = missing)
    const writes = [];
    const written = new Set();
    let closed = false;
    const state = {
      reads,
      writes,
      failure: null,
      handle: null,
      close: () => {
        closed = true;
      },
    };
    const ensureOpen = () => {
      if (closed) throw storeError('failed-precondition', 'La transazione è già conclusa e non si può più usare.');
    };
    const handle = {
      async get(path) {
        ensureOpen();
        const segments = parsePath(path, 'doc');
        if (writes.length > 0) {
          // Like Firestore, the error also fails the transaction when the function catches it.
          state.failure = storeError('invalid-argument', 'In una transazione tutte le letture devono precedere le scritture.');
          throw state.failure;
        }
        const json = docJson(readDb(), path);
        if (!reads.has(path)) reads.set(path, json);
        return json === 'null' ? null : withId(segments[segments.length - 1], JSON.parse(json));
      },
      set(path, data, options) {
        ensureOpen();
        writes.push(prepareWrite({ type: 'set', path, data, merge: mergeOption(options) }));
        written.add(path);
        return handle;
      },
      update(path, patch) {
        ensureOpen();
        const write = prepareWrite({ type: 'update', path, data: patch });
        if (reads.get(path) === 'null' && !written.has(path)) {
          throw storeError('not-found', `Documento non trovato: ${path}.`);
        }
        writes.push(write);
        written.add(path);
        return handle;
      },
      delete(path) {
        ensureOpen();
        writes.push(prepareWrite({ type: 'delete', path }));
        written.add(path);
        return handle;
      },
    };
    state.handle = handle;
    return state;
  }

  async function transaction(fn) {
    if (typeof fn !== 'function') throw storeError('invalid-argument', 'transaction() richiede una funzione.');
    for (let attempt = 1; ; attempt += 1) {
      const tx = openTransaction();
      let result;
      try {
        result = await fn(tx.handle);
        if (tx.failure) throw tx.failure;
      } finally {
        tx.close();
      }
      try {
        commit(tx.writes, tx.reads);
        return result;
      } catch (err) {
        // 'aborted' only comes from the read check: a document read by fn changed, so run fn again.
        if (err && err.code === 'aborted' && attempt < MAX_TRANSACTION_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  // ---- public API ------------------------------------------------------------------------------------

  return {
    async getDoc(path) {
      const segments = parsePath(path, 'doc');
      const db = readDb();
      return hasOwn(db, path) ? withId(segments[segments.length - 1], cloneJson(db[path])) : null;
    },
    async getCollection(path) {
      parsePath(path, 'collection');
      return cloneJson(collectionDocs(readDb(), path));
    },
    async setDoc(path, data, options) {
      commit([prepareWrite({ type: 'set', path, data, merge: mergeOption(options) })]);
    },
    async updateDoc(path, patch) {
      commit([prepareWrite({ type: 'update', path, data: patch })]);
    },
    async deleteDoc(path) {
      commit([prepareWrite({ type: 'delete', path })]);
    },
    async batch(ops) {
      if (!Array.isArray(ops)) throw storeError('invalid-argument', 'batch() richiede un elenco di operazioni.');
      commit(ops.map((op) => prepareWrite(op)));
    },
    transaction,
    watchDoc(path, onNext, onError) {
      return listen('doc', path, onNext, onError);
    },
    watchCollection(path, onNext, onError) {
      return listen('collection', path, onNext, onError);
    },
    newId() {
      return randomId();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Demo Auth
// ---------------------------------------------------------------------------------------------------------

/**
 * Creates the demo Auth: fake users without passwords, persisted in `storage` ('af1.demo.users').
 * The signed-in user is per browser tab (`session` key 'af1.demo.currentUser'); a new tab starts as the last
 * user chosen in any tab ('af1.demo.lastUser'), so two tabs can play as two different people.
 * @param {object} [options]
 * @param {{ getItem(key: string): string|null, setItem(key: string, value: string): void,
 *   removeItem(key: string): void }} [options.storage] shared storage, defaults to window.localStorage
 * @param {{ getItem(key: string): string|null, setItem(key: string, value: string): void }} [options.session]
 *   per-tab storage, defaults to window.sessionStorage
 * The e-mail link methods accept the arguments of the Firebase adapter and ignore them (no e-mails in demo mode).
 * @returns {{ mode: 'demo', current(): AuthUser|null, onChange(cb: (user: AuthUser|null) => void): () => void,
 *   signInWithGoogle(): Promise<never>, sendEmailLink(email: string, options?: { next?: string }): Promise<never>,
 *   completeEmailLink(askEmail?: () => Promise<string>): Promise<false>, signOut(): Promise<void>,
 *   demoUsers(): AuthUser[], demoCreateUser(displayName: string): AuthUser, demoSwitch(uid: string): AuthUser }}
 */
export function createDemoAuth({ storage = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
  const listeners = new Set();

  function persist(target, k, value) {
    try {
      if (value === null) target.removeItem(k);
      else target.setItem(k, value);
    } catch (err) {
      throw storeError('unavailable', 'Impossibile salvare gli utenti demo nel browser.', err);
    }
  }

  function readUsers() {
    let list;
    try {
      list = JSON.parse(safeGet(storage, USERS_KEY) || '[]');
    } catch {
      return [];
    }
    if (!Array.isArray(list)) return [];
    return list
      .filter((u) => u && typeof u.uid === 'string' && u.uid !== '' && typeof u.displayName === 'string')
      .map((u) => ({ uid: u.uid, displayName: u.displayName, email: null, photoURL: null }));
  }

  function findUser(uid) {
    return (uid && readUsers().find((u) => u.uid === uid)) || null;
  }

  function safeGet(target, k) {
    try {
      return target.getItem(k);
    } catch {
      return null;
    }
  }

  function restoreUid() {
    const tabUid = safeGet(session, SESSION_USER_KEY);
    if (tabUid !== null) return tabUid || null; // '' = this tab signed out explicitly
    const last = safeGet(storage, LAST_USER_KEY);
    if (!last) return null;
    try {
      session.setItem(SESSION_USER_KEY, last); // pin it: later choices in other tabs must not change this tab
    } catch {
      // per-tab persistence unavailable: the choice lasts until the page is reloaded
    }
    return last;
  }

  let currentUid = restoreUid();

  function current() {
    return findUser(currentUid);
  }

  function emit(user) {
    for (const listener of [...listeners]) {
      queueMicrotask(() => {
        if (listener.active) listener.cb(user ? { ...user } : null);
      });
    }
  }

  function setCurrent(uid) {
    const before = current();
    const previousUid = currentUid;
    persist(session, SESSION_USER_KEY, uid || '');
    if (uid) persist(storage, LAST_USER_KEY, uid);
    else if (previousUid && safeGet(storage, LAST_USER_KEY) === previousUid) persist(storage, LAST_USER_KEY, null);
    currentUid = uid || null;
    const after = current();
    if ((before && before.uid) !== (after && after.uid)) emit(after);
  }

  return {
    mode: 'demo',
    current,
    onChange(cb) {
      if (typeof cb !== 'function') throw storeError('invalid-argument', 'onChange richiede una funzione.');
      const listener = { cb, active: true };
      listeners.add(listener);
      const user = current();
      queueMicrotask(() => {
        if (listener.active) cb(user);
      });
      return () => {
        listener.active = false;
        listeners.delete(listener);
      };
    },
    async signInWithGoogle() {
      throw storeError(
        'unsupported',
        'In modalità demo non si accede con Google: scegli un giocatore demo oppure creane uno nuovo.'
      );
    },
    async sendEmailLink() {
      throw storeError(
        'unsupported',
        'In modalità demo non si accede con l’email: scegli un giocatore demo oppure creane uno nuovo.'
      );
    },
    async completeEmailLink() {
      return false;
    },
    async signOut() {
      setCurrent(null);
    },
    demoUsers() {
      return readUsers();
    },
    demoCreateUser(displayName) {
      const name = typeof displayName === 'string' ? displayName.trim().replace(/\s+/g, ' ') : '';
      if (name === '') throw storeError('invalid-argument', 'Scrivi il nome del giocatore demo.');
      if (name.length > MAX_DEMO_NAME_LENGTH) {
        throw storeError('invalid-argument', `Il nome può avere al massimo ${MAX_DEMO_NAME_LENGTH} caratteri.`);
      }
      const user = { uid: `demo_${randomId()}`, displayName: name, email: null, photoURL: null };
      persist(storage, USERS_KEY, JSON.stringify([...readUsers(), user]));
      setCurrent(user.uid);
      return { ...user };
    },
    demoSwitch(uid) {
      const user = typeof uid === 'string' ? findUser(uid) : null;
      if (!user) throw storeError('not-found', 'Giocatore demo non trovato.');
      setCurrent(user.uid);
      return user;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------------------------------------

function hasOwn(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k);
}

function own(obj, k) {
  return hasOwn(obj, k) ? obj[k] : undefined;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value);
  return Array.isArray(value) ? 'array' : typeof value === 'function' ? 'funzione' : 'oggetto';
}

function isPrefix(a, b) {
  return a.length <= b.length && a.every((segment, i) => segment === b[i]);
}

function isDocPath(path) {
  const segments = path.split('/');
  return (
    segments.length % 2 === 0 &&
    segments.every((s) => s !== '' && s !== '.' && s !== '..' && !RESERVED_NAME.test(s))
  );
}

function sanitizeDb(parsed) {
  const db = {};
  if (!isPlainObject(parsed)) return db;
  for (const path of Object.keys(parsed)) {
    if (isDocPath(path) && isPlainObject(parsed[path])) db[path] = parsed[path];
  }
  return db;
}

function docJson(db, path) {
  return hasOwn(db, path) ? JSON.stringify(db[path]) : 'null';
}

function withId(id, data) {
  const out = { id };
  for (const k of Object.keys(data)) {
    if (k !== 'id') out[k] = data[k]; // the id always comes from the path
  }
  return out;
}

function compareIds(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function collectionDocs(db, collectionPath) {
  const prefix = `${collectionPath}/`;
  const ids = [];
  for (const path of Object.keys(db)) {
    if (path.startsWith(prefix) && !path.includes('/', prefix.length)) ids.push(path.slice(prefix.length));
  }
  ids.sort(compareIds);
  return ids.map((id) => withId(id, db[prefix + id]));
}

function jsonEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => hasOwn(b, k) && jsonEqual(a[k], b[k]));
}

function invalidData(ctx, label, detail) {
  const where = label ? ` (campo "${label}")` : '';
  return storeError('invalid-argument', `Dati non validi per ${ctx.path}${where}: ${detail}.`);
}

function constructorName(value) {
  const ctor = value && value.constructor;
  return (typeof ctor === 'function' && ctor.name) || 'sconosciuto';
}

/**
 * Deep-copies a value being written, validating it like Firestore.
 * @param {unknown} value
 * @param {{ path: string, mode: 'set'|'merge'|'update' }} ctx
 * @param {string} label field name for error messages
 * @param {boolean} underArray somewhere inside an array (sentinels are not allowed there)
 * @param {boolean} arrayElement direct element of an array (arrays are not allowed there)
 * @param {number} depth nesting level of `value` (document root = 0)
 */
function copyValue(value, ctx, label, underArray, arrayElement, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw invalidData(ctx, label, `il numero ${value} non è ammesso`);
    return value;
  }
  if (type === 'undefined') {
    throw invalidData(ctx, label, 'il valore undefined non è ammesso (usa null oppure ometti il campo)');
  }
  if (type !== 'object') throw invalidData(ctx, label, `i valori di tipo ${type} non sono ammessi`);

  const kind = sentinelKind(value);
  if (kind !== null) {
    if (underArray) {
      throw invalidData(ctx, label, 'SERVER_TIME, timestamp(), arrayUnion() e deleteField() non possono stare dentro un array');
    }
    if (kind === 'delete') {
      if (ctx.mode === 'merge') return value;
      throw invalidData(
        ctx,
        label,
        ctx.mode === 'update'
          ? 'in updateDoc deleteField() va usato come valore diretto di un campo, ad esempio { "a.b": deleteField() }'
          : 'deleteField() si può usare solo in updateDoc o in setDoc con { merge: true }'
      );
    }
    if (kind === 'arrayUnion') {
      const items = Array.isArray(value.values) ? value.values : [];
      return arrayUnion(...items.map((item) => copyValue(item, ctx, label, true, true, depth + 1)));
    }
    return value; // SERVER_TIME and timestamp(ms) are frozen markers: safe to share
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw invalidData(ctx, label, 'data non valida');
    return ms;
  }
  if (depth > MAX_NESTING) {
    throw invalidData(ctx, label, `troppi livelli annidati (al massimo ${MAX_NESTING})`);
  }
  if (Array.isArray(value)) {
    if (arrayElement) throw invalidData(ctx, label, 'un array non può contenere direttamente altri array');
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = copyValue(value[i], ctx, `${label}[${i}]`, true, true, depth + 1);
    }
    return out;
  }
  if (!isPlainObject(value)) {
    throw invalidData(ctx, label, `gli oggetti di tipo ${constructorName(value)} non sono ammessi`);
  }
  const out = {};
  for (const k of Object.keys(value)) {
    const childLabel = label ? `${label}.${k}` : k;
    if (k === '') throw invalidData(ctx, label, 'i nomi dei campi non possono essere vuoti');
    if (RESERVED_NAME.test(k)) {
      throw invalidData(ctx, childLabel, 'i nomi che iniziano e finiscono con "__" sono riservati');
    }
    out[k] = copyValue(value[k], ctx, childLabel, underArray, false, depth + 1);
  }
  return out;
}

/** Replaces SERVER_TIME, timestamp(ms) and arrayUnion(...) in a value that is written as a whole. */
function resolveValue(value, at) {
  switch (sentinelKind(value)) {
    case 'serverTime':
      return at;
    case 'timestamp':
      return value.ms;
    case 'arrayUnion':
      return unionInto(undefined, value.values);
    default:
      break;
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, at));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = resolveValue(value[k], at);
    return out;
  }
  return value;
}

/** arrayUnion: keeps `base` (if it is an array) and appends each value not already present (deep equality). */
function unionInto(base, values) {
  const out = Array.isArray(base) ? cloneJson(base) : [];
  for (const value of values) {
    if (!out.some((existing) => jsonEqual(existing, value))) out.push(cloneJson(value));
  }
  return out;
}

/** True when merging `map` writes at least one value (and not only deletions). */
function writesSomething(map) {
  return Object.keys(map).some((k) => {
    const value = map[k];
    const kind = sentinelKind(value);
    if (kind === 'delete') return false;
    if (kind !== null) return true;
    if (isPlainObject(value) && Object.keys(value).length > 0) return writesSomething(value);
    return true;
  });
}

/** Firestore set-with-merge: non-empty maps merge recursively, every other value (arrays too) replaces. */
function mergeInto(target, patch, at) {
  for (const k of Object.keys(patch)) {
    const value = patch[k];
    const kind = sentinelKind(value);
    if (kind === 'delete') {
      delete target[k];
    } else if (kind === 'arrayUnion') {
      target[k] = unionInto(own(target, k), value.values);
    } else if (kind !== null) {
      target[k] = resolveValue(value, at);
    } else if (isPlainObject(value) && Object.keys(value).length > 0) {
      const existing = own(target, k);
      if (isPlainObject(existing)) {
        mergeInto(existing, value, at);
      } else if (writesSomething(value)) {
        target[k] = {};
        mergeInto(target[k], value, at);
      }
    } else {
      target[k] = resolveValue(value, at); // primitives, arrays and empty maps replace the field
    }
  }
}

function getAt(doc, segments) {
  let node = doc;
  for (const segment of segments) {
    if (!isPlainObject(node)) return undefined;
    node = own(node, segment);
  }
  return node;
}

function setAt(doc, segments, value) {
  let node = doc;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const next = own(node, segments[i]);
    if (isPlainObject(next)) {
      node = next;
    } else {
      const created = {};
      node[segments[i]] = created;
      node = created;
    }
  }
  node[segments[segments.length - 1]] = value;
}

function deleteAt(doc, segments) {
  let node = doc;
  for (let i = 0; i < segments.length - 1; i += 1) {
    node = own(node, segments[i]);
    if (!isPlainObject(node)) return;
  }
  delete node[segments[segments.length - 1]];
}

/**
 * Computes the new content of one document. Never mutates `current`.
 * @param {object|null} current stored data (null = missing)
 * @param {PreparedWrite} write
 * @param {number} at commit time for SERVER_TIME
 * @returns {object|null} new data, or null when the document is deleted
 */
function applyWrite(current, write, at) {
  if (write.type === 'delete') return null;
  if (write.type === 'set') {
    if (!write.merge) return resolveValue(write.data, at);
    const doc = current ? cloneJson(current) : {};
    mergeInto(doc, write.data, at);
    return doc;
  }
  if (!current) throw storeError('not-found', `Documento non trovato: ${write.path}.`);
  const doc = cloneJson(current);
  for (const { segments, value } of write.fields) {
    const kind = sentinelKind(value);
    if (kind === 'delete') deleteAt(doc, segments);
    else if (kind === 'arrayUnion') setAt(doc, segments, unionInto(getAt(doc, segments), value.values));
    else setAt(doc, segments, resolveValue(value, at));
  }
  return doc;
}
