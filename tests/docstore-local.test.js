// Tests for js/store/docstore-local.js: the demo DocStore (Firestore semantics on Web Storage) and DemoAuth.
import { test, assert } from './harness.js';
import {
  createDemoAuth,
  createLocalDocStore,
  createMemoryStorage,
  mergeOption,
  parseFieldPath,
  parsePath,
  prepareWrite,
  randomId,
  storeError,
} from '../js/store/docstore-local.js';
import { SERVER_TIME, arrayUnion, deleteField, sentinelKind, timestamp } from '../js/store/sentinels.js';

// ---------------------------------------------------------------------------------------------- helpers

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal Web Storage stand-in, independent from the module under test. */
function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function fakeClock(start = 1000) {
  let t = start;
  const now = () => t;
  now.set = (value) => {
    t = value;
  };
  return now;
}

function setup({ storage = memStorage(), start = 1000, key } = {}) {
  const now = fakeClock(start);
  const options = { storage, now, listenStorageEvents: false };
  if (key) options.key = key;
  return { db: createLocalDocStore(options), storage, now };
}

function recorder() {
  const calls = [];
  const fn = (value) => {
    calls.push(value);
  };
  fn.calls = calls;
  return fn;
}

function throwsCode(fn, code) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `expected an error with code "${code}"`);
  assert.ok(error instanceof Error, 'the error is not an Error instance');
  assert.equal(error.code, code, `wrong code (message: ${error.message})`);
  return error;
}

async function rejectsCode(fnOrPromise, code) {
  let error = null;
  try {
    await (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise);
  } catch (err) {
    error = err;
  }
  assert.ok(error, `expected a rejection with code "${code}"`);
  assert.ok(error instanceof Error, 'the rejection is not an Error instance');
  assert.equal(error.code, code, `wrong code (message: ${error.message})`);
  return error;
}

function storedDb(storage, key = 'af1.demo.db') {
  return JSON.parse(storage.getItem(key) || '{}');
}

// ---------------------------------------------------------------------------------------------- ids, helpers

test('newId: 20 characters from [A-Za-z0-9], unique', () => {
  const { db } = setup();
  const ids = new Set();
  for (let i = 0; i < 2000; i += 1) {
    const id = db.newId();
    assert.match(id, /^[A-Za-z0-9]{20}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 2000);
});

test('randomId: custom length, uses upper case, lower case and digits', () => {
  assert.match(randomId(7), /^[A-Za-z0-9]{7}$/);
  const sample = Array.from({ length: 200 }, () => randomId()).join('');
  assert.match(sample, /[A-Z]/);
  assert.match(sample, /[a-z]/);
  assert.match(sample, /[0-9]/);
});

test('storeError: Error with code, message and cause', () => {
  const cause = new Error('inner');
  const err = storeError('not-found', 'Documento non trovato.', cause);
  assert.ok(err instanceof Error);
  assert.equal(err.code, 'not-found');
  assert.equal(err.message, 'Documento non trovato.');
  assert.equal(err.cause, cause);
  assert.equal(storeError('aborted', 'x').cause, undefined);
});

test('createMemoryStorage behaves like Web Storage', () => {
  const s = createMemoryStorage({ a: '1' });
  assert.equal(s.getItem('a'), '1');
  assert.equal(s.getItem('missing'), null);
  s.setItem('b', 2);
  assert.equal(s.getItem('b'), '2');
  assert.equal(s.length, 2);
  assert.equal(s.key(0), 'a');
  assert.equal(s.key(5), null);
  s.removeItem('a');
  assert.equal(s.getItem('a'), null);
  s.clear();
  assert.equal(s.length, 0);
});

test('parsePath: returns segments and checks the kind', () => {
  assert.deepEqual(parsePath('leagues/abc/gps/1', 'doc'), ['leagues', 'abc', 'gps', '1']);
  assert.deepEqual(parsePath('leagues/abc/gps', 'collection'), ['leagues', 'abc', 'gps']);
  assert.deepEqual(parsePath('leagues'), ['leagues']);
  throwsCode(() => parsePath('leagues', 'doc'), 'invalid-argument');
  throwsCode(() => parsePath('leagues/abc', 'collection'), 'invalid-argument');
});

test('parseFieldPath: dotted paths and their rules', () => {
  assert.deepEqual(parseFieldPath('submissions.2'), ['submissions', '2']);
  assert.deepEqual(parseFieldPath('name'), ['name']);
  for (const bad of ['', 'a..b', '.a', 'a.', 'a/b', 'a~b', 'a*', 'a[0]', 'x.__y__', null]) {
    throwsCode(() => parseFieldPath(bad), 'invalid-argument');
  }
});

test('mergeOption: reads { merge } and rejects mergeFields', () => {
  assert.equal(mergeOption(undefined), false);
  assert.equal(mergeOption(null), false);
  assert.equal(mergeOption({}), false);
  assert.equal(mergeOption({ merge: true }), true);
  throwsCode(() => mergeOption({ mergeFields: ['a'] }), 'invalid-argument');
  throwsCode(() => mergeOption('merge'), 'invalid-argument');
});

test('prepareWrite: validated private copy, sentinels kept (shared with the Firebase adapter)', () => {
  const data = { a: { b: [1, { c: 2 }] }, t: SERVER_TIME, u: arrayUnion({ x: 1 }), when: new Date(5000) };
  const w = prepareWrite({ type: 'set', path: 'c/d', data, merge: true });
  assert.equal(w.type, 'set');
  assert.equal(w.merge, true);
  assert.equal(w.data.when, 5000);
  assert.equal(sentinelKind(w.data.t), 'serverTime');
  assert.equal(sentinelKind(w.data.u), 'arrayUnion');
  assert.deepEqual(w.data.u.values, [{ x: 1 }]);
  data.a.b[1].c = 99;
  data.u.values[0].x = 99;
  assert.equal(w.data.a.b[1].c, 2, 'nested data copied');
  assert.equal(w.data.u.values[0].x, 1, 'arrayUnion values copied');

  const u = prepareWrite({ type: 'update', path: 'c/d', data: { 'm.n': 1, gone: deleteField() } });
  assert.deepEqual(u.fields.map((f) => f.segments), [['m', 'n'], ['gone']]);
  assert.equal(sentinelKind(u.fields[1].value), 'delete');
  assert.deepEqual(prepareWrite({ type: 'delete', path: 'c/d' }), { type: 'delete', path: 'c/d' });
  throwsCode(() => prepareWrite({ type: 'upsert', path: 'c/d', data: {} }), 'invalid-argument');
  throwsCode(() => prepareWrite(null), 'invalid-argument');
});

// ---------------------------------------------------------------------------------------------- basic reads/writes

test('setDoc/getDoc: round trip with id; the DB is one JSON map path → data under af1.demo.db', async () => {
  const { db, storage } = setup();
  const data = { name: 'Lega', n: 1.5, flag: true, none: null, list: [1, 'a', { x: 1 }], nested: { a: { b: 2 } } };
  await db.setDoc('leagues/abc', data);
  assert.deepEqual(await db.getDoc('leagues/abc'), { id: 'abc', ...data });
  const raw = storedDb(storage);
  assert.deepEqual(Object.keys(raw), ['leagues/abc']);
  assert.deepEqual(raw['leagues/abc'], data, 'stored without the id');
});

test('custom storage key', async () => {
  const { db, storage } = setup({ key: 'my.key' });
  await db.setDoc('a/b', { x: 1 });
  assert.equal(storage.getItem('af1.demo.db'), null);
  assert.deepEqual(storedDb(storage, 'my.key'), { 'a/b': { x: 1 } });
});

test('getDoc: missing document → null; getCollection: missing collection → []', async () => {
  const { db } = setup();
  assert.equal(await db.getDoc('leagues/none'), null);
  assert.deepEqual(await db.getCollection('leagues'), []);
});

test('the id comes from the path, even when the data has an id field', async () => {
  const { db } = setup();
  await db.setDoc('decks/real', { id: 'fake', name: 'X' });
  assert.deepEqual(await db.getDoc('decks/real'), { id: 'real', name: 'X' });
  assert.deepEqual(await db.getCollection('decks'), [{ id: 'real', name: 'X' }]);
});

test('paths: documents need an even number of segments, collections an odd one', async () => {
  const { db } = setup();
  await rejectsCode(() => db.getDoc('leagues'), 'invalid-argument');
  await rejectsCode(() => db.getCollection('leagues/abc'), 'invalid-argument');
  await rejectsCode(() => db.setDoc('leagues', { a: 1 }), 'invalid-argument');
  await rejectsCode(() => db.updateDoc('leagues/abc/gps', { a: 1 }), 'invalid-argument');
  await rejectsCode(() => db.deleteDoc('leagues'), 'invalid-argument');
  await rejectsCode(() => db.batch([{ type: 'set', path: 'leagues', data: {} }]), 'invalid-argument');
  await rejectsCode(() => db.transaction((tx) => tx.get('leagues')), 'invalid-argument');
  throwsCode(() => db.watchDoc('leagues', () => {}), 'invalid-argument');
  throwsCode(() => db.watchCollection('leagues/abc', () => {}), 'invalid-argument');
});

test('paths: malformed paths are rejected with invalid-argument and an Italian message', async () => {
  const { db } = setup();
  const bad = ['', '/leagues/a', 'leagues/a/', 'leagues//a', 'leagues/..', 'leagues/.', 'leagues/__id__', null, undefined, 42, {}];
  for (const path of bad) {
    const err = await rejectsCode(() => db.getDoc(path), 'invalid-argument');
    assert.match(err.message, /Percorso non valido|percorso/);
  }
  await rejectsCode(() => db.setDoc('a//b/c', { x: 1 }), 'invalid-argument');
  assert.equal(await db.getDoc('leagues/a.b'), null, 'dots are fine inside ids');
});

test('setDoc without merge replaces the whole document', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 1, b: { x: 1 }, keep: 'no' });
  await db.setDoc('c/d', { b: { y: 2 } });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', b: { y: 2 } });
});

test('setDoc merge: deep-merges nested maps, replaces arrays and primitives', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 1, keep: 'x', nested: { x: 1, y: { z: 1, w: 2 } }, list: [1, 2, 3] });
  await db.setDoc('c/d', { a: 2, nested: { y: { z: 9 }, n: 'new' }, list: [4] }, { merge: true });
  assert.deepEqual(await db.getDoc('c/d'), {
    id: 'd',
    a: 2,
    keep: 'x',
    nested: { x: 1, y: { z: 9, w: 2 }, n: 'new' },
    list: [4],
  });
});

test('setDoc merge: creates a missing document', async () => {
  const { db } = setup();
  await db.setDoc('users/u1', { displayName: 'Anna', leagues: arrayUnion('l1') }, { merge: true });
  assert.deepEqual(await db.getDoc('users/u1'), { id: 'u1', displayName: 'Anna', leagues: ['l1'] });
});

test('setDoc merge: an empty map replaces the field; a map replaces a non-map value', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: { x: 1 }, b: 5, c: [1] });
  await db.setDoc('c/d', { a: {}, b: { y: 1 }, c: { z: 1 } }, { merge: true });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', a: {}, b: { y: 1 }, c: { z: 1 } });
});

test('setDoc merge: deleteField removes keys at any depth; deletions under a missing map create nothing', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 1, m: { x: 1, y: 2 }, keep: true });
  await db.setDoc('c/d', { a: deleteField(), m: { x: deleteField() }, ghost: { g: deleteField() } }, { merge: true });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', m: { y: 2 }, keep: true });
  await db.setDoc('c/new', { only: { gone: deleteField() } }, { merge: true });
  assert.deepEqual(await db.getDoc('c/new'), { id: 'new' }, 'document created, without the map');
});

test('setDoc without merge: deleteField is an error and nothing is written', async () => {
  const { db, storage } = setup();
  const err = await rejectsCode(() => db.setDoc('c/d', { a: deleteField() }), 'invalid-argument');
  assert.match(err.message, /merge/);
  await rejectsCode(() => db.setDoc('c/d', { m: { a: deleteField() } }), 'invalid-argument');
  assert.equal(storage.getItem('af1.demo.db'), null);
});

test('setDoc: the mergeFields option is rejected', async () => {
  const { db } = setup();
  await rejectsCode(() => db.setDoc('c/d', { a: 1 }, { mergeFields: ['a'] }), 'invalid-argument');
});

// ---------------------------------------------------------------------------------------------- updateDoc

test('updateDoc: a missing document → not-found, nothing written', async () => {
  const { db, storage } = setup();
  const err = await rejectsCode(() => db.updateDoc('leagues/none', { name: 'x' }), 'not-found');
  assert.match(err.message, /non trovato/);
  assert.equal(storage.getItem('af1.demo.db'), null);
});

test('updateDoc: top-level keys replace the field (nested maps are not merged)', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { settings: { a: 1, b: 2 }, name: 'x', other: true });
  await db.updateDoc('c/d', { settings: { a: 5 }, name: 'y' });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', settings: { a: 5 }, name: 'y', other: true });
});

test('updateDoc: dotted keys address nested fields and create missing maps', async () => {
  const { db } = setup();
  await db.setDoc('decks/d1', { name: 'X', submissions: { 1: { fingerprint: 'aa', changes: null } } });
  await db.updateDoc('decks/d1', { 'submissions.2': { fingerprint: 'bb', changes: 3 }, 'meta.stats.count': 3 });
  assert.deepEqual(await db.getDoc('decks/d1'), {
    id: 'd1',
    name: 'X',
    submissions: { 1: { fingerprint: 'aa', changes: null }, 2: { fingerprint: 'bb', changes: 3 } },
    meta: { stats: { count: 3 } },
  });
  await db.updateDoc('decks/d1', { 'submissions.1.changes': 0 });
  assert.deepEqual((await db.getDoc('decks/d1')).submissions[1], { fingerprint: 'aa', changes: 0 });
});

test('updateDoc: a dotted key through a non-map value replaces it with a map', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 5, list: [1, 2] });
  await db.updateDoc('c/d', { 'a.b': 1, 'list.0': 'x' });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', a: { b: 1 }, list: { 0: 'x' } });
});

test('updateDoc: deleteField with dotted keys; deleting a missing field is a no-op', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { m: { x: 1, y: 2 }, top: 1 });
  await db.updateDoc('c/d', { 'm.x': deleteField(), top: deleteField(), 'nope.deep': deleteField() });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', m: { y: 2 } });
});

test('updateDoc: deleteField nested inside a value is rejected (Firestore rule)', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { m: { x: 1 } });
  const err = await rejectsCode(() => db.updateDoc('c/d', { m: { x: deleteField() } }), 'invalid-argument');
  assert.match(err.message, /deleteField/);
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', m: { x: 1 } });
});

test('updateDoc: overlapping and malformed field paths are rejected', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: { b: 1 } });
  await rejectsCode(() => db.updateDoc('c/d', { a: { b: 2 }, 'a.b': 3 }), 'invalid-argument');
  await rejectsCode(() => db.updateDoc('c/d', { 'a.b': 2, 'a.b.c': 3 }), 'invalid-argument');
  for (const k of ['a..b', '.a', 'a.', 'a/b', 'a*', '__x__', '']) {
    await rejectsCode(() => db.updateDoc('c/d', { [k]: 1 }), 'invalid-argument');
  }
  await rejectsCode(() => db.updateDoc('c/d', null), 'invalid-argument');
  await rejectsCode(() => db.updateDoc('c/d', [1]), 'invalid-argument');
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', a: { b: 1 } });
});

test('updateDoc: an empty patch only checks that the document exists', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 1 });
  await db.updateDoc('c/d', {});
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', a: 1 });
  await rejectsCode(() => db.updateDoc('c/none', {}), 'not-found');
});

// ---------------------------------------------------------------------------------------------- sentinels

test('SERVER_TIME becomes now() at commit time, at any depth, in set, merge and update', async () => {
  const { db, now } = setup({ start: 5000 });
  await db.setDoc('c/d', { createdAt: SERVER_TIME, meta: { at: SERVER_TIME } });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', createdAt: 5000, meta: { at: 5000 } });
  now.set(6000);
  await db.setDoc('c/d', { meta: { at: SERVER_TIME } }, { merge: true });
  now.set(7000);
  await db.updateDoc('c/d', { 'submissions.2': { at: SERVER_TIME }, updatedAt: SERVER_TIME });
  assert.deepEqual(await db.getDoc('c/d'), {
    id: 'd',
    createdAt: 5000,
    meta: { at: 6000 },
    submissions: { 2: { at: 7000 } },
    updatedAt: 7000,
  });
});

test('timestamp(ms) is stored and read back as a plain number', async () => {
  const { db } = setup();
  await db.setDoc('gps/1', { revealAt: timestamp(123456), nested: { t: timestamp(1) } });
  await db.updateDoc('gps/1', { closeAt: timestamp(999) });
  assert.deepEqual(await db.getDoc('gps/1'), { id: '1', revealAt: 123456, nested: { t: 1 }, closeAt: 999 });
});

test('arrayUnion appends only missing values, with deep equality (key order irrelevant)', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { list: ['a', 1, { x: 1, y: [1, 2] }] });
  await db.updateDoc('c/d', { list: arrayUnion('a', 'b', 1, 2, { y: [1, 2], x: 1 }, { x: 2 }) });
  assert.deepEqual((await db.getDoc('c/d')).list, ['a', 1, { x: 1, y: [1, 2] }, 'b', 2, { x: 2 }]);
});

test('arrayUnion: duplicates among the arguments are added once; a non-array field is replaced', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { scalar: 7, dupes: ['z', 'z'] });
  await db.updateDoc('c/d', { scalar: arrayUnion(1, 1, 2), dupes: arrayUnion('z', 'y', 'y'), fresh: arrayUnion() });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', scalar: [1, 2], dupes: ['z', 'z', 'y'], fresh: [] });
});

test('arrayUnion in a plain set, in a nested merge and in an update with a dotted key', async () => {
  const { db } = setup();
  await db.setDoc('c/plain', { l: arrayUnion('a', 'a', 'b') });
  assert.deepEqual((await db.getDoc('c/plain')).l, ['a', 'b']);

  await db.setDoc('users/u', { displayName: 'A', leagues: ['l1'], deep: { tags: ['t1'] } });
  await db.setDoc('users/u', { leagues: arrayUnion('l1', 'l2'), deep: { tags: arrayUnion('t2') } }, { merge: true });
  await db.updateDoc('users/u', { 'deep.more': arrayUnion('m'), 'deep.tags': arrayUnion('t1', 't3') });
  assert.deepEqual(await db.getDoc('users/u'), {
    id: 'u',
    displayName: 'A',
    leagues: ['l1', 'l2'],
    deep: { tags: ['t1', 't2', 't3'], more: ['m'] },
  });
});

test('arrayUnion nested inside a replaced update value starts from an empty array', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { m: { list: [1, 2], other: true } });
  await db.updateDoc('c/d', { m: { list: arrayUnion(2, 3) } });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', m: { list: [2, 3] } });
});

test('sentinels inside arrays are rejected with invalid-argument', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { list: [] });
  const cases = [
    { list: [SERVER_TIME] },
    { list: [timestamp(1)] },
    { list: [{ at: SERVER_TIME }] },
    { list: [arrayUnion(1)] },
    { list: [deleteField()] },
    { list: arrayUnion(SERVER_TIME) },
    { list: arrayUnion({ at: timestamp(5) }) },
  ];
  for (const data of cases) {
    const err = await rejectsCode(() => db.setDoc('c/d', data, { merge: true }), 'invalid-argument');
    assert.match(err.message, /array/);
    await rejectsCode(() => db.updateDoc('c/d', data), 'invalid-argument');
  }
  await rejectsCode(() => db.batch([{ type: 'set', path: 'c/e', data: { a: [SERVER_TIME] } }]), 'invalid-argument');
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', list: [] });
  assert.equal(await db.getDoc('c/e'), null);
});

// ---------------------------------------------------------------------------------------------- data validation

test('invalid values are rejected like Firestore (undefined, NaN, functions, class instances, nested arrays, keys)', async () => {
  const { db, storage } = setup();
  class Thing {
    constructor() {
      this.a = 1;
    }
  }
  const bad = [
    { a: undefined },
    { a: { b: undefined } },
    { a: [1, undefined] },
    { a: NaN },
    { a: Infinity },
    { a: () => 1 },
    { a: Symbol('s') },
    { a: 10n },
    { a: new Thing() },
    { a: new Map() },
    { a: [[1, 2]] },
    { a: arrayUnion([1]) },
    { '': 1 },
    { m: { '': 1 } },
    { __name__: 1 },
    { m: { __x__: 1 } },
    { a: new Date('nope') },
  ];
  for (const data of bad) {
    await rejectsCode(() => db.setDoc('c/d', data), 'invalid-argument');
  }
  const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
  await rejectsCode(() => db.setDoc('c/d', { a: sparse }), 'invalid-argument');
  assert.equal(storage.getItem('af1.demo.db'), null, 'nothing written');
});

test('valid shapes: arrays of maps containing arrays, dots and slashes in map keys, null prototype objects', async () => {
  const { db } = setup();
  const proto = Object.create(null);
  proto.k = 'v';
  const data = { rows: [{ pids: ['a', 'b'] }, { pids: [] }], keys: { 'a.b': 1, 'c/d': 2 }, proto };
  await db.setDoc('c/d', data);
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', rows: [{ pids: ['a', 'b'] }, { pids: [] }], keys: { 'a.b': 1, 'c/d': 2 }, proto: { k: 'v' } });
});

test('Date values are stored as milliseconds', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { when: new Date(1700000000000), list: [new Date(5)] });
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', when: 1700000000000, list: [5] });
});

test('document data must be a plain object', async () => {
  const { db } = setup();
  for (const data of [null, undefined, 5, 'x', [1], SERVER_TIME, new Date()]) {
    await rejectsCode(() => db.setDoc('c/d', data), 'invalid-argument');
  }
});

test('nesting deeper than 20 levels (or a cycle) is rejected', async () => {
  const { db } = setup();
  const deep = (levels) => {
    let value = 1;
    for (let i = 0; i < levels; i += 1) value = { v: value };
    return value;
  };
  await db.setDoc('c/ok', deep(20));
  assert.ok(await db.getDoc('c/ok'));
  await rejectsCode(() => db.setDoc('c/no', deep(22)), 'invalid-argument');
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  await rejectsCode(() => db.setDoc('c/no', cyclic), 'invalid-argument');
  assert.equal(await db.getDoc('c/no'), null);
});

// ---------------------------------------------------------------------------------------------- delete, collections

test('deleteDoc removes the document; deleting a missing document is a no-op', async () => {
  const { db } = setup();
  await db.setDoc('c/d', { a: 1 });
  await db.deleteDoc('c/d');
  assert.equal(await db.getDoc('c/d'), null);
  await db.deleteDoc('c/d');
  await db.deleteDoc('other/x');
  assert.deepEqual(await db.getCollection('c'), []);
});

test('deleteDoc does not delete the documents of its sub-collections (Firestore)', async () => {
  const { db } = setup();
  await db.setDoc('leagues/l1', { name: 'L' });
  await db.setDoc('leagues/l1/decks/d1', { name: 'D' });
  await db.deleteDoc('leagues/l1');
  assert.equal(await db.getDoc('leagues/l1'), null);
  assert.deepEqual(await db.getDoc('leagues/l1/decks/d1'), { id: 'd1', name: 'D' });
});

test('getCollection: only the direct documents of that collection, sorted by id, with ids', async () => {
  const { db } = setup();
  await db.setDoc('leagues/b', { n: 'b' });
  await db.setDoc('leagues/a', { n: 'a' });
  await db.setDoc('leagues/a/decks/d1', { n: 'deck' });
  await db.setDoc('leagues/a/decks/d1/notes/x', { n: 'deeper' });
  await db.setDoc('leagues2/c', { n: 'other collection' });
  await db.setDoc('leagues/orphan/decks/d9', { n: 'parent missing' });
  await db.setDoc('gps/10', { n: 10 });
  await db.setDoc('gps/2', { n: 2 });
  await db.setDoc('gps/1', { n: 1 });
  assert.deepEqual(await db.getCollection('leagues'), [
    { id: 'a', n: 'a' },
    { id: 'b', n: 'b' },
  ]);
  assert.deepEqual(await db.getCollection('leagues/a/decks'), [{ id: 'd1', n: 'deck' }]);
  assert.deepEqual(await db.getCollection('leagues/orphan/decks'), [{ id: 'd9', n: 'parent missing' }]);
  assert.deepEqual(
    (await db.getCollection('gps')).map((d) => d.id),
    ['1', '10', '2'],
    'string order of ids, like Firestore'
  );
});

// ---------------------------------------------------------------------------------------------- isolation

test('deep copies: written data and returned documents are never shared with the store', async () => {
  const { db } = setup();
  const data = { list: [1, { x: 1 }], m: { a: 1 } };
  await db.setDoc('c/d', data);
  data.list.push(2);
  data.list[1].x = 99;
  data.m.a = 99;
  const first = await db.getDoc('c/d');
  assert.deepEqual(first, { id: 'd', list: [1, { x: 1 }], m: { a: 1 } });
  first.list.push('mutated');
  first.m.a = 'mutated';
  const second = await db.getDoc('c/d');
  assert.deepEqual(second, { id: 'd', list: [1, { x: 1 }], m: { a: 1 } });
  assert.notEqual(first, second);
  const docs = await db.getCollection('c');
  docs[0].m.a = 'mutated';
  assert.deepEqual((await db.getCollection('c'))[0].m, { a: 1 });
});

test('two store instances on the same storage see each other’s writes', async () => {
  const storage = memStorage();
  const a = setup({ storage }).db;
  const b = setup({ storage }).db;
  await a.setDoc('c/d', { v: 1 });
  assert.deepEqual(await b.getDoc('c/d'), { id: 'd', v: 1 });
  await b.updateDoc('c/d', { v: 2 });
  assert.deepEqual(await a.getDoc('c/d'), { id: 'd', v: 2 });
  await a.deleteDoc('c/d');
  assert.equal(await b.getDoc('c/d'), null);
});

test('corrupted storage content is treated as an empty database; invalid entries are ignored', async () => {
  const storage = memStorage({ 'af1.demo.db': '{not json' });
  const { db } = setup({ storage });
  assert.equal(await db.getDoc('c/d'), null);
  await db.setDoc('c/d', { a: 1 });
  assert.deepEqual(storedDb(storage), { 'c/d': { a: 1 } });

  const storage2 = memStorage({
    'af1.demo.db': JSON.stringify({ 'c/ok': { a: 1 }, 'c/num': 5, 'c': { x: 1 }, 'c/arr': [1], 'c/__x__': { a: 2 } }),
  });
  assert.deepEqual(await setup({ storage: storage2 }).db.getCollection('c'), [{ id: 'ok', a: 1 }]);
});

test('storage write failure → resource-exhausted; data and watchers untouched', async () => {
  const inner = memStorage();
  let failWrites = false;
  const storage = {
    getItem: (k) => inner.getItem(k),
    setItem: (k, v) => {
      if (failWrites) throw new DOMException('full', 'QuotaExceededError');
      inner.setItem(k, v);
    },
    removeItem: (k) => inner.removeItem(k),
  };
  const { db } = setup({ storage });
  await db.setDoc('c/d', { v: 1 });
  const seen = recorder();
  const unsubscribe = db.watchDoc('c/d', seen);
  await tick();
  failWrites = true;
  const err = await rejectsCode(() => db.setDoc('c/d', { v: 2 }), 'resource-exhausted');
  assert.match(err.message, /esaurito/);
  await tick();
  assert.deepEqual(await db.getDoc('c/d'), { id: 'd', v: 1 });
  assert.deepEqual(seen.calls, [{ id: 'd', v: 1 }]);
  unsubscribe();
});

test('storage read failure → unavailable; watchers receive onError and stop', async () => {
  const storage = {
    getItem: () => {
      throw new Error('access denied');
    },
    setItem: () => {},
    removeItem: () => {},
  };
  const { db } = setup({ storage });
  await rejectsCode(() => db.getDoc('c/d'), 'unavailable');
  const next = recorder();
  const errors = recorder();
  db.watchDoc('c/d', next, errors);
  await tick();
  assert.equal(next.calls.length, 0);
  assert.equal(errors.calls.length, 1);
  assert.equal(errors.calls[0].code, 'unavailable');
});

test('createLocalDocStore validates its options', () => {
  throwsCode(() => createLocalDocStore({ storage: {} }), 'invalid-argument');
  throwsCode(() => createLocalDocStore({ storage: memStorage(), now: 5 }), 'invalid-argument');
  throwsCode(() => createLocalDocStore({ storage: memStorage(), key: '' }), 'invalid-argument');
});

// ---------------------------------------------------------------------------------------------- batch

test('batch: applies set, update and delete in order as one commit', async () => {
  const { db, now } = setup({ start: 42 });
  await db.setDoc('c/old', { a: 1 });
  await db.batch([
    { type: 'set', path: 'c/new', data: { a: 1, at: SERVER_TIME } },
    { type: 'update', path: 'c/new', data: { 'm.b': 2 } },
    { type: 'set', path: 'c/new', data: { c: 3 }, merge: true },
    { type: 'delete', path: 'c/old' },
  ]);
  assert.equal(now(), 42);
  assert.deepEqual(await db.getCollection('c'), [{ id: 'new', a: 1, at: 42, m: { b: 2 }, c: 3 }]);
  await db.batch([]);
});

test('batch: all-or-nothing when an operation fails (update of a missing document)', async () => {
  const { db, storage } = setup();
  await db.setDoc('c/keep', { v: 1 });
  const before = storage.getItem('af1.demo.db');
  await rejectsCode(
    () =>
      db.batch([
        { type: 'set', path: 'c/a', data: { v: 1 } },
        { type: 'update', path: 'c/keep', data: { v: 2 } },
        { type: 'update', path: 'c/missing', data: { v: 3 } },
        { type: 'delete', path: 'c/keep' },
      ]),
    'not-found'
  );
  assert.equal(storage.getItem('af1.demo.db'), before, 'storage untouched');
  assert.equal(await db.getDoc('c/a'), null);
  assert.deepEqual(await db.getDoc('c/keep'), { id: 'keep', v: 1 });
});

test('batch: invalid operations are rejected before anything is written', async () => {
  const { db } = setup();
  await rejectsCode(() => db.batch([{ type: 'set', path: 'c/a', data: { v: 1 } }, { type: 'merge', path: 'c/b', data: {} }]), 'invalid-argument');
  await rejectsCode(() => db.batch([{ type: 'set', path: 'c/a', data: { v: 1 } }, { type: 'set', path: 'c', data: {} }]), 'invalid-argument');
  await rejectsCode(() => db.batch([{ type: 'set', path: 'c/a', data: { v: 1 } }, { type: 'set', path: 'c/b', data: { x: undefined } }]), 'invalid-argument');
  await rejectsCode(() => db.batch([{ type: 'set', path: 'c/a', data: { v: 1 } }, null]), 'invalid-argument');
  await rejectsCode(() => db.batch('nope'), 'invalid-argument');
  assert.equal(await db.getDoc('c/a'), null);
});

// ---------------------------------------------------------------------------------------------- transactions

test('transaction: reads, writes atomically and returns the function result', async () => {
  const { db } = setup();
  await db.setDoc('gps/1', { picks: ['a'], pickedDeckIds: ['d1'] });
  const result = await db.transaction(async (tx) => {
    const gp = await tx.get('gps/1');
    const missing = await tx.get('gps/2');
    assert.equal(missing, null);
    assert.deepEqual(gp, { id: '1', picks: ['a'], pickedDeckIds: ['d1'] });
    tx.update('gps/1', { picks: [...gp.picks, 'b'], pickedDeckIds: [...gp.pickedDeckIds, 'd2'] });
    tx.set('gps/2', { number: 2 });
    return gp.picks.length + 1;
  });
  assert.equal(result, 2);
  assert.deepEqual(await db.getDoc('gps/1'), { id: '1', picks: ['a', 'b'], pickedDeckIds: ['d1', 'd2'] });
  assert.deepEqual(await db.getDoc('gps/2'), { id: '2', number: 2 });
});

test('transaction: writes are buffered until the function resolves; methods chain', async () => {
  const { db } = setup();
  const result = await db.transaction(async (tx) => {
    const same = tx.set('c/a', { x: 1 }).set('c/b', { y: 1 }).delete('c/zzz');
    assert.equal(same, tx);
    assert.equal(await db.getDoc('c/a'), null, 'not visible before the commit');
    return 'done';
  });
  assert.equal(result, 'done');
  assert.deepEqual(await db.getDoc('c/a'), { id: 'a', x: 1 });
  assert.deepEqual(await db.getDoc('c/b'), { id: 'b', y: 1 });
});

test('transaction: an error thrown in the function discards every write and rejects with it', async () => {
  const { db } = setup();
  await db.setDoc('c/a', { v: 1 });
  const boom = new Error('Errore di dominio');
  let caught = null;
  try {
    await db.transaction(async (tx) => {
      await tx.get('c/a');
      tx.update('c/a', { v: 2 });
      tx.set('c/b', { v: 1 });
      throw boom;
    });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, boom);
  assert.deepEqual(await db.getDoc('c/a'), { id: 'a', v: 1 });
  assert.equal(await db.getDoc('c/b'), null);
});

test('transaction: a read after a write is rejected and fails the transaction even if caught', async () => {
  const { db } = setup();
  await db.setDoc('c/b', { v: 1 });
  const err = await rejectsCode(
    () =>
      db.transaction(async (tx) => {
        tx.set('c/a', { x: 1 });
        await tx.get('c/b');
      }),
    'invalid-argument'
  );
  assert.match(err.message, /letture/);
  await rejectsCode(
    () =>
      db.transaction(async (tx) => {
        tx.set('c/a', { x: 1 });
        try {
          await tx.get('c/b');
        } catch {
          // swallowed on purpose: Firestore still fails the transaction
        }
        return 'ok';
      }),
    'invalid-argument'
  );
  assert.equal(await db.getDoc('c/a'), null);
});

test('transaction: updating a document read as missing → not-found', async () => {
  const { db } = setup();
  await rejectsCode(
    () =>
      db.transaction(async (tx) => {
        const doc = await tx.get('c/none');
        assert.equal(doc, null);
        tx.update('c/none', { v: 1 });
      }),
    'not-found'
  );
  // a set before the update makes it valid
  await db.transaction(async (tx) => {
    await tx.get('c/none');
    tx.set('c/none', { v: 1 });
    tx.update('c/none', { w: 2 });
  });
  assert.deepEqual(await db.getDoc('c/none'), { id: 'none', v: 1, w: 2 });
});

test('transaction: updating a missing unread document fails at commit and discards the other writes', async () => {
  const { db } = setup();
  await rejectsCode(
    () =>
      db.transaction(async (tx) => {
        tx.set('c/a', { v: 1 });
        tx.update('c/ghost', { v: 1 });
      }),
    'not-found'
  );
  assert.equal(await db.getDoc('c/a'), null);
});

test('transaction: SERVER_TIME is the commit time', async () => {
  const { db, now } = setup({ start: 100 });
  await db.transaction(async (tx) => {
    tx.set('c/a', { at: SERVER_TIME });
    now.set(250);
  });
  assert.deepEqual(await db.getDoc('c/a'), { id: 'a', at: 250 });
});

test('transaction: re-runs the function when a document it read changed before the commit', async () => {
  const { db } = setup();
  await db.setDoc('c/counter', { n: 1 });
  let runs = 0;
  const result = await db.transaction(async (tx) => {
    runs += 1;
    const doc = await tx.get('c/counter');
    if (runs === 1) await db.setDoc('c/counter', { n: 10 }); // someone else writes meanwhile
    tx.update('c/counter', { n: doc.n + 1 });
    return doc.n;
  });
  assert.equal(runs, 2);
  assert.equal(result, 10);
  assert.deepEqual(await db.getDoc('c/counter'), { id: 'counter', n: 11 });
});

test('transaction: a document that appears after being read as missing is a conflict too', async () => {
  const { db } = setup();
  let runs = 0;
  await db.transaction(async (tx) => {
    runs += 1;
    const doc = await tx.get('c/slot');
    if (runs === 1) await db.setDoc('c/slot', { owner: 'other' });
    if (!doc) tx.set('c/slot', { owner: 'me' });
  });
  assert.equal(runs, 2);
  assert.deepEqual(await db.getDoc('c/slot'), { id: 'slot', owner: 'other' });
});

test('transaction: gives up with aborted after 5 conflicting attempts', async () => {
  const { db } = setup();
  await db.setDoc('c/hot', { n: 0 });
  let runs = 0;
  const err = await rejectsCode(
    () =>
      db.transaction(async (tx) => {
        runs += 1;
        const doc = await tx.get('c/hot');
        await db.setDoc('c/hot', { n: doc.n + 100 });
        tx.update('c/hot', { n: -1 });
      }),
    'aborted'
  );
  assert.equal(runs, 5);
  assert.match(err.message, /riprova/);
  assert.deepEqual(await db.getDoc('c/hot'), { id: 'hot', n: 500 });
});

test('transaction: the tx object cannot be used after the transaction ended', async () => {
  const { db } = setup();
  let saved = null;
  await db.transaction(async (tx) => {
    saved = tx;
  });
  throwsCode(() => saved.set('c/a', { x: 1 }), 'failed-precondition');
  throwsCode(() => saved.update('c/a', { x: 1 }), 'failed-precondition');
  throwsCode(() => saved.delete('c/a'), 'failed-precondition');
  await rejectsCode(() => saved.get('c/a'), 'failed-precondition');
  assert.equal(await db.getDoc('c/a'), null);
});

test('transaction: synchronous functions work; invalid data inside fails it; fn is required', async () => {
  const { db } = setup();
  assert.equal(await db.transaction(() => 7), 7);
  await rejectsCode(() => db.transaction((tx) => tx.set('c/a', { a: undefined })), 'invalid-argument');
  await rejectsCode(() => db.transaction((tx) => tx.set('c/a', { a: [SERVER_TIME] })), 'invalid-argument');
  await rejectsCode(() => db.transaction(null), 'invalid-argument');
  assert.equal(await db.getDoc('c/a'), null);
});

test('transaction: one notification per commit', async () => {
  const { db } = setup();
  const seen = recorder();
  const unsubscribe = db.watchCollection('c', seen);
  await tick();
  await db.transaction(async (tx) => {
    tx.set('c/a', { v: 1 });
    tx.set('c/b', { v: 1 });
    tx.update('c/a', { v: 2 });
  });
  await tick();
  assert.deepEqual(seen.calls, [[], [{ id: 'a', v: 2 }, { id: 'b', v: 1 }]]);
  unsubscribe();
});

// ---------------------------------------------------------------------------------------------- watchers

test('watchDoc: the first callback is asynchronous, with the current state', async () => {
  const { db } = setup();
  await db.setDoc('c/a', { v: 1 });
  const seen = recorder();
  const missing = recorder();
  const u1 = db.watchDoc('c/a', seen);
  const u2 = db.watchDoc('c/none', missing);
  assert.equal(seen.calls.length, 0, 'not synchronous');
  await tick();
  assert.deepEqual(seen.calls, [{ id: 'a', v: 1 }]);
  assert.deepEqual(missing.calls, [null]);
  u1();
  u2();
});

test('watchDoc: notified on set, update and delete of its document only', async () => {
  const { db } = setup();
  const seen = recorder();
  const unsubscribe = db.watchDoc('c/a', seen);
  await tick();
  await db.setDoc('c/a', { v: 1 });
  await db.setDoc('c/other', { v: 1 });
  await db.setDoc('c/a/sub/x', { v: 1 });
  await db.updateDoc('c/a', { v: 2 });
  await db.deleteDoc('c/a');
  await tick();
  assert.deepEqual(seen.calls, [null, { id: 'a', v: 1 }, { id: 'a', v: 2 }, null]);
  unsubscribe();
});

test('watchDoc: writes that leave the content unchanged do not notify', async () => {
  const { db } = setup();
  await db.setDoc('c/a', { v: 1 });
  const seen = recorder();
  const unsubscribe = db.watchDoc('c/a', seen);
  await tick();
  await db.setDoc('c/a', { v: 1 });
  await db.updateDoc('c/a', {});
  await db.setDoc('c/a', {}, { merge: true });
  await db.deleteDoc('c/none');
  await tick();
  assert.equal(seen.calls.length, 1);
  unsubscribe();
});

test('watchDoc: each notification carries the state of its own commit (one per commit)', async () => {
  const { db } = setup();
  const seen = recorder();
  const unsubscribe = db.watchDoc('c/a', seen);
  const p1 = db.setDoc('c/a', { v: 1 });
  const p2 = db.setDoc('c/a', { v: 2 });
  const p3 = db.batch([
    { type: 'update', path: 'c/a', data: { v: 3 } },
    { type: 'update', path: 'c/a', data: { w: 1 } },
  ]);
  await Promise.all([p1, p2, p3]);
  await tick();
  assert.deepEqual(seen.calls, [null, { id: 'a', v: 1 }, { id: 'a', v: 2 }, { id: 'a', v: 3, w: 1 }]);
  unsubscribe();
});

test('watchDoc: unsubscribe stops notifications, also before the first callback', async () => {
  const { db } = setup();
  const early = recorder();
  db.watchDoc('c/a', early)();
  const seen = recorder();
  const unsubscribe = db.watchDoc('c/a', seen);
  await tick();
  await db.setDoc('c/a', { v: 1 });
  unsubscribe();
  unsubscribe(); // idempotent
  await db.setDoc('c/a', { v: 2 });
  await tick();
  assert.deepEqual(early.calls, []);
  assert.deepEqual(seen.calls, [null, { id: 'a', v: 1 }], 'the notification queued before unsubscribe is dropped too');
});

test('watchCollection: initial state, then additions, changes and removals, sorted by id', async () => {
  const { db } = setup();
  await db.setDoc('decks/b', { name: 'B' });
  const seen = recorder();
  const unsubscribe = db.watchCollection('decks', seen);
  assert.equal(seen.calls.length, 0);
  await tick();
  await db.setDoc('decks/a', { name: 'A' });
  await db.updateDoc('decks/b', { name: 'B2' });
  await db.deleteDoc('decks/a');
  await tick();
  assert.deepEqual(seen.calls, [
    [{ id: 'b', name: 'B' }],
    [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    [{ id: 'a', name: 'A' }, { id: 'b', name: 'B2' }],
    [{ id: 'b', name: 'B2' }],
  ]);
  unsubscribe();
});

test('watchCollection: ignores sub-collections, parent documents and other collections', async () => {
  const { db } = setup();
  const seen = recorder();
  const unsubscribe = db.watchCollection('leagues/l1/decks', seen);
  await tick();
  await db.setDoc('leagues/l1', { name: 'L' });
  await db.setDoc('leagues/l1/decks/d1/notes/n', { x: 1 });
  await db.setDoc('leagues/l2/decks/d1', { x: 1 });
  await db.setDoc('leagues/l1/decksX/d1', { x: 1 });
  await tick();
  assert.deepEqual(seen.calls, [[]]);
  await db.setDoc('leagues/l1/decks/d1', { name: 'D' });
  await tick();
  assert.deepEqual(seen.calls, [[], [{ id: 'd1', name: 'D' }]]);
  unsubscribe();
});

test('watchCollection: one notification per batch commit', async () => {
  const { db } = setup();
  const seen = recorder();
  const unsubscribe = db.watchCollection('matches', seen);
  await tick();
  await db.batch([
    { type: 'set', path: 'matches/g1-r1-A', data: { p1: 'a', p2: 'd' } },
    { type: 'set', path: 'matches/g1-r1-B', data: { p1: 'b', p2: 'c' } },
    { type: 'set', path: 'gps/1', data: { status: 'racing' } },
  ]);
  await tick();
  assert.equal(seen.calls.length, 2);
  assert.deepEqual(seen.calls[1].map((m) => m.id), ['g1-r1-A', 'g1-r1-B']);
  unsubscribe();
});

test('watchers: every callback gets its own deep copy', async () => {
  const { db } = setup();
  const a = recorder();
  const b = recorder();
  const c = recorder();
  const u1 = db.watchDoc('c/a', a);
  const u2 = db.watchDoc('c/a', b);
  const u3 = db.watchCollection('c', c);
  await db.setDoc('c/a', { list: [1], m: { x: 1 } });
  await tick();
  const snapA = a.calls[a.calls.length - 1];
  const snapB = b.calls[b.calls.length - 1];
  assert.notEqual(snapA, snapB);
  snapA.list.push(2);
  snapA.m.x = 99;
  c.calls[c.calls.length - 1][0].m.x = 42;
  assert.deepEqual(snapB, { id: 'a', list: [1], m: { x: 1 } });
  assert.deepEqual(await db.getDoc('c/a'), { id: 'a', list: [1], m: { x: 1 } });
  u1();
  u2();
  u3();
});

test('watchers: a callback function is required; onError is optional', () => {
  const { db } = setup();
  throwsCode(() => db.watchDoc('c/a'), 'invalid-argument');
  throwsCode(() => db.watchCollection('c', 'nope'), 'invalid-argument');
  const unsubscribe = db.watchDoc('c/a', () => {}, 'not a function');
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe();
});

// ---------------------------------------------------------------------------------------------- cross-tab

test('cross-tab: a storage event for the db key refreshes the watchers of this tab', async () => {
  const storage = memStorage();
  const key = 'af1.test.crosstab';
  const tabA = createLocalDocStore({ storage, key, now: fakeClock() });
  const tabB = createLocalDocStore({ storage, key, now: fakeClock(), listenStorageEvents: false });
  const doc = recorder();
  const coll = recorder();
  const u1 = tabA.watchDoc('leagues/x', doc);
  const u2 = tabA.watchCollection('leagues', coll);
  await tick();
  await tabB.setDoc('leagues/x', { name: 'Da B' });
  await tick();
  assert.equal(doc.calls.length, 1, 'no event yet: the other tab only changed the storage');
  assert.deepEqual(await tabA.getDoc('leagues/x'), { id: 'x', name: 'Da B' }, 'reads are always fresh');

  window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated.key' }));
  await tick();
  assert.equal(doc.calls.length, 1, 'other keys are ignored');

  let otherArea = null;
  try {
    otherArea = window.sessionStorage;
  } catch {
    otherArea = null;
  }
  if (otherArea) {
    window.dispatchEvent(new StorageEvent('storage', { key, storageArea: otherArea }));
    await tick();
    assert.equal(doc.calls.length, 1, 'events of another storage area are ignored');
  }

  window.dispatchEvent(new StorageEvent('storage', { key }));
  await tick();
  assert.deepEqual(doc.calls, [null, { id: 'x', name: 'Da B' }]);
  assert.deepEqual(coll.calls, [[], [{ id: 'x', name: 'Da B' }]]);

  window.dispatchEvent(new StorageEvent('storage', { key }));
  await tick();
  assert.equal(doc.calls.length, 2, 'no duplicate when nothing changed');

  storage.removeItem(key); // the other tab cleared everything
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
  await tick();
  assert.deepEqual(doc.calls[2], null);
  u1();
  u2();
  await tabB.setDoc('leagues/y', { name: 'Y' });
  window.dispatchEvent(new StorageEvent('storage', { key }));
  await tick();
  assert.equal(doc.calls.length, 3, 'unsubscribed watchers are not refreshed');
});

test('cross-tab: storage events are ignored when listenStorageEvents is false', async () => {
  const storage = memStorage();
  const key = 'af1.test.crosstab.off';
  const tabA = createLocalDocStore({ storage, key, now: fakeClock(), listenStorageEvents: false });
  const tabB = createLocalDocStore({ storage, key, now: fakeClock(), listenStorageEvents: false });
  const seen = recorder();
  const unsubscribe = tabA.watchDoc('c/a', seen);
  await tick();
  await tabB.setDoc('c/a', { v: 1 });
  window.dispatchEvent(new StorageEvent('storage', { key }));
  await tick();
  assert.deepEqual(seen.calls, [null]);
  unsubscribe();
});

// ---------------------------------------------------------------------------------------------- DemoAuth

test('DemoAuth: starts signed out; onChange fires asynchronously with null', async () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  assert.equal(auth.mode, 'demo');
  assert.equal(auth.current(), null);
  assert.deepEqual(auth.demoUsers(), []);
  const seen = recorder();
  const unsubscribe = auth.onChange(seen);
  assert.equal(seen.calls.length, 0, 'not synchronous');
  await tick();
  assert.deepEqual(seen.calls, [null]);
  unsubscribe();
});

test('DemoAuth: demoCreateUser persists the user and signs in as it', async () => {
  const local = memStorage();
  const session = memStorage();
  const auth = createDemoAuth({ storage: local, session });
  const seen = recorder();
  const unsubscribe = auth.onChange(seen);
  await tick();
  const anna = auth.demoCreateUser('  Anna   Rossi ');
  assert.match(anna.uid, /^demo_[A-Za-z0-9]{20}$/);
  assert.deepEqual(anna, { uid: anna.uid, displayName: 'Anna Rossi', email: null, photoURL: null });
  assert.deepEqual(auth.current(), anna);
  assert.deepEqual(JSON.parse(local.getItem('af1.demo.users')), [anna]);
  assert.equal(session.getItem('af1.demo.currentUser'), anna.uid);
  assert.equal(local.getItem('af1.demo.lastUser'), anna.uid);
  await tick();
  assert.deepEqual(seen.calls, [null, anna]);
  const bruno = auth.demoCreateUser('Bruno');
  assert.deepEqual(auth.demoUsers().map((u) => u.displayName), ['Anna Rossi', 'Bruno']);
  await tick();
  assert.deepEqual(seen.calls[2], bruno);
  unsubscribe();
});

test('DemoAuth: demoCreateUser validates the name', () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  const err = throwsCode(() => auth.demoCreateUser('   '), 'invalid-argument');
  assert.match(err.message, /nome/);
  throwsCode(() => auth.demoCreateUser(null), 'invalid-argument');
  throwsCode(() => auth.demoCreateUser('x'.repeat(41)), 'invalid-argument');
  assert.equal(auth.demoCreateUser('x'.repeat(40)).displayName.length, 40);
});

test('DemoAuth: demoSwitch changes user and notifies; unknown uid → not-found; same user → no event', async () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  const anna = auth.demoCreateUser('Anna');
  const bruno = auth.demoCreateUser('Bruno');
  const seen = recorder();
  const unsubscribe = auth.onChange(seen);
  await tick();
  assert.deepEqual(auth.demoSwitch(anna.uid), anna);
  assert.deepEqual(auth.current(), anna);
  auth.demoSwitch(anna.uid);
  throwsCode(() => auth.demoSwitch('demo_nobody'), 'not-found');
  throwsCode(() => auth.demoSwitch(undefined), 'not-found');
  await tick();
  assert.deepEqual(seen.calls, [bruno, anna]);
  unsubscribe();
});

test('DemoAuth: user objects are copies', () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  const anna = auth.demoCreateUser('Anna');
  anna.displayName = 'Changed';
  auth.current().displayName = 'Changed';
  auth.demoUsers()[0].displayName = 'Changed';
  assert.equal(auth.current().displayName, 'Anna');
});

test('DemoAuth: signOut notifies and the tab stays signed out after a reload', async () => {
  const local = memStorage();
  const session = memStorage();
  const auth = createDemoAuth({ storage: local, session });
  const anna = auth.demoCreateUser('Anna');
  const seen = recorder();
  const unsubscribe = auth.onChange(seen);
  await tick();
  await auth.signOut();
  assert.equal(auth.current(), null);
  await tick();
  assert.deepEqual(seen.calls, [anna, null]);
  assert.equal(session.getItem('af1.demo.currentUser'), '');
  assert.equal(local.getItem('af1.demo.lastUser'), null, 'a new tab does not inherit a signed-out user');
  const reloaded = createDemoAuth({ storage: local, session });
  assert.equal(reloaded.current(), null);
  assert.deepEqual(reloaded.demoUsers(), [anna], 'users are kept');
  unsubscribe();
});

test('DemoAuth: two tabs (two session storages, one local storage) act as two different players', () => {
  const local = memStorage();
  const sessionA = memStorage();
  const sessionB = memStorage();
  const tabA = createDemoAuth({ storage: local, session: sessionA });
  const anna = tabA.demoCreateUser('Anna');

  const tabB = createDemoAuth({ storage: local, session: sessionB });
  assert.deepEqual(tabB.current(), anna, 'a new tab starts as the last user');
  assert.equal(sessionB.getItem('af1.demo.currentUser'), anna.uid, 'and keeps it for this tab');
  const bruno = tabB.demoCreateUser('Bruno');
  assert.deepEqual(tabB.current(), bruno);
  assert.deepEqual(tabA.current(), anna, 'tab A is still Anna');
  assert.deepEqual(tabA.demoUsers().map((u) => u.displayName), ['Anna', 'Bruno'], 'users are shared');

  assert.deepEqual(createDemoAuth({ storage: local, session: sessionA }).current(), anna, 'reload of A: Anna');
  assert.deepEqual(createDemoAuth({ storage: local, session: sessionB }).current(), bruno, 'reload of B: Bruno');
  assert.deepEqual(createDemoAuth({ storage: local, session: memStorage() }).current(), bruno, 'new tab: last user');

  tabA.demoSwitch(bruno.uid);
  tabB.demoSwitch(anna.uid);
  assert.deepEqual(tabA.current(), bruno);
  assert.deepEqual(tabB.current(), anna);
});

test('DemoAuth: Google and email sign-in are unsupported; completeEmailLink resolves false', async () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  const google = await rejectsCode(() => auth.signInWithGoogle(), 'unsupported');
  assert.match(google.message, /demo/);
  const email = await rejectsCode(() => auth.sendEmailLink('a@b.it'), 'unsupported');
  assert.match(email.message, /giocatore demo/);
  assert.equal(await auth.completeEmailLink(async () => 'a@b.it'), false);
  // The arguments of the Firebase adapter (return route) are accepted and ignored.
  await rejectsCode(() => auth.sendEmailLink('a@b.it', { next: '#/l/abc/entra/K7M2' }), 'unsupported');
  assert.equal(await auth.completeEmailLink(async () => 'a@b.it', { extra: true }), false);
  assert.equal(auth.current(), null, 'nobody signed in');
});

test('DemoAuth: onChange unsubscribe (also before the first call) and argument check', async () => {
  const auth = createDemoAuth({ storage: memStorage(), session: memStorage() });
  const early = recorder();
  auth.onChange(early)();
  const seen = recorder();
  const unsubscribe = auth.onChange(seen);
  await tick();
  unsubscribe();
  auth.demoCreateUser('Anna');
  await tick();
  assert.deepEqual(early.calls, []);
  assert.deepEqual(seen.calls, [null]);
  throwsCode(() => auth.onChange('nope'), 'invalid-argument');
});

test('DemoAuth: corrupted users list and stale session uid give no user', () => {
  const broken = createDemoAuth({
    storage: memStorage({ 'af1.demo.users': '{oops', 'af1.demo.lastUser': 'demo_x' }),
    session: memStorage(),
  });
  assert.deepEqual(broken.demoUsers(), []);
  assert.equal(broken.current(), null);

  const local = memStorage({
    'af1.demo.users': JSON.stringify([{ uid: 'demo_a', displayName: 'A' }, { nope: true }, null]),
  });
  const stale = createDemoAuth({ storage: local, session: memStorage({ 'af1.demo.currentUser': 'demo_gone' }) });
  assert.equal(stale.current(), null);
  assert.deepEqual(stale.demoUsers(), [{ uid: 'demo_a', displayName: 'A', email: null, photoURL: null }]);
  stale.demoSwitch('demo_a');
  assert.equal(stale.current().uid, 'demo_a');
});
