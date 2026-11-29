// Integration tests of the domain API (js/store/api.js) and the demo seed (js/store/demo-seed.js) on the demo
// DocStore + DemoAuth with in-memory storages, an injected clock and rng, and the bundled card pool.
import { test, assert } from './harness.js';
import bundled from '../data/cardpool.js';
import { createPool } from '../js/logic/cards.js';
import { serializeDecklist } from '../js/logic/decklist.js';
import { validateDeck } from '../js/logic/validate.js';
import { computeSeason } from '../js/logic/season.js';
import { eligiblePilots, rollDiceOrder, standingsDraftOrder } from '../js/logic/draft.js';
import { roundRobin } from '../js/logic/schedule.js';
import { DEFAULT_SETTINGS } from '../js/logic/settings.js';
import { fingerprintDecklist } from '../js/logic/hash.js';
import {
  INVITE_ALPHABET,
  createApi,
  generateInviteCode,
  generateSalt,
  normalizeMoxfieldUrl,
} from '../js/store/api.js';
import { createDemoAuth, createLocalDocStore, createMemoryStorage } from '../js/store/docstore-local.js';
import { DEMO_DECK_NAMES, DEMO_PLAYERS, buildDemoDecklists, seedDemoLeague } from '../js/store/demo-seed.js';

const POOL = createPool(bundled);
const DECKS = buildDemoDecklists(POOL);
const START = Date.UTC(2026, 0, 10, 18, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NAMES = ['Anna', 'Bruno', 'Carla', 'Dario'];
const BASICS = new Set(['Plains', 'Island', 'Swamp', 'Mountain', 'Forest']);

/** Deterministic rng (mulberry32). */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Lets every queued microtask (store listeners, watchLeague flushes) run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A fresh demo environment: in-memory store and auth, manual clock, seeded rng, bundled pool. `randomSalt`
 * replaces the crypto-backed salt of the list fingerprints.
 */
function setup({ rngSeed = 7, wrapDb, randomSalt } = {}) {
  const clock = { t: START };
  const now = () => clock.t;
  const storage = createMemoryStorage();
  const session = createMemoryStorage();
  const realDb = createLocalDocStore({ storage, now, listenStorageEvents: false });
  const db = wrapDb ? wrapDb(realDb) : realDb;
  const auth = createDemoAuth({ storage, session });
  const poolRequests = [];
  const api = createApi({
    db,
    auth,
    mode: 'demo',
    getPool: async (sets) => {
      poolRequests.push(sets);
      return POOL;
    },
    now,
    rng: seeded(rngSeed),
    ...(randomSalt ? { randomSalt } : {}),
  });
  const users = {};
  const env = {
    clock,
    storage,
    db,
    auth,
    api,
    users,
    poolRequests,
    /** Signs in as `name`, creating the demo user the first time. */
    as(name) {
      if (!users[name]) users[name] = auth.demoCreateUser(name);
      else auth.demoSwitch(users[name].uid);
      return users[name];
    },
    uid: (name) => users[name].uid,
    nameOf: (uid) => Object.keys(users).find((n) => users[n].uid === uid),
    tick(ms) {
      clock.t += ms;
    },
  };
  return env;
}

/** Awaits a rejection and checks its code (and message). */
async function rejectsWith(fn, code, pattern) {
  let error = null;
  try {
    await fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `expected an error with code "${code}"`);
  assert.equal(error.code, code, `code of "${error.message}"`);
  if (pattern) assert.match(error.message, pattern);
  return error;
}

/** Raw database content of the demo store (path → data). */
function rawDb(env) {
  return JSON.parse(env.storage.getItem('af1.demo.db') || '{}');
}

/**
 * A league organized by Anna where Bruno, Carla and Dario joined as constructors; each saves two decks
 * (demo lists, in DECKS order) and their GP 1 lists. GP 1 lists are revealed one hour later (clock not moved).
 * `noDeck` keys (e.g. 'Dario2') are not created, `noList` keys get no GP 1 list.
 */
async function buildLeague(env, { lists = true, reveal = true, noDeck = [], noList = [] } = {}) {
  const { api } = env;
  env.as('Anna');
  const lid = await api.createLeague({ name: 'Lega di prova', displayName: 'Anna' });
  const code = await api.getInviteCode(lid);
  for (const name of ['Bruno', 'Carla', 'Dario']) {
    env.as(name);
    await api.joinLeague(lid, code, { displayName: name });
  }
  const deckIds = {};
  for (const [i, name] of NAMES.entries()) {
    const user = env.as(name);
    for (const slot of [1, 2]) {
      const key = `${name}${slot}`;
      const deck = DECKS[i * 2 + slot - 1];
      if (noDeck.includes(key)) {
        deckIds[key] = `${user.uid}_${slot}`;
        continue;
      }
      const deckId = await api.saveDeckMeta(lid, { ownerId: user.uid, slot, name: deck.name });
      deckIds[key] = deckId;
      if (lists && !noList.includes(key)) await api.saveDecklist(lid, { deckId, text: deck.text });
    }
  }
  env.as('Anna');
  if (reveal) await api.setGpSchedule(lid, 1, { revealAt: env.clock.t + HOUR });
  return { lid, code, deckIds, deck: (key) => deckIds[key] };
}

/** Score where `winner` wins (2-0, or 2-1 when close) in p1/p2 orientation. */
function scoreFor(match, winner, close = false) {
  return winner === match.p1 ? { g1: 2, g2: close ? 1 : 0 } : { g1: close ? 1 : 0, g2: 2 };
}

/** Organizer opens the draft with `order` (names), every pilot picks (deck keys like 'Carla1'), race starts. */
async function draftAndRace(env, league, n, order, picks) {
  env.as('Anna');
  await env.api.startDraft(league.lid, n, { order: order.map(env.uid), method: 'manual' });
  for (const name of order) {
    env.as(name);
    await env.api.makePick(league.lid, n, league.deck(picks[name]));
  }
  env.as('Anna');
  return env.api.startRace(league.lid, n);
}

/** Every match: the pilot earlier in `ranking` wins (2-0 / 2-1 alternately); both players report it. */
async function playByRanking(env, league, matches, ranking) {
  const position = new Map(ranking.map((name, i) => [env.uid(name), i]));
  for (const [i, match] of matches.entries()) {
    const winner = position.get(match.p1) < position.get(match.p2) ? match.p1 : match.p2;
    const score = scoreFor(match, winner, i % 2 === 1);
    for (const pid of [match.p1, match.p2]) {
      env.as(env.nameOf(pid));
      await env.api.reportResult(league.lid, match.id, score);
    }
  }
  env.as('Anna');
}

/** GP 1 played and completed: order Anna, Bruno, Carla, Dario; ranking Carla, Anna, Dario, Bruno. */
async function playGp1(env, league) {
  env.tick(2 * HOUR);
  const matches = await draftAndRace(env, league, 1, NAMES, { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' });
  await playByRanking(env, league, matches, ['Carla', 'Anna', 'Dario', 'Bruno']);
  env.as('Anna');
  return env.api.completeGp(league.lid, 1);
}

/** Season standings from the current database. */
async function seasonOf(env, lid) {
  const [league, participants, decks, gps] = await Promise.all([
    env.api.getLeague(lid),
    env.db.getCollection(`leagues/${lid}/participants`),
    env.db.getCollection(`leagues/${lid}/decks`),
    env.db.getCollection(`leagues/${lid}/gps`),
  ]);
  return computeSeason({ settings: league.settings, participants, decks, gps });
}

const pointsOf = (season, uid) => season.drivers.find((d) => d.pid === uid).points;

/** A copy of a demo list with `k` spell copies replaced by basic lands (exactly k changes on the 75). */
function withChanges(deck, k) {
  const main = deck.main.map((e) => ({ ...e }));
  let left = k;
  for (const entry of main) {
    if (left === 0) break;
    if (BASICS.has(entry.name)) continue;
    const take = Math.min(left, entry.qty);
    entry.qty -= take;
    left -= take;
  }
  const basic = main.find((e) => BASICS.has(e.name));
  basic.qty += k;
  return serializeDecklist({ main: main.filter((e) => e.qty > 0), side: deck.side });
}

/** A copy of a demo list with 2 copies moved main→side and 2 side→main (0 changes on the 75). */
function withSwap(deck) {
  const main = deck.main.map((e) => ({ ...e }));
  const side = deck.side.map((e) => ({ ...e }));
  const out = main.find((e) => !BASICS.has(e.name) && e.qty >= 2);
  out.qty -= 2;
  side.push({ name: out.name, qty: 2 });
  let moved = 0;
  for (const entry of side) {
    if (moved === 2 || entry.name === out.name) continue;
    const take = Math.min(2 - moved, entry.qty);
    entry.qty -= take;
    moved += take;
    main.push({ name: entry.name, qty: take });
  }
  return serializeDecklist({ main: main.filter((e) => e.qty > 0), side: side.filter((e) => e.qty > 0) });
}

// ------------------------------------------------------------------------------------------------ helpers

test('generateInviteCode: 10 characters without I, O, 0, 1', () => {
  assert.equal(INVITE_ALPHABET.length, 32);
  assert.ok(!/[IO01]/.test(INVITE_ALPHABET));
  const rng = seeded(1);
  for (let i = 0; i < 50; i += 1) {
    const code = generateInviteCode(rng);
    assert.match(code, /^[A-HJ-NP-Z2-9]{10}$/);
  }
  assert.equal(generateInviteCode(() => 0), 'AAAAAAAAAA');
  assert.equal(generateInviteCode(() => 0.9999999), '9999999999');
  assert.equal(generateInviteCode(() => 1), '9999999999', 'out-of-range rng is clamped');
  assert.match(generateInviteCode(), /^[A-HJ-NP-Z2-9]{10}$/, 'default crypto rng');
});

test('normalizeMoxfieldUrl: accepts Moxfield deck links only', () => {
  assert.equal(normalizeMoxfieldUrl(''), '');
  assert.equal(normalizeMoxfieldUrl('   '), '');
  assert.equal(normalizeMoxfieldUrl(null), '');
  assert.equal(normalizeMoxfieldUrl(undefined), '');
  assert.equal(normalizeMoxfieldUrl('https://moxfield.com/decks/aB3_x-9'), 'https://moxfield.com/decks/aB3_x-9');
  assert.equal(normalizeMoxfieldUrl(' https://www.moxfield.com/decks/abc/ '), 'https://moxfield.com/decks/abc');
  assert.equal(normalizeMoxfieldUrl('http://moxfield.com/decks/abc?utm=1#x'), 'https://moxfield.com/decks/abc');
  assert.equal(normalizeMoxfieldUrl('moxfield.com/decks/abc'), 'https://moxfield.com/decks/abc');
  for (const bad of ['https://example.com/decks/abc', 'https://moxfield.com/users/abc', 'https://moxfield.com/decks/',
    'https://moxfield.com.evil.it/decks/abc', 'ftp://moxfield.com/decks/abc', 'javascript:alert(1)', 42]) {
    let error = null;
    try {
      normalizeMoxfieldUrl(bad);
    } catch (err) {
      error = err;
    }
    assert.ok(error && error.code === 'invalid-argument', `rejects ${bad}`);
    assert.match(error.message, /Moxfield/);
  }
});

test('createApi requires db and auth', () => {
  assert.throws(() => createApi({}), /db/);
  assert.throws(() => createApi({ db: {}, auth: {} }), /auth/);
});

// ------------------------------------------------------------------------------------------------ leagues

test('createLeague writes the league, invite, GP 1, organizer and user documents', async () => {
  const env = setup();
  await rejectsWith(() => env.api.createLeague({ name: 'Senza utente' }), 'unauthenticated', /accedere/);
  const anna = env.as('Anna');
  await rejectsWith(() => env.api.createLeague({ name: 'ab' }), 'invalid-argument', /da 3 a 60/);
  await rejectsWith(() => env.api.createLeague({ name: 'x'.repeat(61) }), 'invalid-argument', /da 3 a 60/);
  const lid = await env.api.createLeague({
    name: '  Lega   del   giovedì ',
    settings: { gpCount: '5', maxChanges: 3, bogus: true },
    displayName: 'Anna la Rossa',
  });
  assert.match(lid, /^[A-Za-z0-9]{20}$/);
  const league = await env.db.getDoc(`leagues/${lid}`);
  assert.deepEqual(league, {
    id: lid,
    name: 'Lega del giovedì',
    ownerUid: anna.uid,
    adminUids: [anna.uid],
    createdAt: START,
    status: 'active',
    registrationOpen: true,
    currentGp: 1,
    settings: { ...DEFAULT_SETTINGS, gpCount: 5, maxChanges: 3, sets: ['dsk', 'dft', 'eoe'],
      pointsByPilots: { '3': [10, 6, 3], '4': [10, 6, 3, 1], '5': [10, 6, 3, 1, 0] } },
  });
  const invite = await env.db.getDoc(`leagues/${lid}/private/invite`);
  assert.match(invite.code, /^[A-HJ-NP-Z2-9]{10}$/);
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'development');
  assert.equal(gp1.number, 1);
  assert.deepEqual(gp1.picks, []);
  assert.equal(gp1.revealAt, null);
  const me = await env.db.getDoc(`leagues/${lid}/participants/${anna.uid}`);
  assert.deepEqual(me, {
    id: anna.uid, uid: anna.uid, displayName: 'Anna la Rossa', isConstructor: true, active: true,
    managed: false, joinedAt: START, joinedGp: 1,
  });
  const userDoc = await env.db.getDoc(`users/${anna.uid}`);
  assert.deepEqual(userDoc, { id: anna.uid, displayName: 'Anna', leagues: [lid] });

  // Organizer only: no participant; the user list keeps both leagues.
  const lid2 = await env.api.createLeague({ name: 'Solo organizzazione', organizerPlays: false });
  assert.equal(await env.db.getDoc(`leagues/${lid2}/participants/${anna.uid}`), null);
  assert.deepEqual((await env.db.getDoc(`users/${anna.uid}`)).leagues, [lid, lid2]);
  // No stored document carries an `id` field: ids come from the paths.
  for (const [path, data] of Object.entries(rawDb(env))) assert.ok(!('id' in data), `${path} stores an id`);
});

test('listMyLeagues: newest first, roles, deleted leagues skipped', async () => {
  const env = setup();
  await rejectsWith(() => env.api.listMyLeagues(), 'unauthenticated');
  env.as('Anna');
  assert.deepEqual(await env.api.listMyLeagues(), []);
  const league = await buildLeague(env, { lists: false, reveal: false });
  const other = await env.api.createLeague({ name: 'Seconda lega' });
  const mine = await env.api.listMyLeagues();
  assert.deepEqual(mine.map((l) => l.id), [other, league.lid]);
  assert.deepEqual(mine[1], { id: league.lid, name: 'Lega di prova', status: 'active', currentGp: 1, isAdmin: true, isOwner: true });
  env.as('Bruno');
  assert.deepEqual(await env.api.listMyLeagues(), [
    { id: league.lid, name: 'Lega di prova', status: 'active', currentGp: 1, isAdmin: false, isOwner: false },
  ]);
  env.as('Anna');
  await env.api.deleteLeague(other);
  env.as('Bruno');
  await env.db.setDoc(`users/${env.uid('Bruno')}`, { leagues: [league.lid, 'missingLeague', 'bad/id'] }, { merge: true });
  assert.deepEqual((await env.api.listMyLeagues()).map((l) => l.id), [league.lid]);
});

test('getLeague returns null for a missing league and normalized settings otherwise', async () => {
  const env = setup();
  env.as('Anna');
  assert.equal(await env.api.getLeague('nope'), null);
  await rejectsWith(() => env.api.getLeague('a/b'), 'invalid-argument');
  const lid = await env.api.createLeague({ name: 'Lega' });
  await env.db.updateDoc(`leagues/${lid}`, { settings: { gpCount: 3 } });
  const league = await env.api.getLeague(lid);
  assert.equal(league.settings.gpCount, 3);
  assert.equal(league.settings.maxChanges, 5);
});

test('invite codes: organizers only, regenerating invalidates the old link', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  env.as('Bruno');
  await rejectsWith(() => env.api.getInviteCode(league.lid), 'permission-denied', /organizzatori/);
  await rejectsWith(() => env.api.regenerateInviteCode(league.lid), 'permission-denied');
  env.as('Anna');
  assert.equal(await env.api.getInviteCode(league.lid), league.code);
  const fresh = await env.api.regenerateInviteCode(league.lid);
  assert.notEqual(fresh, league.code);
  assert.equal(await env.api.getInviteCode(league.lid), fresh);
  env.as('Enzo');
  await rejectsWith(() => env.api.joinLeague(league.lid, league.code), 'permission-denied', /invito/);
  await env.api.joinLeague(league.lid, fresh.toLowerCase(), { displayName: 'Enzo' });
  // A missing code is generated on demand.
  env.as('Anna');
  await env.db.deleteDoc(`leagues/${league.lid}/private/invite`);
  const regenerated = await env.api.getInviteCode(league.lid);
  assert.match(regenerated, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.equal((await env.db.getDoc(`leagues/${league.lid}/private/invite`)).code, regenerated);
});

test('joinLeague: wrong code, closed registration, double join, join phases', async () => {
  const env = setup();
  env.as('Anna');
  const lid = await env.api.createLeague({ name: 'Lega', displayName: 'Anna' });
  const code = await env.api.getInviteCode(lid);
  await rejectsWith(() => env.api.joinLeague('missing', code), 'not-found', /Campionato non trovato/);

  const bruno = env.as('Bruno');
  await rejectsWith(() => env.api.joinLeague(lid, 'ZZZZZZZZZZ'), 'permission-denied', /invito/);
  await rejectsWith(() => env.api.joinLeague(lid, ''), 'invalid-argument', /invito/);
  await rejectsWith(() => env.api.joinLeague(lid, code, { displayName: 'x'.repeat(41) }), 'invalid-argument', /40/);
  env.as('Anna');
  await env.api.updateLeague(lid, { registrationOpen: false });
  env.as('Bruno');
  await rejectsWith(() => env.api.joinLeague(lid, code), 'failed-precondition', /iscrizioni sono chiuse/);
  env.as('Anna');
  await env.api.updateLeague(lid, { registrationOpen: true });

  env.as('Bruno');
  const pid = await env.api.joinLeague(lid, ` ${code.slice(0, 5)} ${code.slice(5)} `, { displayName: '  Bruno  B. ' });
  assert.equal(pid, bruno.uid);
  const participant = await env.db.getDoc(`leagues/${lid}/participants/${pid}`);
  assert.deepEqual(participant, {
    id: pid, uid: pid, displayName: 'Bruno B.', isConstructor: true, active: true, managed: false,
    joinedAt: START, joinedGp: 1,
  });
  assert.deepEqual(await env.db.getDoc(`leagues/${lid}/joinRequests/${pid}`), { id: pid, code, at: START });
  assert.deepEqual((await env.db.getDoc(`users/${pid}`)).leagues, [lid]);

  // Double join: refused, but the league goes back into the user's list.
  await env.db.updateDoc(`users/${pid}`, { leagues: [] });
  await rejectsWith(() => env.api.joinLeague(lid, code), 'failed-precondition', /già parte/);
  assert.deepEqual((await env.db.getDoc(`users/${pid}`)).leagues, [lid]);

  // After the GP 1 reveal (still in development): GP 1 pilot, but not a constructor.
  env.as('Anna');
  await env.api.setGpSchedule(lid, 1, { revealAt: START - MINUTE });
  env.as('Carla');
  await env.api.joinLeague(lid, code, { displayName: 'Carla', isConstructor: true });
  const carla = await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Carla')}`);
  assert.equal(carla.joinedGp, 1);
  assert.equal(carla.isConstructor, false);
  // A pilot-only join keeps the account name when no name is given.
  env.as('Dario');
  await env.api.joinLeague(lid, code, { isConstructor: false });
  const dario = await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Dario')}`);
  assert.equal(dario.displayName, 'Dario');
  assert.equal(dario.isConstructor, false);
});

test('updateLeague: fields, settings lock after the GP 1 reveal, adminUids owner only', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  await rejectsWith(() => env.api.updateLeague(lid, { ownerUid: 'x' }), 'invalid-argument', /ownerUid/);
  await rejectsWith(() => env.api.updateLeague(lid, { registrationOpen: 'no' }), 'invalid-argument');
  await rejectsWith(() => env.api.updateLeague(lid, null), 'invalid-argument');
  await env.api.updateLeague(lid, { name: '  Nuovo nome ', settings: { gpCount: 3 }, registrationOpen: false });
  let doc = await env.db.getDoc(`leagues/${lid}`);
  assert.equal(doc.name, 'Nuovo nome');
  assert.equal(doc.settings.gpCount, 3);
  assert.equal(doc.settings.minMain, 60);
  assert.equal(doc.registrationOpen, false);

  // Co-organizer: owner only, the owner must stay.
  const bruno = env.uid('Bruno');
  await env.api.updateLeague(lid, { adminUids: [env.uid('Anna'), bruno, bruno] });
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}`)).adminUids, [env.uid('Anna'), bruno]);
  await rejectsWith(() => env.api.updateLeague(lid, { adminUids: [bruno] }), 'invalid-argument', /creatore/);
  await rejectsWith(() => env.api.updateLeague(lid, { adminUids: ['a/b'] }), 'invalid-argument');
  env.as('Bruno');
  await env.api.updateLeague(lid, { name: 'Nome di Bruno' });
  await rejectsWith(() => env.api.updateLeague(lid, { adminUids: [env.uid('Anna')] }), 'permission-denied', /creatore/);
  await rejectsWith(() => env.api.deleteLeague(lid), 'permission-denied', /creatore/);

  // Settings are locked once the GP 1 lists are public.
  env.as('Anna');
  await env.api.setGpSchedule(lid, 1, { revealAt: START - MINUTE });
  await rejectsWith(() => env.api.updateLeague(lid, { settings: { gpCount: 4 } }), 'failed-precondition', /regole/);
  await env.api.updateLeague(lid, { name: 'Ancora modificabile' });
  doc = await env.db.getDoc(`leagues/${lid}`);
  assert.equal(doc.name, 'Ancora modificabile');
  assert.equal(doc.settings.gpCount, 3);
});

test('participants: managed participants, self rename, organizer changes and role lock', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const marco = await env.api.addManagedParticipant(lid, { displayName: 'Marco', isConstructor: true });
  assert.match(marco, /^m_[A-Za-z0-9]{20}$/);
  assert.deepEqual(await env.db.getDoc(`leagues/${lid}/participants/${marco}`), {
    id: marco, uid: null, displayName: 'Marco', isConstructor: true, active: true, managed: true,
    joinedAt: START, joinedGp: 1,
  });
  await rejectsWith(() => env.api.addManagedParticipant(lid, { displayName: ' ' }), 'invalid-argument');
  await rejectsWith(() => env.api.addManagedParticipant(lid, { displayName: 'Ugo', joinedGp: 9 }), 'invalid-argument', /da 1 a 4/);
  await rejectsWith(
    () => env.api.addManagedParticipant(lid, { displayName: 'Ugo', isConstructor: true, joinedGp: 2 }),
    'failed-precondition',
    /solo piloti/
  );
  const ugo = await env.api.addManagedParticipant(lid, { displayName: 'Ugo', joinedGp: 3 });
  assert.equal((await env.db.getDoc(`leagues/${lid}/participants/${ugo}`)).joinedGp, 3);

  // The organizer manages decks of a managed constructor.
  const deckId = await env.api.saveDeckMeta(lid, { ownerId: marco, slot: 1, name: 'Mazzo di Marco' });
  assert.equal(deckId, `${marco}_1`);

  // Self: only the display name.
  env.as('Bruno');
  await env.api.updateParticipant(lid, env.uid('Bruno'), { displayName: '  Bruno il Grande ' });
  assert.equal((await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Bruno')}`)).displayName, 'Bruno il Grande');
  await rejectsWith(() => env.api.updateParticipant(lid, env.uid('Bruno'), { active: false }), 'permission-denied');
  await rejectsWith(() => env.api.updateParticipant(lid, env.uid('Carla'), { displayName: 'X' }), 'permission-denied');
  await rejectsWith(() => env.api.addManagedParticipant(lid, { displayName: 'Ugo' }), 'permission-denied');

  // Organizer: role (before the reveal), active, joinedGp.
  env.as('Anna');
  await env.api.updateParticipant(lid, env.uid('Dario'), { isConstructor: false, active: false });
  let dario = await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Dario')}`);
  assert.equal(dario.isConstructor, false);
  assert.equal(dario.active, false);
  await rejectsWith(() => env.api.updateParticipant(lid, ugo, { isConstructor: true }), 'failed-precondition', /GP 1/);
  await rejectsWith(() => env.api.updateParticipant(lid, env.uid('Dario'), { uid: 'x' }), 'invalid-argument');
  await rejectsWith(() => env.api.updateParticipant(lid, 'missing', { active: true }), 'not-found');
  await env.api.setGpSchedule(lid, 1, { revealAt: START - MINUTE });
  await rejectsWith(
    () => env.api.updateParticipant(lid, env.uid('Dario'), { isConstructor: true }),
    'failed-precondition',
    /ruolo/
  );
  await env.api.updateParticipant(lid, env.uid('Dario'), { active: true, isConstructor: false, joinedGp: 2 });
  dario = await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Dario')}`);
  assert.equal(dario.active, true);
  assert.equal(dario.joinedGp, 2);
  // After the reveal a managed participant can only be a pilot.
  await rejectsWith(
    () => env.api.addManagedParticipant(lid, { displayName: 'Lia', isConstructor: true, joinedGp: 1 }),
    'failed-precondition'
  );
});

// ------------------------------------------------------------------------------------------------ decks

test('saveDeckMeta: owner or organizer, name length and uniqueness, frozen after the GP 1 reveal, no link', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const bruno = env.as('Bruno');
  const deckId = league.deck('Bruno1');
  assert.equal(deckId, `${bruno.uid}_1`);
  const stored = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.deepEqual(stored, {
    id: deckId, ownerId: bruno.uid, slot: 1, name: DEMO_DECK_NAMES[2], active: true, submissions: {}, createdAt: START,
  });

  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: env.uid('Carla'), slot: 1, name: 'Furto' }), 'permission-denied');
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 3, name: 'Terzo' }), 'invalid-argument', /da 1 a 2/);
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 0, name: 'Zero' }), 'invalid-argument');
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: '   ' }), 'invalid-argument', /nome/);
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'x'.repeat(61) }), 'invalid-argument', /60/);
  // Uniqueness ignores case, accents and spacing; the deck's own name is fine.
  await rejectsWith(
    () => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: '  alba   POLARE ' }),
    'invalid-argument',
    /Alba Polare/
  );
  // The Moxfield link belongs to the hidden list versions (saveDecklist): here it is ignored, even when invalid.
  await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Brace Nera', moxfieldUrl: 'https://example.com/x' });
  await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Brace Nera', moxfieldUrl: 'www.moxfield.com/decks/Br4ce' });
  let deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.ok(!('moxfieldUrl' in deck), 'the public deck document has no link');
  await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Brace Viva' });
  deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.equal(deck.name, 'Brace Viva');
  assert.deepEqual(Object.keys(deck).sort(), ['active', 'createdAt', 'id', 'name', 'ownerId', 'slot', 'submissions']);

  // Pilot-only participants have no decks.
  env.as('Enzo');
  await env.api.joinLeague(lid, league.code, { displayName: 'Enzo', isConstructor: false });
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: env.uid('Enzo'), slot: 1, name: 'Mio' }), 'failed-precondition', /solo pilota/);
  env.as('Anna');
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: env.uid('Enzo'), slot: 1, name: 'Mio' }), 'failed-precondition');
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: 'nobody', slot: 1, name: 'Mio' }), 'not-found');

  // After the GP 1 reveal the name is frozen for the owner, not for the organizer; saving it unchanged is fine.
  await env.api.setGpSchedule(lid, 1, { revealAt: START - MINUTE });
  env.as('Bruno');
  await rejectsWith(() => env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Altro nome' }), 'failed-precondition', /nome del mazzo/);
  assert.equal(await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Brace Viva' }), deckId);
  assert.equal(await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1 }), deckId, 'an omitted name keeps the current one');
  assert.equal((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).name, 'Brace Viva');
  env.as('Anna');
  await env.api.saveDeckMeta(lid, { ownerId: bruno.uid, slot: 1, name: 'Correzione organizzatore' });
  deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.equal(deck.name, 'Correzione organizzatore');
  assert.equal(deck.active, true);
  assert.equal(deck.createdAt, START);

  // Withdrawal (organizers only).
  await env.api.setDeckActive(lid, deckId, false);
  assert.equal((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).active, false);
  await rejectsWith(() => env.api.setDeckActive(lid, deckId, 'no'), 'invalid-argument');
  await rejectsWith(() => env.api.setDeckActive(lid, 'nope_1', true), 'not-found');
  env.as('Bruno');
  await rejectsWith(() => env.api.setDeckActive(lid, deckId, true), 'permission-denied');
});

test('setDeckActive: the deck of a «Solo pilota» cannot go back in the draft until they build again', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: false });
  const { lid } = league;
  const deckId = league.deck('Bruno1');
  env.as('Anna');
  await env.api.updateParticipant(lid, env.uid('Bruno'), { isConstructor: false });
  await env.api.setDeckActive(lid, deckId, false);
  await rejectsWith(() => env.api.setDeckActive(lid, deckId, true), 'failed-precondition', /solo pilota/);
  assert.equal((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).active, false);
  await env.api.updateParticipant(lid, env.uid('Bruno'), { isConstructor: true });
  await env.api.setDeckActive(lid, deckId, true);
  assert.equal((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).active, true);
});

// ------------------------------------------------------------------------------------------------ lists

test('saveDecklist: legal list, receipt, hidden until the reveal, visible to owner and submitter', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const bruno = env.as('Bruno');
  const deckId = league.deck('Bruno1');
  const result = await env.api.saveDecklist(lid, { deckId, text: DECKS[2].text });
  assert.equal(result.gp, 1);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(result.changes, null, 'first version: changes are not counted');
  assert.equal(result.diff, null);
  assert.ok(result.validation.ok);
  assert.equal(result.validation.mainCount, 60);
  assert.equal(result.validation.sideCount, DECKS[2].side.reduce((s, e) => s + e.qty, 0));
  assert.deepEqual(env.poolRequests[env.poolRequests.length - 1], ['dsk', 'dft', 'eoe']);

  const deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.deepEqual(deck.submissions, {
    1: { fingerprint: result.fingerprint, at: START, changes: null, mainCount: 60, sideCount: result.validation.sideCount, by: bruno.uid },
  });
  const list = await env.api.getDecklist(lid, deckId, 1);
  assert.match(list.salt, /^[0-9a-f]{32}$/);
  assert.deepEqual(
    { ...list, main: undefined, side: undefined },
    { id: `${deckId}_1`, deckId, ownerId: bruno.uid, gp: 1, raw: DECKS[2].text, moxfieldUrl: '', salt: list.salt,
      fingerprint: result.fingerprint, submittedBy: bruno.uid, submittedAt: START }
  );
  assert.deepEqual(list.main, DECKS[2].main);
  assert.deepEqual(list.side, DECKS[2].side);
  assert.equal(result.moxfieldUrl, '');
  // The public receipt is the salted fingerprint: whoever can read the list (with its salt) can verify it.
  assert.equal(result.fingerprint, await fingerprintDecklist(list, list.salt));
  assert.notEqual(result.fingerprint, await fingerprintDecklist(list), 'not the unsalted fingerprint');
  assert.ok(!JSON.stringify(deck).includes(list.salt), 'the salt is not in the public deck document');

  // Hidden from other players (and organizers who did not submit it) until the reveal.
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  assert.deepEqual(await env.api.getEffectiveDecklist(lid, deckId, 1), { hidden: true });
  env.as('Anna');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  env.auth.signOut();
  await settle();
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });

  env.as('Anna');
  await env.api.setGpSchedule(lid, 1, { revealAt: START + HOUR });
  env.tick(HOUR - 1);
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  env.tick(1);
  assert.equal((await env.api.getDecklist(lid, deckId, 1)).fingerprint, result.fingerprint);
  const effective = await env.api.getEffectiveDecklist(lid, deck, 3);
  assert.equal(effective.version, 1);
  assert.equal(effective.list.fingerprint, result.fingerprint);
  // No list: null (version or document missing).
  assert.equal(await env.api.getDecklist(lid, league.deck('Carla1'), 1), null);
  assert.equal(await env.api.getEffectiveDecklist(lid, league.deck('Carla1'), 1), null);
  assert.equal(await env.api.getEffectiveDecklist(lid, 'unknown_1', 1), null);
  await rejectsWith(() => env.api.getDecklist(lid, deckId, 0), 'invalid-argument');
});

test('saveDecklist: illegal or unreadable lists are rejected for players and accepted for organizers', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const deckId = league.deck('Bruno1');
  const short = serializeDecklist({ main: DECKS[2].main.slice(0, 5), side: [] });
  env.as('Bruno');
  let err = await rejectsWith(() => env.api.saveDecklist(lid, { deckId, text: short }), 'invalid-argument', /almeno 60/);
  assert.equal(err.validation.ok, false);
  err = await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId, text: `${DECKS[2].text.replace('\n\nSideboard', '\n4 Lightning Bolt\n\nSideboard')}` }),
    'invalid-argument',
    /Lightning Bolt/
  );
  assert.ok(err.validation.errors.some((e) => e.code === 'UNKNOWN_CARD'));
  err = await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId, text: `${DECKS[2].text}\nqualcosa di strano` }),
    'invalid-argument',
    /Riga \d+/
  );
  assert.equal(err.parseErrors.length, 1);
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId, text: '   ' }), 'invalid-argument', /Incolla/);
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId, text: 'x'.repeat(20001) }), 'invalid-argument', /lunga/);
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId: league.deck('Carla1'), text: DECKS[4].text }), 'permission-denied');
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId: 'missing_1', text: DECKS[4].text }), 'not-found');
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).submissions, {}, 'nothing was written');

  // The organizer may force an illegal list for someone else's deck; unknown cards are kept as typed.
  env.as('Anna');
  const forced = `${short}2 Lightning Bolt\nriga illeggibile\n`;
  const result = await env.api.saveDecklist(lid, { deckId, text: forced });
  assert.equal(result.validation.ok, false);
  assert.equal(result.parseErrors.length, 1);
  assert.equal(result.validation.mainCount, DECKS[2].main.slice(0, 5).reduce((s, e) => s + e.qty, 0) + 2);
  // The owner sees it (owner), and so does the organizer (submitter); the others do not.
  env.as('Bruno');
  const stored = await env.api.getDecklist(lid, deckId, 1);
  assert.equal(stored.submittedBy, env.uid('Anna'));
  assert.ok(stored.main.some((e) => e.name === 'Lightning Bolt' && e.qty === 2));
  env.as('Anna');
  assert.equal((await env.api.getDecklist(lid, deckId, 1)).fingerprint, result.fingerprint);
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  // Empty after parsing: refused for everyone.
  env.as('Anna');
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId, text: '0 Island\n// commento' }), 'invalid-argument', /vuota/);
});

test('saveDecklist: submission window (reveal for players, draft for everyone)', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR); // GP 1 lists are public now
  env.as('Bruno');
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: league.deck('Bruno1'), text: DECKS[2].text }),
    'failed-precondition',
    /già state pubblicate/
  );
  env.as('Anna');
  const fixed = await env.api.saveDecklist(lid, { deckId: league.deck('Bruno1'), text: DECKS[3].text });
  assert.equal(fixed.changes, null, 'still the first version of GP 1');
  await env.api.startDraft(lid, 1, { order: NAMES.map(env.uid), method: 'manual' });
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: league.deck('Bruno1'), text: DECKS[2].text }),
    'failed-precondition',
    /fase di sviluppo/
  );
});

test('generateSalt: 32 lower-case hex characters from crypto.getRandomValues, a new one every time', () => {
  const salts = new Set();
  for (let i = 0; i < 20; i += 1) {
    const salt = generateSalt();
    assert.match(salt, /^[0-9a-f]{32}$/);
    salts.add(salt);
  }
  assert.equal(salts.size, 20);
});

test('saveDecklist: every version gets a fresh salt, kept only in the hidden list; the receipt is salted', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const deckId = league.deck('Bruno1');
  env.as('Bruno');
  const first = await env.api.saveDecklist(lid, { deckId, text: DECKS[2].text });
  const firstSalt = (await env.api.getDecklist(lid, deckId, 1)).salt;
  const again = await env.api.saveDecklist(lid, { deckId, text: DECKS[2].text });
  const stored = await env.api.getDecklist(lid, deckId, 1);
  assert.notEqual(again.fingerprint, first.fingerprint, 'same list saved twice: two different fingerprints');
  assert.notEqual(stored.salt, firstSalt);
  assert.equal(again.fingerprint, await fingerprintDecklist(stored, stored.salt));
  assert.equal(first.fingerprint, await fingerprintDecklist(stored, firstSalt));
  const deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.equal(deck.submissions['1'].fingerprint, again.fingerprint);
  assert.deepEqual(Object.keys(deck.submissions['1']).sort(), ['at', 'by', 'changes', 'fingerprint', 'mainCount', 'sideCount']);
  const raw = rawDb(env);
  const holders = Object.keys(raw).filter((path) => JSON.stringify(raw[path]).includes(stored.salt));
  assert.deepEqual(holders, [`leagues/${lid}/decklists/${deckId}_1`], 'the salt lives only in the hidden list');

  // An injected salt source is used as it is; a malformed salt blocks the save and nothing is written.
  const fixed = setup({ randomSalt: () => '0123456789abcdef0123456789abcdef' });
  const fixedLeague = await buildLeague(fixed, { lists: false, reveal: false });
  fixed.as('Carla');
  const saved = await fixed.api.saveDecklist(fixedLeague.lid, { deckId: fixedLeague.deck('Carla1'), text: DECKS[4].text });
  const list = await fixed.api.getDecklist(fixedLeague.lid, fixedLeague.deck('Carla1'), 1);
  assert.equal(list.salt, '0123456789abcdef0123456789abcdef');
  assert.equal(saved.fingerprint, await fingerprintDecklist(list, '0123456789abcdef0123456789abcdef'));
  const broken = setup({ randomSalt: () => 'ABCDEF' });
  const brokenLeague = await buildLeague(broken, { lists: false, reveal: false });
  broken.as('Carla');
  await rejectsWith(
    () => broken.api.saveDecklist(brokenLeague.lid, { deckId: brokenLeague.deck('Carla1'), text: DECKS[4].text }),
    'internal'
  );
  assert.deepEqual((await broken.db.getDoc(`leagues/${brokenLeague.lid}/decks/${brokenLeague.deck('Carla1')}`)).submissions, {});
});

test('saveDecklist: the Moxfield link is stored with the list version and hidden like it', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const deckId = league.deck('Bruno1');
  env.as('Bruno');
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId, text: DECKS[2].text, moxfieldUrl: 'https://example.com/decks/x' }),
    'invalid-argument',
    /Moxfield/
  );
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).submissions, {}, 'nothing written');
  const saved = await env.api.saveDecklist(lid, { deckId, text: DECKS[2].text, moxfieldUrl: ' www.moxfield.com/decks/Br4ce/?a=1 ' });
  assert.equal(saved.moxfieldUrl, 'https://moxfield.com/decks/Br4ce');
  assert.equal((await env.api.getDecklist(lid, deckId, 1)).moxfieldUrl, 'https://moxfield.com/decks/Br4ce');
  const deck = await env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  assert.ok(!JSON.stringify(deck).includes('moxfield'), 'nothing about the link in the public deck document');

  // Hidden from the others until the reveal, like the list; public afterwards.
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  env.as('Anna');
  assert.deepEqual(await env.api.getDecklist(lid, deckId, 1), { hidden: true });
  await env.api.setGpSchedule(lid, 1, { revealAt: START + HOUR });
  env.tick(HOUR);
  env.as('Carla');
  assert.equal((await env.api.getDecklist(lid, deckId, 1)).moxfieldUrl, 'https://moxfield.com/decks/Br4ce');
  assert.equal((await env.api.getEffectiveDecklist(lid, deckId, 2)).list.moxfieldUrl, 'https://moxfield.com/decks/Br4ce');

  // A new version without a link has none: the link is not inherited.
  env.as('Anna');
  const relinked = await env.api.saveDecklist(lid, { deckId, text: DECKS[2].text });
  assert.equal(relinked.moxfieldUrl, '');
  assert.equal((await env.api.getDecklist(lid, deckId, 1)).moxfieldUrl, '');
});

test('late decks: after the GP 1 reveal only an organizer creates a deck or delivers one without earlier lists', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true, noDeck: ['Dario2'], noList: ['Carla2'] });
  const { lid } = league;
  env.tick(2 * HOUR); // the GP 1 lists are public
  env.as('Dario');
  await rejectsWith(
    () => env.api.saveDeckMeta(lid, { ownerId: env.uid('Dario'), slot: 2, name: 'Ritardatario' }),
    'failed-precondition',
    /^Le liste del GP 1 sono già state pubblicate: un nuovo mazzo lo può aggiungere solo un organizzatore\.$/
  );
  assert.equal(await env.db.getDoc(`leagues/${lid}/decks/${league.deck('Dario2')}`), null);
  // Existing decks are not affected by the lock (the name stays frozen as before).
  assert.equal(await env.api.saveDeckMeta(lid, { ownerId: env.uid('Dario'), slot: 1, name: DECKS[6].name }), league.deck('Dario1'));
  env.as('Anna');
  assert.equal(await env.api.saveDeckMeta(lid, { ownerId: env.uid('Dario'), slot: 2, name: 'Ritardatario' }), league.deck('Dario2'));

  await playGp1(env, league); // Carla2 and Dario2 have no GP 1 list
  assert.equal((await env.api.getLeague(lid)).currentGp, 2);
  const lockMessage =
    /^Questo mazzo non ha liste dei GP precedenti: dopo la pubblicazione delle liste del GP 1 solo un organizzatore può consegnare un mazzo nuovo\.$/;
  env.as('Carla');
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId: league.deck('Carla2'), text: DECKS[5].text }), 'failed-precondition', lockMessage);
  env.as('Dario');
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId: league.deck('Dario2'), text: DECKS[7].text }), 'failed-precondition', lockMessage);
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/decks/${league.deck('Carla2')}`)).submissions, {}, 'nothing written');

  // A deck with its GP 1 list develops as usual, with a link of its own for the new version.
  env.as('Carla');
  const update = await env.api.saveDecklist(lid, {
    deckId: league.deck('Carla1'),
    text: withChanges(DECKS[4], 2),
    moxfieldUrl: 'https://moxfield.com/decks/carla-gp2',
  });
  assert.equal(update.gp, 2);
  assert.equal(update.changes, 2);
  assert.equal((await env.api.getDecklist(lid, league.deck('Carla1'), 1)).moxfieldUrl, '');
  assert.equal((await env.api.getDecklist(lid, league.deck('Carla1'), 2)).moxfieldUrl, 'https://moxfield.com/decks/carla-gp2');
  env.as('Bruno');
  assert.deepEqual(await env.api.getDecklist(lid, league.deck('Carla1'), 2), { hidden: true });

  // Organizers may force a late deck in: its first version, changes not counted.
  env.as('Anna');
  const forced = await env.api.saveDecklist(lid, { deckId: league.deck('Carla2'), text: DECKS[5].text });
  assert.equal(forced.gp, 2);
  assert.equal(forced.changes, null);
  assert.equal((await env.api.saveDecklist(lid, { deckId: league.deck('Dario2'), text: DECKS[7].text })).changes, null);
  // The owner still cannot change it in GP 2: there is no earlier list to count the changes against.
  env.as('Carla');
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: league.deck('Carla2'), text: withChanges(DECKS[5], 1) }),
    'failed-precondition',
    lockMessage
  );
  assert.deepEqual(Object.keys((await env.db.getDoc(`leagues/${lid}/decks/${league.deck('Carla2')}`)).submissions), ['2']);
});

// ------------------------------------------------------------------------------------------------ draft

test('startDraft: validations, dice order for GP 1, reveal time', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  const pids = NAMES.map(env.uid);
  env.as('Bruno');
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 2, { order: pids }), 'failed-precondition', /GP in preparazione \(GP 1\)/);
  await rejectsWith(() => env.api.startDraft(lid, 5, { order: pids }), 'invalid-argument', /4 GP/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: [pids[0]] }), 'failed-precondition', /almeno 2 piloti/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: [pids[0], pids[0]] }), 'invalid-argument', /due volte/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: [pids[0], 'stranger'] }), 'invalid-argument', /^Non può correre il GP 1: stranger\.$/);
  await rejectsWith(
    () => env.api.startDraft(lid, 1, { order: [pids[0], 'stranger', 'other'] }),
    'invalid-argument',
    /^Non possono correre il GP 1: stranger e other\.$/
  );
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids, method: 'coin' }), 'invalid-argument', /Metodo/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids, dice: { [pids[0]]: [21] } }), 'invalid-argument', /dado/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids, dice: { stranger: [3] } }), 'invalid-argument', /dado/);
  // A withdrawn pilot is not eligible; withdrawn decks or decks without a list are not draftable.
  await env.api.updateParticipant(lid, pids[3], { active: false });
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'invalid-argument', /Dario/);
  await env.api.updateParticipant(lid, pids[3], { active: true });
  for (const key of ['Anna1', 'Anna2', 'Bruno1', 'Bruno2', 'Carla1']) await env.api.setDeckActive(lid, league.deck(key), false);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'failed-precondition', /Mazzi insufficienti: 3/);
  for (const key of ['Anna1', 'Anna2', 'Bruno1', 'Bruno2', 'Carla1']) await env.api.setDeckActive(lid, league.deck(key), true);
  // Nothing written so far.
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).status, 'development');

  // GP 1: dice order from the logic helper; the reveal is moved to now (it was in the future).
  const dice = rollDiceOrder(pids, seeded(99));
  env.tick(10 * MINUTE);
  const started = await env.api.startDraft(lid, 1, { order: dice.order, dice: dice.dice, method: 'dice' });
  assert.deepEqual(started, { order: dice.order, dice: dice.dice, method: 'dice' });
  let gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'draft');
  assert.deepEqual(gp.draftOrder, dice.order);
  assert.deepEqual(gp.dice, dice.dice);
  assert.equal(gp.orderMethod, 'dice');
  assert.deepEqual(gp.picks, []);
  assert.deepEqual(gp.pickedDeckIds, []);
  assert.equal(gp.revealAt, START + 10 * MINUTE);
  // Lists are public as soon as the draft starts.
  env.as('Carla');
  assert.equal((await env.api.getDecklist(lid, league.deck('Bruno1'), 1)).deckId, league.deck('Bruno1'));
  env.as('Anna');
  await rejectsWith(() => env.api.setGpSchedule(lid, 1, { revealAt: START + 5 * HOUR }), 'failed-precondition');

  // Restart before any pick: allowed; a past reveal is kept. Without an order the API rolls the dice itself.
  env.tick(MINUTE);
  const auto = await env.api.startDraft(lid, 1);
  assert.equal(auto.method, 'dice');
  assert.deepEqual([...auto.order].sort(), [...pids].sort());
  for (const pid of pids) assert.ok(auto.dice[pid].every((r) => r >= 1 && r <= 20));
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.revealAt, START + 10 * MINUTE);
  assert.deepEqual(gp.draftOrder, auto.order);
  const proposal = await env.api.proposeDraftOrder(lid, 1);
  assert.equal(proposal.method, 'dice');
  assert.equal(proposal.order.length, 4);
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).draftOrder.join(), auto.order.join(), 'propose writes nothing');

  env.as(env.nameOf(auto.order[0]));
  await env.api.makePick(lid, 1, league.deck('Dario2'));
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'failed-precondition', /annulla/);
});

test('picks: turn order, deck rules, organizer picks for the pilot on turn, undo, startRace', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  env.as('Anna');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Anna1')), 'failed-precondition', /draft non è in corso/);
  await env.api.setDeckActive(lid, league.deck('Dario2'), false);
  await env.api.startDraft(lid, 1, { order: ['Carla', 'Anna', 'Dario', 'Bruno'].map(env.uid), method: 'manual' });
  await rejectsWith(() => env.api.startRace(lid, 1), 'failed-precondition', /draft non è concluso/);

  env.as('Anna');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno1')), 'failed-precondition', /Non è il tuo turno/);
  env.as('Bruno');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno1'), { pid: env.uid('Carla') }), 'permission-denied');
  env.as('Carla');
  await rejectsWith(() => env.api.makePick(lid, 1, 'missing_9'), 'not-found');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Dario2')), 'failed-precondition', /ritirato/);
  const pick = await env.api.makePick(lid, 1, league.deck('Carla1'));
  assert.deepEqual(pick, { pid: env.uid('Carla'), deckId: league.deck('Carla1'), at: START + 2 * HOUR, by: env.uid('Carla') });

  // Anna is on turn: the deck Carla took is gone.
  env.as('Anna');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Carla1')), 'failed-precondition', /già stato scelto/);
  env.tick(MINUTE);
  await env.api.makePick(lid, 1, league.deck('Anna2'));
  // Dario is on turn: the organizer picks for him (and only for the pilot on turn).
  await rejectsWith(
    () => env.api.makePick(lid, 1, league.deck('Bruno1'), { pid: env.uid('Bruno') }),
    'failed-precondition',
    /turno di questo pilota/
  );
  await env.api.makePick(lid, 1, league.deck('Bruno1'), { pid: env.uid('Dario') });
  let gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.deepEqual(gp.picks[2], { pid: env.uid('Dario'), deckId: league.deck('Bruno1'), at: START + 2 * HOUR + MINUTE, by: env.uid('Anna') });
  assert.deepEqual(gp.pickedDeckIds, ['Carla1', 'Anna2', 'Bruno1'].map(league.deck));

  // Undo (organizers only), then pick again. With `expect` only the pick the organizer saw is undone.
  env.as('Dario');
  await rejectsWith(() => env.api.undoLastPick(lid, 1), 'permission-denied');
  env.as('Anna');
  const shown = { count: 3, pid: env.uid('Dario'), deckId: league.deck('Bruno1') };
  for (const stale of [
    { ...shown, count: 2 },
    { ...shown, pid: env.uid('Anna') },
    { ...shown, deckId: league.deck('Anna2') },
  ]) {
    await rejectsWith(
      () => env.api.undoLastPick(lid, 1, { expect: stale }),
      'failed-precondition',
      /^La scelta da annullare è cambiata: ricontrolla e riprova\.$/
    );
  }
  for (const bad of ['3', { ...shown, count: 0 }, { ...shown, count: 2.5 }, { count: 3, pid: 7, deckId: shown.deckId }, { count: 3 }]) {
    await rejectsWith(() => env.api.undoLastPick(lid, 1, { expect: bad }), 'invalid-argument');
  }
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).picks.length, 3, 'nothing undone');
  const undone = await env.api.undoLastPick(lid, 1, { expect: shown });
  assert.equal(undone.deckId, league.deck('Bruno1'));
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.picks.length, 2);
  assert.deepEqual(gp.pickedDeckIds, ['Carla1', 'Anna2'].map(league.deck));
  // The same dialog confirmed twice: the second time the shown pick is gone, nothing else is undone.
  await rejectsWith(() => env.api.undoLastPick(lid, 1, { expect: shown }), 'failed-precondition', /cambiata/);
  // Without `expect` the last pick goes, whatever it is (the previous behaviour).
  const plain = await env.api.undoLastPick(lid, 1, {});
  assert.equal(plain.deckId, league.deck('Anna2'));
  env.as('Anna');
  await env.api.makePick(lid, 1, league.deck('Anna2'));
  await env.api.makePick(lid, 1, league.deck('Bruno1'), { pid: env.uid('Dario') });
  await env.api.undoLastPick(lid, 1, { expect: null });
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.deepEqual(gp.pickedDeckIds, ['Carla1', 'Anna2'].map(league.deck));
  env.as('Dario');
  await env.api.makePick(lid, 1, league.deck('Dario1')); // own deck: allowed
  env.as('Bruno');
  await env.api.makePick(lid, 1, league.deck('Anna1'));
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno2')), 'failed-precondition', /già scelto il mazzo/);

  env.as('Anna');
  const matches = await env.api.startRace(lid, 1);
  const order = ['Carla', 'Anna', 'Dario', 'Bruno'].map(env.uid);
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'racing');
  assert.equal(gp.startedAt, START + 2 * HOUR + MINUTE);
  assert.deepEqual(gp.pilots, order);
  assert.deepEqual(gp.deckByPilot, {
    [order[0]]: league.deck('Carla1'),
    [order[1]]: league.deck('Anna2'),
    [order[2]]: league.deck('Dario1'),
    [order[3]]: league.deck('Anna1'),
  });
  // The rulebook table for 4 pilots: 1-4 and 2-3, then 1-3 and 2-4, then 1-2 and 3-4.
  const stored = await env.db.getCollection(`leagues/${lid}/matches`);
  assert.equal(stored.length, 6);
  const expected = roundRobin(4).flatMap((r) =>
    r.matches.map((m) => ({ id: `g1-r${r.round}-${m.table}`, p1: order[m.a - 1], p2: order[m.b - 1], round: r.round, table: m.table }))
  );
  assert.deepEqual(expected.map((m) => m.id), ['g1-r1-A', 'g1-r1-B', 'g1-r2-A', 'g1-r2-B', 'g1-r3-A', 'g1-r3-B']);
  for (const m of expected) {
    const doc = stored.find((s) => s.id === m.id);
    assert.deepEqual(doc, { ...m, gp: 1, g1: null, g2: null, status: 'pending', reports: {}, adminResult: null,
      confirmedAt: null, updatedAt: null, updatedBy: null });
  }
  assert.equal(matches.length, 6);
  for (const path of Object.keys(rawDb(env)).filter((p) => p.includes('/matches/'))) {
    assert.ok(!('id' in rawDb(env)[path]), 'matches are stored without id');
  }
  await rejectsWith(() => env.api.startRace(lid, 1), 'failed-precondition', /già partita/);
  await rejectsWith(() => env.api.undoLastPick(lid, 1), 'failed-precondition', /non è in corso/);
});

// ------------------------------------------------------------------------------------------------ results

test('reportResult: reported, confirmed, disputed, organizer override and clear', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  const matches = await draftAndRace(env, league, 1, NAMES, { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' });
  const m = matches.find((x) => x.id === 'g1-r1-A'); // Anna (p1) vs Dario (p2)
  assert.equal(m.p1, env.uid('Anna'));
  assert.equal(m.p2, env.uid('Dario'));

  env.as('Carla');
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 0 }), 'permission-denied', /tue partite/);
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 0 }, { asPid: env.uid('Anna') }), 'permission-denied');
  env.as('Dario');
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 1, g2: 1 }), 'invalid-argument', /2-0, 2-1/);
  await rejectsWith(() => env.api.reportResult(lid, 'g1-r9-Z', { g1: 2, g2: 0 }), 'not-found');
  env.tick(MINUTE);
  let match = await env.api.reportResult(lid, m.id, { g1: 2, g2: 1 });
  assert.equal(match.status, 'reported');
  let doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.equal(doc.status, 'reported');
  assert.equal(doc.g1, 2);
  assert.equal(doc.g2, 1);
  assert.deepEqual(doc.reports, { [env.uid('Dario')]: { g1: 2, g2: 1, at: START + 2 * HOUR + MINUTE, by: env.uid('Dario') } });
  assert.equal(doc.updatedBy, env.uid('Dario'));
  assert.equal(doc.confirmedAt, null);

  env.as('Anna');
  env.tick(MINUTE);
  match = await env.api.reportResult(lid, m.id, { g1: '2', g2: '1' });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.equal(doc.confirmedAt, START + 2 * HOUR + 2 * MINUTE);
  assert.equal(doc.adminResult, null);

  // Another match: the two reports differ → disputed; the organizer settles it.
  const d = matches.find((x) => x.id === 'g1-r1-B'); // Bruno (p1) vs Carla (p2)
  env.as('Bruno');
  await env.api.reportResult(lid, d.id, { g1: 2, g2: 0 });
  env.as('Carla');
  match = await env.api.reportResult(lid, d.id, { g1: 0, g2: 2 });
  assert.equal(match.status, 'disputed');
  env.as('Bruno');
  await rejectsWith(() => env.api.adminSetResult(lid, d.id, { g1: 2, g2: 0 }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.adminSetResult(lid, d.id, { g1: 3, g2: 0 }), 'invalid-argument');
  match = await env.api.adminSetResult(lid, d.id, { g1: 1, g2: 2 });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${d.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.deepEqual(doc.adminResult, { g1: 1, g2: 2, at: env.clock.t, by: env.uid('Anna') });
  assert.equal(Object.keys(doc.reports).length, 2, 'players reports are kept');
  // A later player report does not override the organizer.
  env.as('Bruno');
  await env.api.reportResult(lid, d.id, { g1: 2, g2: 1 });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${d.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.equal(doc.g1, 1);
  assert.equal(doc.g2, 2);

  // The organizer reports on behalf of a player (asPid), or clears the result.
  const o = matches.find((x) => x.id === 'g1-r2-A'); // Anna vs Carla
  env.as('Anna');
  await rejectsWith(() => env.api.reportResult(lid, o.id, { g1: 2, g2: 0 }, { asPid: env.uid('Bruno') }), 'invalid-argument', /non gioca/);
  const other = matches.find((x) => x.id === 'g1-r2-B'); // Bruno vs Dario: Anna does not play it
  await rejectsWith(() => env.api.reportResult(lid, other.id, { g1: 2, g2: 0 }), 'invalid-argument', /per quale pilota/);
  match = await env.api.reportResult(lid, other.id, { g1: 0, g2: 2 }, { asPid: env.uid('Dario') });
  assert.equal(match.reports[env.uid('Dario')].by, env.uid('Anna'));
  assert.equal(match.status, 'reported');
  match = await env.api.clearResult(lid, other.id);
  doc = await env.db.getDoc(`leagues/${lid}/matches/${other.id}`);
  assert.equal(doc.status, 'pending');
  assert.deepEqual(doc.reports, {});
  assert.equal(doc.g1, null);
  assert.equal(doc.adminResult, null);
  env.as('Dario');
  await rejectsWith(() => env.api.clearResult(lid, other.id), 'permission-denied');
});

test('completeGp: blocked until final, unconfirmed results, 3-way tie resolved by a tiebreak, force', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  const matches = await draftAndRace(env, league, 1, NAMES, { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' });
  const [anna, bruno, carla, dario] = NAMES.map(env.uid);
  await rejectsWith(() => env.api.completeGp(lid, 1), 'failed-precondition', /Mancano ancora 6 risultati/);
  env.as('Bruno');
  await rejectsWith(() => env.api.completeGp(lid, 1), 'permission-denied');
  env.as('Anna');

  // Cycle Anna > Bruno > Carla > Anna (2-1 each) and all three beat Dario 2-0: same wins and game difference.
  const winners = { [`${anna}|${bruno}`]: anna, [`${bruno}|${carla}`]: bruno, [`${carla}|${anna}`]: carla };
  const winnerOf = (m) => winners[`${m.p1}|${m.p2}`] || winners[`${m.p2}|${m.p1}`] || (m.p1 === dario ? m.p2 : m.p1);
  for (const m of matches) {
    const winner = winnerOf(m);
    const close = m.p1 !== dario && m.p2 !== dario;
    env.as(env.nameOf(m.p1));
    await env.api.reportResult(lid, m.id, scoreFor(m, winner, close));
  }
  env.as('Anna');
  await rejectsWith(() => env.api.completeGp(lid, 1), 'failed-precondition', /6 risultati sono ancora da confermare/);
  const err = await rejectsWith(() => env.api.completeGp(lid, 1, { force: true }), 'failed-precondition', /spareggio/);
  assert.match(err.message, /Anna, Bruno e Carla \(1° posto\)/);
  assert.deepEqual(err.standings.pendingTiebreaks, [{ pids: [anna, bruno, carla].sort(), position: 1 }]);

  // Tiebreak validation, then the sudden death: Bruno first, Carla second, Anna third.
  env.as('Dario');
  await rejectsWith(() => env.api.setTiebreak(lid, 1, { pids: [anna, bruno, carla], order: [bruno, carla, anna] }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.setTiebreak(lid, 1, { pids: [anna], order: [anna] }), 'invalid-argument');
  await rejectsWith(() => env.api.setTiebreak(lid, 1, { pids: [anna, bruno, carla], order: [anna, bruno] }), 'invalid-argument', /ordine/);
  await rejectsWith(() => env.api.setTiebreak(lid, 1, { pids: [anna, 'outsider'], order: [anna, 'outsider'] }), 'invalid-argument', /piloti di questo GP/);
  await env.api.setTiebreak(lid, 1, { pids: [carla, anna, bruno], order: [anna, carla, bruno], note: 'prima prova' });
  const tiebreaks = await env.api.setTiebreak(lid, 1, { pids: [carla, anna, bruno], order: [bruno, carla, anna], note: ' Game secco: Bruno vince ' });
  assert.equal(tiebreaks.length, 1, 'same pid set: replaced');
  const gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.deepEqual(gp.tiebreaks, [
    { pids: [anna, bruno, carla].sort(), order: [bruno, carla, anna], note: 'Game secco: Bruno vince', by: anna, at: env.clock.t },
  ]);
  await rejectsWith(() => env.api.completeGp(lid, 1), 'failed-precondition', /da confermare/);
  const final = await env.api.completeGp(lid, 1, { force: true });
  assert.deepEqual(final.pointsTable, [10, 6, 3, 1]);
  assert.deepEqual(final.rows.map((r) => [r.pid, r.position, r.points]), [[bruno, 1, 10], [carla, 2, 6], [anna, 3, 3], [dario, 4, 1]]);
  assert.deepEqual(final.rows[0], {
    pid: bruno, position: 1, points: 10, deckId: league.deck('Carla1'), deckOwnerId: carla,
    matchWins: 2, matchLosses: 1, gameWins: 5, gameLosses: 3,
  });
  const stored = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(stored.status, 'completed');
  assert.deepEqual(stored.final, final);
  assert.equal(stored.completedAt, env.clock.t);
  assert.equal((await env.api.getLeague(lid)).currentGp, 2);
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/2`)).status, 'development');
  await rejectsWith(() => env.api.completeGp(lid, 1), 'failed-precondition', /già concluso/);
  await rejectsWith(() => env.api.setTiebreak(lid, 1, { pids: [anna, bruno], order: [anna, bruno] }), 'failed-precondition');
  await rejectsWith(() => env.api.reportResult(lid, matches[0].id, { g1: 2, g2: 0 }, { asPid: matches[0].p1 }), 'failed-precondition', /in gara/);
  await rejectsWith(() => env.api.adminSetResult(lid, matches[0].id, { g1: 2, g2: 0 }), 'failed-precondition', /riapri/);
  // Removing the tiebreak entry is possible while racing (after a reopen).
  await env.api.reopenGp(lid, 1);
  assert.deepEqual(await env.api.setTiebreak(lid, 1, { pids: [anna, bruno, carla], order: null }), []);
});

test('completeGp: why it cannot complete yet, with singular/plural forms; disputed results block a forced completion too', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  const matches = await draftAndRace(env, league, 1, NAMES, { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' });
  const rank = new Map(['Carla', 'Anna', 'Dario', 'Bruno'].map((name, i) => [env.uid(name), i]));
  const winnerOf = (m) => (rank.get(m.p1) < rank.get(m.p2) ? m.p1 : m.p2);
  const loserOf = (m) => (winnerOf(m) === m.p1 ? m.p2 : m.p1);
  const report = async (m, pid, winner) => {
    env.as(env.nameOf(pid));
    await env.api.reportResult(lid, m.id, scoreFor(m, winner));
  };
  const complete = (options) => {
    env.as('Anna');
    return env.api.completeGp(lid, 1, options);
  };
  const [m0, m1, ...rest] = matches;
  for (const m of rest) for (const pid of [m.p1, m.p2]) await report(m, pid, winnerOf(m));

  await rejectsWith(() => complete(), 'failed-precondition', /^Mancano ancora 2 risultati: il GP non si può concludere\.$/);
  await report(m0, m0.p1, winnerOf(m0));
  await rejectsWith(() => complete(), 'failed-precondition', /^Manca ancora 1 risultato: il GP non si può concludere\.$/);
  await rejectsWith(() => complete({ force: true }), 'failed-precondition', /^Manca ancora 1 risultato/);
  await report(m1, m1.p1, winnerOf(m1));
  await rejectsWith(
    () => complete(),
    'failed-precondition',
    /^2 risultati sono ancora da confermare: confermali o correggili, oppure concludi il GP forzando i risultati segnati\.$/
  );
  await report(m1, m1.p2, winnerOf(m1));
  await rejectsWith(
    () => complete(),
    'failed-precondition',
    /^1 risultato è ancora da confermare: confermalo o correggilo, oppure concludi il GP forzando i risultati segnati\.$/
  );

  // A disputed result never counts: completing (forced or not) asks to settle it first.
  await report(m0, m0.p2, loserOf(m0));
  assert.equal((await env.db.getDoc(`leagues/${lid}/matches/${m0.id}`)).status, 'disputed');
  const single = /^C’è un risultato contestato: correggilo o impostalo come organizzatore prima di concludere il GP\.$/;
  await rejectsWith(() => complete(), 'failed-precondition', single);
  await rejectsWith(() => complete({ force: true }), 'failed-precondition', single);
  await report(m1, m1.p1, loserOf(m1)); // a confirmed result changed by one player: disputed
  await rejectsWith(
    () => complete({ force: true }),
    'failed-precondition',
    /^Ci sono 2 risultati contestati: correggili o impostali come organizzatore prima di concludere il GP\.$/
  );
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).status, 'racing', 'nothing written');

  // The organizer settles both: the GP completes.
  env.as('Anna');
  for (const m of [m0, m1]) await env.api.adminSetResult(lid, m.id, scoreFor(m, winnerOf(m)));
  const final = await complete();
  assert.deepEqual(final.rows.map((r) => env.nameOf(r.pid)), ['Carla', 'Anna', 'Dario', 'Bruno']);
});

// ------------------------------------------------------------------------------------------------ penalties, reopen

test('penalties: zero points in both championships, also after completion; removePenalty', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  await playGp1(env, league); // Carla 10 (deck Dario1), Anna 6 (Bruno1), Dario 3 (Anna1), Bruno 1 (Carla1)
  let season = await seasonOf(env, lid);
  assert.equal(pointsOf(season, env.uid('Carla')), 10);
  assert.equal(season.constructors.find((c) => c.pid === env.uid('Dario')).points, 10);

  env.as('Bruno');
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: env.uid('Carla'), reason: 'Accordo' }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: env.uid('Carla'), reason: '  ' }), 'invalid-argument', /motivo/);
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: 'nobody', reason: 'x' }), 'not-found');
  await rejectsWith(() => env.api.addPenalty(lid, 3, { pid: env.uid('Carla'), reason: 'x' }), 'not-found', /GP 3/);
  env.tick(MINUTE);
  const penalties = await env.api.addPenalty(lid, 1, { pid: env.uid('Dario'), reason: ' Ha perso apposta ' });
  assert.deepEqual(penalties, [{ pid: env.uid('Dario'), reason: 'Ha perso apposta', by: env.uid('Anna'), at: env.clock.t }]);
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: env.uid('Dario'), reason: 'Di nuovo' }), 'failed-precondition', /già una penalità/);
  season = await seasonOf(env, lid);
  assert.equal(pointsOf(season, env.uid('Dario')), 0, 'no drivers points');
  assert.equal(season.constructors.find((c) => c.pid === env.uid('Dario')).points, 0, 'no constructors points');
  assert.equal(pointsOf(season, env.uid('Carla')), 10, 'others keep their points');
  assert.equal(season.constructors.find((c) => c.pid === env.uid('Anna')).points, 3, 'Anna1 scored 3 with Dario');

  const remaining = await env.api.removePenalty(lid, 1, env.uid('Dario'));
  assert.deepEqual(remaining, []);
  await rejectsWith(() => env.api.removePenalty(lid, 1, env.uid('Dario')), 'not-found', /non ha penalità/);
  season = await seasonOf(env, lid);
  assert.equal(pointsOf(season, env.uid('Dario')), 3);
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/gps/1`)).penalties, []);
});

test('reopenGp: only the last completed GP while the next is in development', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  await rejectsWith(() => env.api.reopenGp(lid, 1), 'failed-precondition', /concluso/);
  const final = await playGp1(env, league);
  env.as('Carla');
  await rejectsWith(() => env.api.reopenGp(lid, 1), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.reopenGp(lid, 2), 'failed-precondition', /concluso/);
  await env.api.reopenGp(lid, 1);
  let gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'racing');
  assert.equal(gp1.final, null);
  assert.equal(gp1.completedAt, null);
  let doc = await env.api.getLeague(lid);
  assert.equal(doc.currentGp, 1);
  assert.equal(doc.status, 'active');
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/2`)).status, 'development', 'GP 2 is kept');

  // Fix a result (Bruno now beats Carla) and complete again: GP 2 is not recreated.
  await env.api.setGpSchedule(lid, 2, { date: '2026-02-01T21:00' });
  const m = (await env.db.getCollection(`leagues/${lid}/matches`)).find(
    (x) => [x.p1, x.p2].includes(env.uid('Bruno')) && [x.p1, x.p2].includes(env.uid('Carla'))
  );
  await env.api.adminSetResult(lid, m.id, scoreFor(m, env.uid('Bruno')));
  const again = await env.api.completeGp(lid, 1);
  assert.notEqual(JSON.stringify(again.rows), JSON.stringify(final.rows));
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/2`)).date, '2026-02-01T21:00');
  doc = await env.api.getLeague(lid);
  assert.equal(doc.currentGp, 2);

  // Once GP 2 leaves development, GP 1 cannot be reopened.
  await env.api.startDraft(lid, 2, { order: NAMES.map(env.uid), method: 'manual' });
  await rejectsWith(() => env.api.reopenGp(lid, 1), 'failed-precondition', /ultimo GP concluso/);
  gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'completed');
});

test('setGpSchedule: date and reveal time validation', async () => {
  const env = setup();
  env.as('Anna');
  const lid = await env.api.createLeague({ name: 'Lega' });
  await env.api.setGpSchedule(lid, 1, { date: '2026-03-05T20:30', revealAt: START + HOUR });
  let gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.date, '2026-03-05T20:30');
  assert.equal(gp.revealAt, START + HOUR);
  await env.api.setGpSchedule(lid, 1, { date: '2026-03-06' });
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.date, '2026-03-06');
  assert.equal(gp.revealAt, START + HOUR, 'omitted fields are kept');
  await env.api.setGpSchedule(lid, 1, { date: '', revealAt: null });
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.date, null);
  assert.equal(gp.revealAt, null);
  await env.api.setGpSchedule(lid, 1, { revealAt: new Date(START + 2 * HOUR) });
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).revealAt, START + 2 * HOUR);
  // 'now' publishes at the store's (server) time.
  env.tick(MINUTE);
  await env.api.setGpSchedule(lid, 1, { revealAt: 'now' });
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).revealAt, env.clock.t);
  await env.api.setGpSchedule(lid, 1, { revealAt: null });
  await rejectsWith(() => env.api.setGpSchedule(lid, 1, { date: '5 marzo' }), 'invalid-argument', /AAAA-MM-GG/);
  await rejectsWith(() => env.api.setGpSchedule(lid, 1, { date: '2026-13-45' }), 'invalid-argument');
  await rejectsWith(() => env.api.setGpSchedule(lid, 1, { revealAt: 'domani' }), 'invalid-argument', /pubblicazione/);
  await rejectsWith(() => env.api.setGpSchedule(lid, 2, { date: '2026-03-05' }), 'not-found');
  await rejectsWith(() => env.api.setGpSchedule(lid, 0, { date: '2026-03-05' }), 'invalid-argument');
});

// ------------------------------------------------------------------------------------------------ permissions

test('permission errors: players cannot call organizer methods, nobody signed in cannot write', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  const matches = await draftAndRace(env, league, 1, NAMES, { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' });
  const carla = env.uid('Carla');
  const calls = {
    getInviteCode: () => env.api.getInviteCode(lid),
    regenerateInviteCode: () => env.api.regenerateInviteCode(lid),
    updateLeague: () => env.api.updateLeague(lid, { name: 'Presa' }),
    addManagedParticipant: () => env.api.addManagedParticipant(lid, { displayName: 'Ugo' }),
    updateParticipant: () => env.api.updateParticipant(lid, carla, { displayName: 'Carlotta' }),
    setDeckActive: () => env.api.setDeckActive(lid, league.deck('Anna1'), false),
    setGpSchedule: () => env.api.setGpSchedule(lid, 1, { date: '2026-03-05' }),
    startDraft: () => env.api.startDraft(lid, 1, { order: NAMES.map(env.uid) }),
    undoLastPick: () => env.api.undoLastPick(lid, 1),
    startRace: () => env.api.startRace(lid, 1),
    adminSetResult: () => env.api.adminSetResult(lid, matches[0].id, { g1: 2, g2: 0 }),
    clearResult: () => env.api.clearResult(lid, matches[0].id),
    setTiebreak: () => env.api.setTiebreak(lid, 1, { pids: [carla, env.uid('Anna')], order: [carla, env.uid('Anna')] }),
    addPenalty: () => env.api.addPenalty(lid, 1, { pid: carla, reason: 'x' }),
    removePenalty: () => env.api.removePenalty(lid, 1, carla),
    completeGp: () => env.api.completeGp(lid, 1, { force: true }),
    reopenGp: () => env.api.reopenGp(lid, 1),
    deleteLeague: () => env.api.deleteLeague(lid),
    saveDeckMeta: () => env.api.saveDeckMeta(lid, { ownerId: env.uid('Anna'), slot: 1, name: 'Mio' }),
    saveDecklist: () => env.api.saveDecklist(lid, { deckId: league.deck('Anna1'), text: DECKS[0].text }),
    makePickForOthers: () => env.api.makePick(lid, 1, league.deck('Anna1'), { pid: env.uid('Anna') }),
  };
  env.as('Bruno');
  const before = JSON.stringify(rawDb(env));
  for (const [name, call] of Object.entries(calls)) {
    let error = null;
    try {
      await call();
    } catch (err) {
      error = err;
    }
    assert.ok(error, `${name} must fail for a player`);
    assert.equal(error.code, 'permission-denied', `${name}: ${error.message}`);
  }
  assert.equal(JSON.stringify(rawDb(env)), before, 'nothing was written');

  await env.auth.signOut();
  const writes = {
    createLeague: () => env.api.createLeague({ name: 'Anonima' }),
    joinLeague: () => env.api.joinLeague(lid, league.code),
    reportResult: () => env.api.reportResult(lid, matches[0].id, { g1: 2, g2: 0 }),
    makePick: () => env.api.makePick(lid, 1, league.deck('Anna1')),
    saveDecklist: () => env.api.saveDecklist(lid, { deckId: league.deck('Anna1'), text: DECKS[0].text }),
    getInviteCode: () => env.api.getInviteCode(lid),
    listMyLeagues: () => env.api.listMyLeagues(),
  };
  for (const [name, call] of Object.entries(writes)) {
    let error = null;
    try {
      await call();
    } catch (err) {
      error = err;
    }
    assert.ok(error, `${name} must fail when signed out`);
    assert.equal(error.code, 'unauthenticated', `${name}: ${error.message}`);
  }
  // Reading stays public.
  assert.equal((await env.api.getLeague(lid)).name, 'Lega di prova');
  await rejectsWith(() => env.api.updateLeague('missing', { name: 'Nuova' }), 'unauthenticated');
  env.as('Anna');
  await rejectsWith(() => env.api.updateLeague('missing', { name: 'Nuova' }), 'not-found', /Campionato non trovato/);
  await rejectsWith(() => env.api.updateLeague('../x', { name: 'Nuova' }), 'invalid-argument');
});

// ------------------------------------------------------------------------------------------------ watchLeague

test('watchLeague: one coalesced snapshot per microtask, gps sorted, unsubscribe', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const calls = [];
  const stop = env.api.watchLeague(lid, (data, error) => calls.push({ data, error }));
  assert.equal(calls.length, 0, 'asynchronous');
  await settle();
  assert.equal(calls.length, 1, 'the five listeners are merged into one first snapshot');
  const first = calls[0].data;
  assert.equal(calls[0].error, undefined);
  assert.equal(first.league.id, lid);
  assert.equal(first.league.settings.gpCount, 4);
  assert.equal(first.participants.length, 4);
  assert.equal(first.decks.length, 8);
  assert.deepEqual(first.gps.map((g) => g.number), [1]);
  assert.deepEqual(first.matches, []);

  // One batch touching four watched paths: a single callback with every change.
  await env.db.batch([
    { type: 'update', path: `leagues/${lid}`, data: { name: 'Rinominata' } },
    { type: 'update', path: `leagues/${lid}/participants/${env.uid('Bruno')}`, data: { displayName: 'Bruno B.' } },
    { type: 'set', path: `leagues/${lid}/gps/10`, data: { number: 10, status: 'development' } },
    { type: 'set', path: `leagues/${lid}/gps/2`, data: { number: 2, status: 'development' } },
  ]);
  await settle();
  assert.equal(calls.length, 2);
  const second = calls[1].data;
  assert.equal(second.league.name, 'Rinominata');
  assert.equal(second.participants.find((p) => p.id === env.uid('Bruno')).displayName, 'Bruno B.');
  assert.deepEqual(second.gps.map((g) => g.number), [1, 2, 10], 'sorted by number, not by id');

  // API writes are delivered too.
  await env.api.updateLeague(lid, { registrationOpen: false });
  await settle();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].data.league.registrationOpen, false);

  stop();
  await env.api.updateLeague(lid, { registrationOpen: true });
  await settle();
  assert.equal(calls.length, 3, 'no callback after unsubscribe');
  stop(); // idempotent
});

test('watchLeague: missing league gives null, deletion too; errors are reported once', async () => {
  const env = setup();
  const missing = [];
  const stopMissing = env.api.watchLeague('nothingHere', (data, error) => missing.push({ data, error }));
  await settle();
  assert.equal(missing.length, 1);
  assert.equal(missing[0].data, null);
  assert.equal(missing[0].error, undefined);
  stopMissing();
  assert.throws(() => env.api.watchLeague('a/b', () => {}), /non valido/);
  assert.throws(() => env.api.watchLeague('abc'), /funzione/);

  env.as('Anna');
  const lid = await env.api.createLeague({ name: 'Lega' });
  const seen = [];
  const stop = env.api.watchLeague(lid, (data) => seen.push(data));
  await settle();
  assert.equal(seen.length, 1);
  await env.api.deleteLeague(lid);
  await settle();
  assert.equal(seen[seen.length - 1], null, 'a deleted league becomes null');
  stop();

  // A failing listener: cb(null, error) once, every other listener detached.
  let detached = 0;
  const failing = setup({
    wrapDb: (db) => ({
      ...db,
      watchCollection(path, onNext, onError) {
        if (path.endsWith('/matches')) {
          queueMicrotask(() => {
            onError(Object.assign(new Error('Permesso negato.'), { code: 'permission-denied' }));
            onError(Object.assign(new Error('Ancora.'), { code: 'permission-denied' }));
          });
          return () => {};
        }
        const unsubscribe = db.watchCollection(path, onNext, onError);
        return () => {
          detached += 1;
          unsubscribe();
        };
      },
    }),
  });
  failing.as('Anna');
  const flid = await failing.api.createLeague({ name: 'Lega' });
  const results = [];
  failing.api.watchLeague(flid, (data, error) => results.push({ data, error }));
  await settle();
  assert.equal(results.length, 1);
  assert.equal(results[0].data, null);
  assert.equal(results[0].error.code, 'permission-denied');
  assert.equal(detached, 3, 'participants, decks and gps listeners detached');
  await failing.api.updateLeague(flid, { name: 'Altro nome' });
  await settle();
  assert.equal(results.length, 1, 'nothing after the error');
});

// ------------------------------------------------------------------------------------------------ deleteLeague

/** setup() whose store records the number of writes of every batch in `sizes`. */
function setupCountingBatches() {
  const sizes = [];
  const env = setup({
    wrapDb: (db) => ({
      ...db,
      batch(ops) {
        sizes.push(ops.length);
        return db.batch(ops);
      },
    }),
  });
  return { env, sizes };
}

test('startRace with 7 pilots: matches in batches the security rules accept, then the GP', async () => {
  const { env, sizes } = setupCountingBatches();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  env.as('Anna');
  const extra = [];
  for (const name of ['Elena', 'Fabio', 'Gaia']) extra.push(await env.api.addManagedParticipant(lid, { displayName: name, joinedGp: 1 }));
  const order = [...NAMES.map(env.uid), ...extra];
  await env.api.startDraft(lid, 1, { order, method: 'manual' });
  const deckKeys = ['Anna1', 'Bruno1', 'Carla1', 'Dario1', 'Anna2', 'Bruno2', 'Carla2'];
  for (const [i, pid] of order.entries()) await env.api.makePick(lid, 1, league.deck(deckKeys[i]), { pid });
  // A leftover of an interrupted earlier start (another GP's match is left alone).
  const leftover = { gp: 1, round: 9, table: 'A', p1: order[0], p2: order[1], g1: null, g2: null, status: 'pending', reports: {}, adminResult: null, confirmedAt: null, updatedAt: null, updatedBy: null };
  await env.db.setDoc(`leagues/${lid}/matches/g1-r9-A`, leftover);
  await env.db.setDoc(`leagues/${lid}/matches/g2-r9-A`, { ...leftover, gp: 2 });
  sizes.length = 0;
  const matches = await env.api.startRace(lid, 1);
  assert.equal(matches.length, 21);
  assert.ok(sizes.length >= 6 && sizes.every((s) => s <= 4), `batch sizes: ${sizes.join(', ')}`);
  assert.equal(await env.db.getDoc(`leagues/${lid}/matches/g1-r9-A`), null, 'leftover removed');
  assert.ok(await env.db.getDoc(`leagues/${lid}/matches/g2-r9-A`), 'other GPs untouched');
  await env.db.deleteDoc(`leagues/${lid}/matches/g2-r9-A`);
  const gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'racing');
  assert.deepEqual(gp.pilots, order);
  assert.equal(Object.keys(rawDb(env)).filter((p) => p.startsWith(`leagues/${lid}/matches/`)).length, 21);
});

test('deleteLeague removes every document of the league and the owner reference', async () => {
  const { env, sizes } = setupCountingBatches();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  await playGp1(env, league);
  env.as('Anna');
  // A GP 2 list too, so decklists of several versions exist.
  await env.api.saveDecklist(lid, { deckId: league.deck('Anna1'), text: withChanges(DECKS[0], 2) });
  await env.api.addPenalty(lid, 1, { pid: env.uid('Bruno'), reason: 'Test' });
  const other = await env.api.createLeague({ name: 'Altra lega' });
  const prefix = `leagues/${lid}`;
  const before = Object.keys(rawDb(env)).filter((p) => p === prefix || p.startsWith(`${prefix}/`));
  assert.ok(before.length > 30, `the league has ${before.length} documents`);
  assert.ok(before.includes(`${prefix}/decklists/${league.deck('Anna1')}_2`));
  assert.ok(before.includes(`${prefix}/joinRequests/${env.uid('Bruno')}`));

  env.as('Bruno');
  await rejectsWith(() => env.api.deleteLeague(lid), 'permission-denied');
  env.as('Anna');
  sizes.length = 0;
  await env.api.deleteLeague(lid);
  assert.ok(sizes.length >= 2 && sizes.every((s) => s <= 19), `batch sizes: ${sizes.join(', ')}`);
  const after = Object.keys(rawDb(env));
  assert.deepEqual(after.filter((p) => p === prefix || p.startsWith(`${prefix}/`)), []);
  assert.ok(after.includes(`leagues/${other}`), 'other leagues untouched');
  assert.ok(after.includes(`leagues/${other}/gps/1`));
  assert.deepEqual((await env.db.getDoc(`users/${env.uid('Anna')}`)).leagues, [other]);
  assert.deepEqual((await env.api.listMyLeagues()).map((l) => l.id), [other]);
  env.as('Bruno');
  assert.deepEqual(await env.api.listMyLeagues(), [], 'a stale reference is skipped');
  await rejectsWith(() => env.api.deleteLeague(lid), 'not-found');
});

// ------------------------------------------------------------------------------------------------ full season

test('full season: 4 GPs, 4 constructors, a pilot-only joiner from GP 3, champions', async () => {
  const env = setup({ rngSeed: 2026 });
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  const [anna, bruno, carla, dario] = NAMES.map(env.uid);
  const names = (pids) => pids.map(env.nameOf);

  // ---- GP 1: order by dice (logic helper), ranking Carla, Anna, Dario, Bruno.
  env.tick(2 * HOUR);
  const participants1 = await env.db.getCollection(`leagues/${lid}/participants`);
  const eligible1 = eligiblePilots({ participants: participants1, gpNumber: 1 });
  assert.deepEqual([...eligible1].sort(), [anna, bruno, carla, dario].sort());
  const dice1 = rollDiceOrder(eligible1, seeded(1));
  await env.api.startDraft(lid, 1, { order: dice1.order, dice: dice1.dice, method: 'dice' });
  const picks1 = { Anna: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Dario: 'Anna1' };
  for (const pid of dice1.order) {
    env.as(env.nameOf(pid));
    await env.api.makePick(lid, 1, league.deck(picks1[env.nameOf(pid)]));
  }
  env.as('Anna');
  const matches1 = await env.api.startRace(lid, 1);
  assert.equal(matches1.length, 6);
  await playByRanking(env, league, matches1, ['Carla', 'Anna', 'Dario', 'Bruno']);
  const final1 = await env.api.completeGp(lid, 1);
  assert.deepEqual(final1.rows.map((r) => [env.nameOf(r.pid), r.points]), [['Carla', 10], ['Anna', 6], ['Dario', 3], ['Bruno', 1]]);
  assert.equal(final1.rows[0].deckOwnerId, dario);

  // ---- GP 2 development: deck development within the 5-change limit.
  let doc = await env.api.getLeague(lid);
  assert.equal(doc.currentGp, 2);
  const b1 = league.deck('Bruno1');
  env.as('Bruno');
  const six = await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: b1, text: withChanges(DECKS[2], 6) }),
    'invalid-argument',
    /Troppi cambi rispetto alla lista del GP 1: 6 cambi: il massimo è 5/
  );
  assert.equal(six.changes, 6);
  assert.equal(six.diff.changes, 6);
  const swap = await env.api.saveDecklist(lid, { deckId: b1, text: withSwap(DECKS[2]) });
  assert.equal(swap.changes, 0, 'main/side moves are free');
  assert.ok(swap.diff.toMain.length > 0 && swap.diff.toSide.length > 0);
  const five = await env.api.saveDecklist(lid, { deckId: b1, text: withChanges(DECKS[2], 5) });
  assert.equal(five.gp, 2);
  assert.equal(five.changes, 5);
  assert.equal(five.maxChanges, 5);
  assert.equal(five.diff.changes, 5);
  assert.match(five.changesMessage, /5 cambi su 5/);
  let deckB1 = await env.db.getDoc(`leagues/${lid}/decks/${b1}`);
  assert.deepEqual(Object.keys(deckB1.submissions).sort(), ['1', '2']);
  assert.equal(deckB1.submissions['2'].changes, 5);
  assert.equal(deckB1.submissions['1'].changes, null);
  // The GP 2 version stays hidden from the others until the GP 2 draft starts.
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, b1, 2), { hidden: true });
  assert.deepEqual(await env.api.getEffectiveDecklist(lid, b1, 2), { hidden: true });
  assert.equal((await env.api.getEffectiveDecklist(lid, b1, 1)).version, 1, 'the GP 1 version is public');
  // Carla cannot exceed the limit either; the organizer can.
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: league.deck('Carla1'), text: withChanges(DECKS[4], 8) }),
    'invalid-argument',
    /8 cambi/
  );
  env.as('Anna');
  const forced = await env.api.saveDecklist(lid, { deckId: league.deck('Carla1'), text: withChanges(DECKS[4], 8) });
  assert.equal(forced.changes, 8);

  // ---- GP 2 draft by standings: fewest points first.
  const season1 = await seasonOf(env, lid);
  const participants2 = await env.db.getCollection(`leagues/${lid}/participants`);
  const order2 = standingsDraftOrder({ pids: eligiblePilots({ participants: participants2, gpNumber: 2 }), season: season1, rng: seeded(5) });
  assert.deepEqual(names(order2.order), ['Bruno', 'Dario', 'Anna', 'Carla']);
  assert.equal(order2.dice, null);
  const proposal2 = await env.api.proposeDraftOrder(lid, 2);
  assert.deepEqual(proposal2, { order: order2.order, dice: null, method: 'standings' });
  const started2 = await env.api.startDraft(lid, 2);
  assert.deepEqual(started2, { order: order2.order, dice: null, method: 'standings' });
  env.as('Carla');
  assert.equal((await env.api.getDecklist(lid, b1, 2)).fingerprint, five.fingerprint, 'public after the draft starts');
  env.as('Bruno');
  await rejectsWith(() => env.api.makePick(lid, 2, league.deck('Carla1')), 'failed-precondition', /GP precedente/);
  await env.api.makePick(lid, 2, league.deck('Anna2'));
  env.as('Dario');
  await rejectsWith(() => env.api.makePick(lid, 2, league.deck('Anna2')), 'failed-precondition', /già stato scelto/);
  await rejectsWith(() => env.api.makePick(lid, 2, league.deck('Anna1')), 'failed-precondition', /GP precedente/);
  env.as('Anna'); // the organizer picks for Dario, on turn
  await env.api.makePick(lid, 2, league.deck('Carla2'), { pid: dario });
  await env.api.makePick(lid, 2, league.deck('Dario2'));
  env.as('Carla');
  await env.api.makePick(lid, 2, league.deck('Bruno2'));
  env.as('Anna');
  const matches2 = await env.api.startRace(lid, 2);

  // A pilot-only joiner while GP 2 is racing: plays from GP 3, cannot be a constructor.
  const enzo = env.as('Enzo');
  await env.api.joinLeague(lid, league.code, { displayName: 'Enzo', isConstructor: true });
  const enzoDoc = await env.db.getDoc(`leagues/${lid}/participants/${enzo.uid}`);
  assert.equal(enzoDoc.joinedGp, 3);
  assert.equal(enzoDoc.isConstructor, false);
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 2, { order: [...order2.order, enzo.uid] }), 'failed-precondition');

  await playByRanking(env, league, matches2, ['Anna', 'Bruno', 'Carla', 'Dario']);
  await env.api.completeGp(lid, 2);
  const season2 = await seasonOf(env, lid);
  assert.deepEqual(
    NAMES.map((n) => pointsOf(season2, env.uid(n))),
    [16, 7, 13, 4],
    'Anna 6+10, Bruno 1+6, Carla 10+3, Dario 3+1'
  );
  assert.equal(pointsOf(season2, enzo.uid), 0);

  // ---- GP 3: five pilots, Enzo (0 points, no placement) picks first.
  const proposal3 = await env.api.proposeDraftOrder(lid, 3);
  assert.deepEqual(names(proposal3.order), ['Enzo', 'Dario', 'Bruno', 'Carla', 'Anna']);
  await env.api.startDraft(lid, 3, { order: proposal3.order, dice: proposal3.dice, method: proposal3.method });
  const matches3 = await (async () => {
    const picks = { Enzo: 'Anna1', Dario: 'Bruno1', Bruno: 'Carla1', Carla: 'Dario1', Anna: 'Anna2' };
    for (const name of names(proposal3.order)) {
      env.as(name);
      await env.api.makePick(lid, 3, league.deck(picks[name]));
    }
    env.as('Anna');
    return env.api.startRace(lid, 3);
  })();
  assert.equal(matches3.length, 10, '5 pilots: 5 rounds of 2 matches');
  const gp3 = await env.db.getDoc(`leagues/${lid}/gps/3`);
  assert.deepEqual(gp3.pilots, proposal3.order);
  for (const r of roundRobin(5)) {
    const inRound = matches3.filter((m) => m.round === r.round);
    assert.equal(inRound.length, 2);
    const resting = gp3.pilots[r.bye - 1];
    assert.ok(inRound.every((m) => m.p1 !== resting && m.p2 !== resting), `pilot ${r.bye} rests in round ${r.round}`);
  }
  await playByRanking(env, league, matches3, ['Enzo', 'Carla', 'Anna', 'Dario', 'Bruno']);
  const final3 = await env.api.completeGp(lid, 3);
  assert.deepEqual(final3.pointsTable, [10, 6, 3, 1, 0]);
  assert.deepEqual(final3.rows.map((r) => [env.nameOf(r.pid), r.points]), [
    ['Enzo', 10], ['Carla', 6], ['Anna', 3], ['Dario', 1], ['Bruno', 0],
  ]);

  // ---- GP 4: Anna and Carla tied on points: the worse GP 3 placement (Anna, 3rd) picks first.
  const proposal4 = await env.api.proposeDraftOrder(lid, 4);
  assert.deepEqual(names(proposal4.order), ['Dario', 'Bruno', 'Enzo', 'Anna', 'Carla']);
  const matches4 = await (async () => {
    await env.api.startDraft(lid, 4);
    const picks = { Dario: 'Carla1', Bruno: 'Dario2', Enzo: 'Bruno2', Anna: 'Carla2', Carla: 'Anna1' };
    for (const name of names(proposal4.order)) {
      env.as(name);
      await env.api.makePick(lid, 4, league.deck(picks[name]));
    }
    env.as('Anna');
    return env.api.startRace(lid, 4);
  })();
  await playByRanking(env, league, matches4, ['Carla', 'Anna', 'Enzo', 'Bruno', 'Dario']);
  await env.api.completeGp(lid, 4);
  doc = await env.api.getLeague(lid);
  assert.equal(doc.status, 'finished');
  assert.equal(doc.currentGp, 4);
  assert.equal(await env.db.getDoc(`leagues/${lid}/gps/5`), null, 'no GP after the last one');
  env.as('Fabio');
  await rejectsWith(() => env.api.joinLeague(lid, league.code), 'failed-precondition', /concluso/);
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 4), 'failed-precondition', /concluso/);

  // ---- Champions: drivers Carla (10+3+6+10 = 29), constructors Anna (3+6+10+3+10 = 32).
  let season = await seasonOf(env, lid);
  assert.equal(season.finished, true);
  assert.deepEqual(season.completedGps, [1, 2, 3, 4]);
  assert.deepEqual(season.champions, { drivers: [carla], constructors: [anna] });
  const driverPoints = Object.fromEntries(season.drivers.map((d) => [env.nameOf(d.pid), d.points]));
  assert.deepEqual(driverPoints, { Carla: 29, Anna: 25, Enzo: 13, Bruno: 8, Dario: 5 });
  const constructorPoints = Object.fromEntries(season.constructors.map((c) => [env.nameOf(c.pid), c.points]));
  assert.deepEqual(constructorPoints, { Anna: 32, Dario: 27, Bruno: 13, Carla: 8 });

  // Fair-play penalty after the season: Carla loses GP 4 (10 points) and the drivers' title.
  await env.api.addPenalty(lid, 4, { pid: carla, reason: 'Accordo sul risultato' });
  season = await seasonOf(env, lid);
  assert.deepEqual(season.champions.drivers, [anna]);
  assert.equal(pointsOf(season, carla), 19);
  await env.api.removePenalty(lid, 4, carla);

  // Reopen the last GP of a finished season, then complete it again.
  await env.api.reopenGp(lid, 4);
  doc = await env.api.getLeague(lid);
  assert.equal(doc.status, 'active');
  assert.equal(doc.currentGp, 4);
  await env.api.completeGp(lid, 4);
  assert.equal((await env.api.getLeague(lid)).status, 'finished');
  season = await seasonOf(env, lid);
  assert.deepEqual(season.champions, { drivers: [carla], constructors: [anna] });
  deckB1 = await env.db.getDoc(`leagues/${lid}/decks/${b1}`);
  assert.deepEqual(Object.keys(deckB1.submissions).sort(), ['1', '2']);
});

// ------------------------------------------------------------------------------------------------ demo seed

test('buildDemoDecklists: eight deterministic, legal two-colour decks', () => {
  const again = buildDemoDecklists(POOL);
  assert.deepEqual(again, DECKS, 'same pool, same decks');
  assert.equal(DECKS.length, 8);
  assert.deepEqual(DECKS.map((d) => d.name), [...DEMO_DECK_NAMES]);
  assert.equal(new Set(DECKS.map((d) => d.name)).size, 8);
  for (const deck of DECKS) {
    const validation = validateDeck(deck, POOL, DEFAULT_SETTINGS);
    assert.ok(validation.ok, `${deck.name}: ${validation.errors.map((e) => e.message).join(' ')}`);
    assert.equal(validation.mainCount, 60);
    assert.ok(validation.sideCount >= 0 && validation.sideCount <= 15);
    const lands = deck.main.filter((e) => BASICS.has(e.name));
    assert.equal(lands.reduce((s, e) => s + e.qty, 0), 17, `${deck.name}: 17 basic lands`);
    assert.equal(lands.length, 2);
    for (const entry of [...deck.main, ...deck.side]) {
      const card = POOL.lookup(entry.name);
      assert.ok(card, entry.name);
      if (card.basic) continue;
      assert.ok(entry.qty >= 1 && entry.qty <= 4, `${entry.name}: ${entry.qty} copies`);
      assert.ok(!card.type.includes('Land'), `${entry.name} is not a land`);
      assert.ok(card.colors !== '' && [...card.colors].every((c) => deck.colors.includes(c)), `${entry.name} fits ${deck.colors}`);
    }
    assert.ok(deck.text.startsWith(`${deck.main[0].qty} ${deck.main[0].name}\n`));
  }
  assert.deepEqual(DECKS.map((d) => d.side.reduce((s, e) => s + e.qty, 0)), [15, 8, 12, 0, 15, 10, 6, 14]);
  assert.throws(() => buildDemoDecklists(null), /Pool/);
  assert.throws(() => buildDemoDecklists(createPool({ sets: ['dsk'], cards: bundled.cards.filter((c) => !c.basic) })), /terre base/);
});

test('seedDemoLeague start: four joined players, eight revealed legal lists, GP 1 in development', async () => {
  const env = setup();
  assert.equal(env.auth.current(), null);
  const lid = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL });
  const users = env.auth.demoUsers();
  assert.deepEqual(users.map((u) => u.displayName), [...DEMO_PLAYERS]);
  assert.equal(env.auth.current().displayName, 'Anna', 'Anna is signed in when nobody was');
  const byName = Object.fromEntries(users.map((u) => [u.displayName, u.uid]));
  const league = await env.api.getLeague(lid);
  assert.equal(league.ownerUid, byName.Anna);
  assert.equal(league.currentGp, 1);
  assert.equal(league.status, 'active');
  const participants = await env.db.getCollection(`leagues/${lid}/participants`);
  assert.deepEqual(participants.map((p) => p.displayName).sort(), [...DEMO_PLAYERS]);
  assert.ok(participants.every((p) => p.isConstructor && p.active && p.joinedGp === 1 && !p.managed));
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'development');
  assert.ok(gp1.revealAt < env.clock.t, 'lists revealed');
  assert.match(gp1.date, /^\d{4}-\d{2}-\d{2}T21:00$/);
  const decks = await env.db.getCollection(`leagues/${lid}/decks`);
  assert.equal(decks.length, 8);
  // Bruno (a player, not the deck owner) can read every list, and each one is legal.
  env.auth.demoSwitch(byName.Bruno);
  for (const deck of decks) {
    assert.ok(deck.submissions['1'], `${deck.name} has a GP 1 list`);
    const list = await env.api.getDecklist(lid, deck.id, 1);
    assert.ok(!list.hidden, `${deck.name} is revealed`);
    assert.ok(validateDeck(list, POOL, league.settings).ok, `${deck.name} is legal`);
    assert.equal(list.fingerprint, deck.submissions['1'].fingerprint);
  }
  assert.deepEqual(decks.map((d) => d.name).sort(), [...DEMO_DECK_NAMES].sort());
  // Seeding again reuses the demo users.
  env.auth.demoSwitch(byName.Carla);
  const lid2 = await seedDemoLeague(env.api, env.auth, { pool: POOL }); // positional form
  assert.notEqual(lid2, lid);
  assert.equal(env.auth.demoUsers().length, 4);
  assert.equal(env.auth.current().displayName, 'Carla');
  assert.equal((await env.api.getLeague(lid2)).ownerUid, byName.Carla, 'the signed-in player organizes');
  await rejectsWith(() => seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL, stage: 'finale' }), 'invalid-argument');
  await rejectsWith(
    () => seedDemoLeague({ api: env.api, auth: { current: () => null }, pool: POOL }),
    'failed-precondition',
    /demo/
  );
});

test('seedDemoLeague midseason: GP 1 drafted, raced, confirmed and completed; GP 2 open', async () => {
  const env = setup();
  const zoe = env.as('Zoe');
  const lid = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL, stage: 'midseason' });
  assert.equal(env.auth.current().uid, zoe.uid, 'the original user is signed in again');
  const league = await env.api.getLeague(lid);
  assert.equal(league.ownerUid, zoe.uid, 'the signed-in user organizes');
  assert.equal(league.currentGp, 2);
  assert.equal(await env.db.getDoc(`leagues/${lid}/participants/${zoe.uid}`), null, 'Zoe does not play');
  assert.deepEqual((await env.api.listMyLeagues()).map((l) => [l.id, l.isOwner]), [[lid, true]]);
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'completed');
  assert.equal(gp1.orderMethod, 'dice');
  assert.equal(gp1.final.rows.length, 4);
  assert.deepEqual(gp1.final.rows.map((r) => r.points), [10, 6, 3, 1]);
  const byName = Object.fromEntries(env.auth.demoUsers().map((u) => [u.displayName, u.uid]));
  assert.deepEqual(
    gp1.final.rows.map((r) => r.pid),
    ['Carla', 'Anna', 'Dario', 'Bruno'].map((n) => byName[n]),
    'deterministic results'
  );
  assert.ok(gp1.picks.every((p) => !p.deckId.startsWith(`${p.pid}_`)), 'demo pilots prefer other constructors decks');
  const matches = await env.db.getCollection(`leagues/${lid}/matches`);
  assert.equal(matches.length, 6);
  for (const m of matches) {
    assert.equal(m.status, 'confirmed');
    assert.deepEqual(Object.keys(m.reports).sort(), [m.p1, m.p2].sort(), 'both players reported');
    assert.equal(m.adminResult, null);
  }
  const gp2 = await env.db.getDoc(`leagues/${lid}/gps/2`);
  assert.equal(gp2.status, 'development');
  assert.match(gp2.date, /T21:00$/);
  const season = await seasonOf(env, lid);
  assert.deepEqual(season.completedGps, [1]);
  assert.equal(pointsOf(season, byName.Carla), 10);
  // Same seed, same dice: a second midseason league has the same draft order by name.
  const lid2 = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL, stage: 'midseason' });
  const order1 = gp1.draftOrder.map((pid) => env.auth.demoUsers().find((u) => u.uid === pid).displayName);
  const order2 = (await env.db.getDoc(`leagues/${lid2}/gps/1`)).draftOrder.map(
    (pid) => env.auth.demoUsers().find((u) => u.uid === pid).displayName
  );
  assert.deepEqual(order2, order1);
});

test('seedDemoLeague restores the signed-in user when seeding fails', async () => {
  const env = setup();
  const zoe = env.as('Zoe');
  const failingApi = {
    ...env.api,
    createLeague: async () => {
      throw Object.assign(new Error('Archivio pieno.'), { code: 'resource-exhausted' });
    },
  };
  await rejectsWith(() => seedDemoLeague({ api: failingApi, auth: env.auth, pool: POOL }), 'resource-exhausted');
  assert.equal(env.auth.current().uid, zoe.uid);
  assert.deepEqual(env.auth.demoUsers().map((u) => u.displayName), ['Zoe', ...DEMO_PLAYERS]);
  assert.deepEqual(Object.keys(rawDb(env)), [], 'nothing was written');
});

test('getEffectiveDecklist rejects a malformed deck argument', async () => {
  const env = setup();
  await rejectsWith(() => env.api.getEffectiveDecklist('lid', { name: 'senza id' }, 1), 'invalid-argument');
  await rejectsWith(() => env.api.getEffectiveDecklist('lid', null, 1), 'invalid-argument');
  await rejectsWith(() => env.api.getEffectiveDecklist('lid', 'a/b', 1), 'invalid-argument');
  assert.equal(await env.api.getEffectiveDecklist('lid', { id: 'x_1', submissions: {} }, 1), null);
});
