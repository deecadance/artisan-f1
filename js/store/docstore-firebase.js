// Firebase mode: the DocStore and Auth interfaces of docs/ARCHITECTURE.md §5 on Cloud Firestore and Firebase
// Authentication (modular SDK 13.3.0 from gstatic). js/store/index.js imports this module only when
// js/config.js contains a configuration, so demo mode never downloads the SDK.
//
// - Writes are validated by the same helpers as the demo store (prepareWrite in docstore-local.js), so both
//   modes accept and reject exactly the same data; the sentinels of sentinels.js then become Firestore field
//   values (serverTimestamp, Timestamp, arrayUnion, deleteField).
// - Reads use serverTimestamps: 'estimate' and turn every Timestamp into milliseconds: the domain layer only
//   sees plain JSON with numeric timestamps, plus the document `id`.
// - Firebase errors are rethrown as Errors with an Italian message, err.code = the Firestore code without
//   any "firestore/" prefix ('permission-denied', 'not-found', 'aborted', ...) or the Auth code
//   ('auth/popup-closed-by-user', ...), and err.cause = the original error.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-app.js';
import {
  GoogleAuthProvider,
  getAuth,
  isSignInWithEmailLink,
  onAuthStateChanged,
  sendSignInLinkToEmail,
  signInWithEmailLink,
  signInWithPopup,
  signOut as firebaseSignOut,
} from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-auth.js';
import {
  Timestamp,
  arrayUnion as firestoreArrayUnion,
  collection,
  deleteDoc as firestoreDeleteDoc,
  deleteField as firestoreDeleteField,
  doc,
  getDoc as firestoreGetDoc,
  getDocs,
  getFirestore,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc as firestoreSetDoc,
  updateDoc as firestoreUpdateDoc,
  writeBatch,
} from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-firestore.js';
import { sentinelKind } from './sentinels.js';
import { mergeOption, parsePath, prepareWrite, randomId, storeError } from './docstore-local.js';
import { emailLinkContinueUrl, returnRouteOfLink } from './links.js';

const EMAIL_STORAGE_KEY = 'af1.emailForSignIn';
const EMAIL_LINK_PARAMS = ['apiKey', 'oobCode', 'mode', 'lang', 'continueUrl', 'tenantId'];
// After these failures of completeEmailLink the link is kept in the address bar, so reloading the page tries
// again: their messages say so.
const RETRYABLE_LINK_MESSAGES = new Map([
  [
    'auth/invalid-email',
    'Indirizzo email non valido o diverso da quello a cui è stato inviato il link: ricarica la pagina per riprovare.',
  ],
  ['auth/missing-email', 'Serve l’indirizzo email a cui è stato inviato il link: ricarica la pagina per riprovare.'],
  [
    'auth/network-request-failed',
    'Errore di rete durante l’accesso: controlla la connessione e ricarica la pagina per riprovare.',
  ],
]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FIRESTORE_MESSAGES = {
  'permission-denied': 'Permesso negato: non puoi eseguire questa operazione.',
  'not-found': 'Documento non trovato.',
  aborted: 'Operazione annullata perché i dati sono cambiati nel frattempo: riprova.',
  'already-exists': 'Il documento esiste già.',
  'failed-precondition': 'Operazione non consentita nello stato attuale dei dati.',
  'invalid-argument': 'Dati non validi.',
  'out-of-range': 'Valore fuori dall’intervallo consentito.',
  unavailable: 'Servizio non raggiungibile: controlla la connessione e riprova.',
  'deadline-exceeded': 'Il server non ha risposto in tempo: riprova.',
  'resource-exhausted': 'Limite di utilizzo del database raggiunto: riprova più tardi.',
  unauthenticated: 'Devi accedere per eseguire questa operazione.',
  cancelled: 'Operazione annullata.',
  unimplemented: 'Operazione non supportata dal database.',
  internal: 'Errore interno del database: riprova.',
  'data-loss': 'Errore grave del database: dati non leggibili.',
};

const AUTH_MESSAGES = {
  'auth/popup-closed-by-user': 'Accesso annullato: la finestra di Google è stata chiusa.',
  'auth/cancelled-popup-request': 'Accesso annullato.',
  'auth/user-cancelled': 'Accesso annullato.',
  'auth/popup-blocked':
    'Il browser ha bloccato la finestra di accesso: consenti i popup per questo sito e riprova, oppure usa il link via email.',
  'auth/operation-not-supported-in-this-environment':
    'Questo browser non permette l’accesso con Google: apri il sito in Chrome o Safari, oppure usa il link via email.',
  'auth/network-request-failed': 'Errore di rete: controlla la connessione e riprova.',
  'auth/unauthorized-domain':
    'Questo indirizzo non è autorizzato: aggiungilo nella console Firebase (Authentication → Settings → Authorized domains).',
  'auth/unauthorized-continue-uri':
    'Questo indirizzo non è autorizzato: aggiungilo nella console Firebase (Authentication → Settings → Authorized domains).',
  'auth/invalid-continue-uri': 'Indirizzo di ritorno del link non valido.',
  'auth/operation-not-allowed': 'Questo metodo di accesso non è abilitato nel progetto Firebase.',
  'auth/admin-restricted-operation': 'Questo metodo di accesso non è abilitato nel progetto Firebase.',
  'auth/invalid-email': 'Indirizzo email non valido o diverso da quello a cui è stato inviato il link.',
  'auth/missing-email': 'Serve l’indirizzo email a cui è stato inviato il link.',
  'auth/invalid-action-code': 'Il link di accesso non è valido o è già stato usato: richiedine uno nuovo.',
  'auth/expired-action-code': 'Il link di accesso è scaduto: richiedine uno nuovo.',
  'auth/user-disabled': 'Questo account è stato disattivato.',
  'auth/too-many-requests': 'Troppi tentativi: riprova tra qualche minuto.',
  'auth/quota-exceeded': 'Limite giornaliero di email di accesso raggiunto: riprova domani oppure accedi con Google.',
  'auth/account-exists-with-different-credential':
    'Esiste già un account con questa email: accedi con il metodo che hai usato la prima volta.',
  'auth/web-storage-unsupported': 'Il browser blocca i dati dei siti: abilita i cookie e riprova.',
  'auth/internal-error': 'Errore interno del servizio di accesso: riprova.',
};

/**
 * Initialises Firebase and returns the Firestore DocStore and the Firebase Auth adapter.
 * Calling it again with the same configuration reuses the same Firebase app.
 * @param {object} firebaseConfig the web app configuration from the Firebase console (js/config.js)
 * @returns {Promise<{ db: import('./docstore-local.js').DocStore, auth: object }>} `auth` is
 *   { mode: 'firebase', current(), onChange(cb), signInWithGoogle(), sendEmailLink(email, { next }),
 *     completeEmailLink(askEmail) → false | { next }, signOut() }
 * @throws {Error} code 'invalid-argument' when the configuration is missing or rejected by Firebase
 */
export async function createFirebaseStores(firebaseConfig) {
  if (!firebaseConfig || typeof firebaseConfig !== 'object') {
    throw storeError('invalid-argument', 'Configurazione Firebase mancante o non valida (js/config.js).');
  }
  let app;
  try {
    app = initializeApp(firebaseConfig);
  } catch (err) {
    throw storeError('invalid-argument', 'Configurazione Firebase non valida (js/config.js).', err);
  }
  const firestore = getFirestore(app);
  const firebaseAuth = getAuth(app);
  firebaseAuth.languageCode = 'it'; // Google sign-in page and sign-in emails in Italian
  return { db: createFirestoreDocStore(firestore), auth: createFirebaseAuth(firebaseAuth) };
}

/**
 * Converts validated write data (see prepareWrite) into Firestore values: SERVER_TIME → serverTimestamp(),
 * timestamp(ms) → Timestamp.fromMillis(ms), arrayUnion(...v) → arrayUnion(...v), deleteField() → deleteField().
 * @param {unknown} value
 * @returns {unknown}
 */
export function toFirestoreData(value) {
  switch (sentinelKind(value)) {
    case 'serverTime':
      return serverTimestamp();
    case 'timestamp':
      return Timestamp.fromMillis(value.ms);
    case 'arrayUnion':
      return firestoreArrayUnion(...value.values);
    case 'delete':
      return firestoreDeleteField();
    default:
      break;
  }
  if (Array.isArray(value)) return value.map(toFirestoreData);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = toFirestoreData(value[key]);
    return out;
  }
  return value;
}

/**
 * Deep-converts data read from Firestore: every Timestamp becomes milliseconds since epoch.
 * @param {unknown} value
 * @returns {unknown}
 */
export function fromFirestoreData(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Timestamp) return value.toMillis();
  if (Array.isArray(value)) return value.map(fromFirestoreData);
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = fromFirestoreData(value[key]);
    return out;
  }
  if (typeof value.toMillis === 'function') return value.toMillis(); // Timestamp-like
  return value; // GeoPoint, Bytes, references: not used by this app
}

/**
 * Turns a FirebaseError into an Error with an Italian message and `code` (Firestore codes without the
 * "firestore/" prefix, Auth codes as 'auth/...'); the original error is kept as `cause`.
 * Other errors are returned unchanged.
 * @param {unknown} err
 * @returns {unknown}
 */
export function mapFirebaseError(err) {
  if (!err || typeof err !== 'object' || err.name !== 'FirebaseError' || typeof err.code !== 'string') return err;
  if (err.code.startsWith('auth/')) {
    return storeError(err.code, AUTH_MESSAGES[err.code] || `Accesso non riuscito (${err.code}).`, err);
  }
  const code = err.code.replace(/^firestore\//, '');
  return storeError(code, FIRESTORE_MESSAGES[code] || `Errore del database (${code}).`, err);
}

// ---------------------------------------------------------------------------------------------------------
// Firestore DocStore
// ---------------------------------------------------------------------------------------------------------

function withId(id, data) {
  const out = { id };
  for (const key of Object.keys(data)) {
    if (key !== 'id') out[key] = data[key]; // the id always comes from the path, as in the demo store
  }
  return out;
}

function fromSnapshot(snapshot) {
  if (!snapshot.exists()) return null;
  return withId(snapshot.id, fromFirestoreData(snapshot.data({ serverTimestamps: 'estimate' })));
}

function toFirestoreUpdate(fields) {
  const out = {};
  // Segments never contain dots (they come from splitting the dotted key), so joining is lossless.
  for (const { segments, value } of fields) out[segments.join('.')] = toFirestoreData(value);
  return out;
}

function assertCallback(fn) {
  if (typeof fn !== 'function') {
    throw storeError('invalid-argument', 'Serve una funzione da chiamare a ogni aggiornamento.');
  }
}

function reportListenerError(onError, err) {
  const mapped = mapFirebaseError(err);
  if (typeof onError === 'function') onError(mapped);
  else console.error(mapped);
}

function createFirestoreDocStore(firestore) {
  const docRef = (path) => {
    parsePath(path, 'doc');
    return doc(firestore, path);
  };
  const collectionRef = (path) => {
    parsePath(path, 'collection');
    return collection(firestore, path);
  };

  /** Adds one prepared write to a WriteBatch or a Transaction (same set/update/delete signatures). */
  const addWrite = (target, write) => {
    const ref = doc(firestore, write.path);
    if (write.type === 'delete') target.delete(ref);
    else if (write.type === 'set') target.set(ref, toFirestoreData(write.data), write.merge ? { merge: true } : {});
    else target.update(ref, toFirestoreUpdate(write.fields));
  };

  const wrapTransaction = (transaction) => {
    const reads = new Map(); // path → exists, at the first read
    const written = new Set();
    let closed = false;
    const state = {
      handle: null,
      failure: null,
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
        const ref = docRef(path);
        if (written.size > 0) {
          // Same rule, message and outcome as the demo store: the transaction fails even if fn catches this.
          state.failure = storeError('invalid-argument', 'In una transazione tutte le letture devono precedere le scritture.');
          throw state.failure;
        }
        // FirebaseErrors are not mapped here: runTransaction must see them to decide whether to retry.
        const snapshot = await transaction.get(ref);
        if (!reads.has(path)) reads.set(path, snapshot.exists());
        return fromSnapshot(snapshot);
      },
      set(path, data, options) {
        ensureOpen();
        addWrite(transaction, prepareWrite({ type: 'set', path, data, merge: mergeOption(options) }));
        written.add(path);
        return handle;
      },
      update(path, patch) {
        ensureOpen();
        const write = prepareWrite({ type: 'update', path, data: patch });
        if (reads.get(path) === false && !written.has(path)) {
          // Firestore would throw 'invalid-argument' here; both adapters report 'not-found' instead.
          throw storeError('not-found', `Documento non trovato: ${path}.`);
        }
        addWrite(transaction, write);
        written.add(path);
        return handle;
      },
      delete(path) {
        ensureOpen();
        addWrite(transaction, prepareWrite({ type: 'delete', path }));
        written.add(path);
        return handle;
      },
    };
    state.handle = handle;
    return state;
  };

  return {
    async getDoc(path) {
      const ref = docRef(path);
      try {
        return fromSnapshot(await firestoreGetDoc(ref));
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async getCollection(path) {
      const ref = collectionRef(path);
      try {
        const snapshot = await getDocs(ref);
        return snapshot.docs.map(fromSnapshot);
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async setDoc(path, data, options) {
      const write = prepareWrite({ type: 'set', path, data, merge: mergeOption(options) });
      try {
        await firestoreSetDoc(doc(firestore, path), toFirestoreData(write.data), write.merge ? { merge: true } : {});
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async updateDoc(path, patch) {
      const write = prepareWrite({ type: 'update', path, data: patch });
      try {
        await firestoreUpdateDoc(doc(firestore, path), toFirestoreUpdate(write.fields));
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async deleteDoc(path) {
      prepareWrite({ type: 'delete', path });
      try {
        await firestoreDeleteDoc(doc(firestore, path));
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async batch(ops) {
      if (!Array.isArray(ops)) throw storeError('invalid-argument', 'batch() richiede un elenco di operazioni.');
      const writes = ops.map((op) => prepareWrite(op)); // validate everything before touching Firestore
      try {
        const batch = writeBatch(firestore);
        for (const write of writes) addWrite(batch, write);
        await batch.commit();
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    async transaction(fn) {
      if (typeof fn !== 'function') throw storeError('invalid-argument', 'transaction() richiede una funzione.');
      try {
        return await runTransaction(firestore, async (transaction) => {
          const tx = wrapTransaction(transaction);
          try {
            const result = await fn(tx.handle);
            if (tx.failure) throw tx.failure;
            return result;
          } finally {
            tx.close();
          }
        });
      } catch (err) {
        const mapped = mapFirebaseError(err);
        // Contention that outlasts Firestore's retries can surface as 'failed-precondition': report it as
        // 'aborted' like the demo store does.
        if (mapped !== err && mapped.code === 'failed-precondition') {
          throw storeError('aborted', FIRESTORE_MESSAGES.aborted, err);
        }
        throw mapped;
      }
    },
    watchDoc(path, onNext, onError) {
      const ref = docRef(path);
      assertCallback(onNext);
      return onSnapshot(
        ref,
        (snapshot) => onNext(fromSnapshot(snapshot)),
        (err) => reportListenerError(onError, err)
      );
    },
    watchCollection(path, onNext, onError) {
      const ref = collectionRef(path);
      assertCallback(onNext);
      return onSnapshot(
        ref,
        (snapshot) => onNext(snapshot.docs.map(fromSnapshot)),
        (err) => reportListenerError(onError, err)
      );
    },
    newId() {
      return randomId();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Firebase Auth
// ---------------------------------------------------------------------------------------------------------

function toUser(user) {
  if (!user) return null;
  const email = user.email || null;
  const displayName =
    (typeof user.displayName === 'string' && user.displayName.trim()) || (email ? email.split('@')[0] : '') || 'Giocatore';
  return { uid: user.uid, displayName, email, photoURL: user.photoURL || null };
}

function readStoredEmail() {
  try {
    return localStorage.getItem(EMAIL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function writeStoredEmail(email) {
  try {
    if (email) localStorage.setItem(EMAIL_STORAGE_KEY, email);
    else localStorage.removeItem(EMAIL_STORAGE_KEY);
  } catch {
    // storage blocked: completeEmailLink will ask for the address
  }
}

/** Removes the e-mail link parameters from the address bar, keeping the path, other parameters and the hash. */
function stripEmailLinkParams() {
  try {
    const url = new URL(location.href);
    for (const name of EMAIL_LINK_PARAMS) url.searchParams.delete(name);
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // purely cosmetic
  }
}

function createFirebaseAuth(firebaseAuth) {
  return {
    mode: 'firebase',
    current() {
      return toUser(firebaseAuth.currentUser);
    },
    onChange(cb) {
      if (typeof cb !== 'function') throw storeError('invalid-argument', 'onChange richiede una funzione.');
      // Fires asynchronously once the persisted session is restored, then on every sign-in/sign-out.
      return onAuthStateChanged(firebaseAuth, (user) => cb(toUser(user)));
    },
    // Popup only: a redirect sign-in cannot work on GitHub Pages, because the browser keeps the result stored on
    // the authDomain (<project>.firebaseapp.com) out of reach of the app's own domain (storage partitioning), and
    // it would fail silently. A blocked popup is reported, with the e-mail link as the way out.
    async signInWithGoogle() {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      try {
        const result = await signInWithPopup(firebaseAuth, provider);
        return toUser(result.user);
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
    // `next`: the hash route ('#/...') to return to after signing in; it travels in the continue URL of the link
    // (?next=), so it also works when the link is opened in another browser.
    async sendEmailLink(email, { next } = {}) {
      const address = typeof email === 'string' ? email.trim() : '';
      if (!EMAIL_PATTERN.test(address)) throw storeError('invalid-argument', 'Indirizzo email non valido.');
      const url = emailLinkContinueUrl(location, next);
      try {
        await sendSignInLinkToEmail(firebaseAuth, address, { url, handleCodeInApp: true });
      } catch (err) {
        throw mapFirebaseError(err);
      }
      writeStoredEmail(address);
    },
    // false when the page is not a sign-in link (or the address prompt was cancelled); { next } after signing
    // in, next = the return route of the link or null. Failures are thrown with Italian messages; for those a
    // reload can retry (err.retryable) the link stays in the address bar.
    async completeEmailLink(askEmail) {
      const href = location.href;
      if (!isSignInWithEmailLink(firebaseAuth, href)) return false;
      const next = returnRouteOfLink(href);
      let email = readStoredEmail();
      if (!email && typeof askEmail === 'function') {
        const answer = await askEmail();
        email = typeof answer === 'string' ? answer.trim() : '';
      }
      if (!email) {
        stripEmailLinkParams(); // cancelled: the link in the e-mail can be opened again
        return false;
      }
      try {
        await signInWithEmailLink(firebaseAuth, email, href);
      } catch (err) {
        const code = err && err.code;
        // A remembered address that does not match the link must not be reused: ask for it next time.
        if (code === 'auth/invalid-email') writeStoredEmail('');
        const retryMessage = RETRYABLE_LINK_MESSAGES.get(code);
        if (!retryMessage) {
          stripEmailLinkParams();
          throw mapFirebaseError(err);
        }
        const retryable = storeError(code, retryMessage, err);
        retryable.retryable = true;
        throw retryable;
      }
      writeStoredEmail('');
      stripEmailLinkParams();
      return { next };
    },
    async signOut() {
      try {
        await firebaseSignOut(firebaseAuth);
      } catch (err) {
        throw mapFirebaseError(err);
      }
    },
  };
}
