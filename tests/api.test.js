// Integration tests of the domain API (js/store/api.js) and the demo seed (js/store/demo-seed.js) on the demo
// DocStore + DemoAuth with in-memory storages, an injected clock and rng, and the bundled card pool.
// The Swiss pairings depend on the injected rng and on the pilots' ids (random here), so the tests read the
// pairings the API returns and compute what they expect from them.
import { test, assert } from './harness.js';
import bundled from '../data/cardpool.js';
import { createPool } from '../js/logic/cards.js';
import { serializeDecklist } from '../js/logic/decklist.js';
import { validateDeck } from '../js/logic/validate.js';
import { allowedDecks, rollDiceOrder } from '../js/logic/draft.js';
import { computeGpResults, computeSeasonStandings } from '../js/logic/scoring.js';
import { DEFAULT_SETTINGS } from '../js/logic/settings.js';
import { newGpDoc } from '../js/logic/phases.js';
import { fingerprintDecklist } from '../js/logic/hash.js';
import {
  INVITE_ALPHABET,
  createApi,
  generateInviteCode,
  generateSalt,
  normalizeMoxfieldUrl,
} from '../js/store/api.js';
import { createDemoAuth, createLocalDocStore, createMemoryStorage } from '../js/store/docstore-local.js';
import {
  DEMO_ABSENT,
  DEMO_CONSTRUCTORS,
  DEMO_DECK_NAMES,
  DEMO_PLAYERS,
  DEMO_STRENGTH,
  buildDemoDecklists,
  seedDemoLeague,
} from '../js/store/demo-seed.js';

const POOL = createPool(bundled);
const DECKS = buildDemoDecklists(POOL);
const START = Date.UTC(2026, 0, 10, 18, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** The constructors of the test leagues (two decks each, DECKS order). */
const NAMES = ['Anna', 'Bruno', 'Carla', 'Dario'];
const BASICS = new Set(['Plains', 'Island', 'Swamp', 'Mountain', 'Forest']);
/** Settings as createLeague stores them by default: the match points, no GP points tables. */
const STORED_SETTINGS = {
  gpCount: 4,
  decksPerConstructor: 2,
  roundsPerGp: 3,
  minMain: 60,
  maxSide: 15,
  maxCopies: 4,
  maxChanges: 5,
  sets: ['dsk', 'dft', 'eoe'],
  matchPoints: [3, 2, 1, 0],
};
const FORFEITED = 'Questa partita è stata decisa a tavolino: solo un organizzatore può cambiarne il risultato.';
/** Result fields of a match just created by startRace. */
const NO_RESULT = {
  g1: null,
  g2: null,
  status: 'pending',
  reports: {},
  adminResult: null,
  forfeit: null,
  confirmedAt: null,
  updatedAt: null,
  updatedBy: null,
};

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

/** A RegExp matching exactly `text`. */
function exactly(text) {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

/**
 * A league organized by Anna where Bruno, Carla and Dario joined as constructors and `pilots` (names) as pilots
 * only; each constructor saves two decks (demo lists, in DECKS order) and their GP 1 lists. GP 1 lists are
 * revealed one hour later (clock not moved). `noDeck` keys (e.g. 'Dario2') are not created, `noList` keys get no
 * GP 1 list.
 */
async function buildLeague(env, { lists = true, reveal = true, noDeck = [], noList = [], pilots = [] } = {}) {
  const { api } = env;
  env.as('Anna');
  const lid = await api.createLeague({ name: 'Lega di prova', displayName: 'Anna' });
  const code = await api.getInviteCode(lid);
  for (const name of ['Bruno', 'Carla', 'Dario']) {
    env.as(name);
    await api.joinLeague(lid, code, { displayName: name });
  }
  for (const name of pilots) {
    env.as(name);
    await api.joinLeague(lid, code, { displayName: name, isConstructor: false });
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
  const keyOf = (deckId) => Object.keys(deckIds).find((k) => deckIds[k] === deckId);
  return {
    lid,
    code,
    deckIds,
    deck: (key) => deckIds[key],
    names: [...NAMES, ...pilots],
    /** The demo deck (DECKS entry) of a deck id. */
    demoDeck: (deckId) => {
      const key = keyOf(deckId);
      return DECKS[NAMES.indexOf(key.slice(0, -1)) * 2 + Number(key.slice(-1)) - 1];
    },
  };
}

/** Deck keys in rotation order: the first deck of every constructor, then the second ones. */
const DECK_KEYS = [1, 2].flatMap((slot) => NAMES.map((name) => `${name}${slot}`));

/** Picks of GP n for `names`: pilot i drives deck key i + n - 1, so nobody drives a deck twice in 4 GPs. */
const rotation = (names, n) =>
  Object.fromEntries(names.map((name, i) => [name, DECK_KEYS[(i + n - 1) % DECK_KEYS.length]]));

/** The draft of GP n in the order of `picks` (name → deck key): Anna opens it (manual order), every pilot picks. */
async function draftGp(env, league, n, picks = rotation(league.names, n)) {
  env.as('Anna');
  const order = Object.keys(picks);
  await env.api.startDraft(league.lid, n, { order: order.map(env.uid), method: 'manual' });
  for (const name of order) {
    env.as(name);
    await env.api.makePick(league.lid, n, league.deck(picks[name]));
  }
  env.as('Anna');
}

/** buildLeague, then GP 1 drafted (rotation) and its race started: `matches` and `bye` of round 1. */
async function raceGp1(env, options) {
  const league = await buildLeague(env, options);
  await draftGp(env, league, 1);
  const first = await env.api.startRace(league.lid, 1);
  return { ...league, matches: first.matches, bye: first.bye };
}

/** Owner of a deck id `${ownerId}_${slot}`. */
const ownerOf = (deckId) => deckId.slice(0, deckId.lastIndexOf('_'));

/** Score where `winner` wins (2-0, or 2-1 when close) in p1/p2 orientation. */
function scoreFor(match, winner, close = false) {
  return winner === match.p1 ? { g1: 2, g2: close ? 1 : 0 } : { g1: close ? 1 : 0, g2: 2 };
}

/** The stored matches of GP n, by round and table. */
async function matchesOf(env, lid, n) {
  const all = await env.db.getCollection(`leagues/${lid}/matches`);
  return all
    .filter((m) => m.gp === n)
    .sort((a, b) => a.round - b.round || (a.table < b.table ? -1 : a.table > b.table ? 1 : 0));
}

/**
 * Every match of `matches` without a final result yet (no forfeit, not confirmed): the pilot earlier in `ranking`
 * (names) wins, 2-0 and 2-1 alternately; both players report it.
 */
async function playByRanking(env, league, matches, ranking) {
  const position = new Map(ranking.map((name, i) => [env.uid(name), i]));
  for (const [i, match] of matches.entries()) {
    const stored = await env.db.getDoc(`leagues/${league.lid}/matches/${match.id}`);
    if (stored.forfeit || stored.status === 'confirmed') continue;
    const winner = position.get(match.p1) < position.get(match.p2) ? match.p1 : match.p2;
    const score = scoreFor(match, winner, i % 2 === 1);
    for (const pid of [match.p1, match.p2]) {
      env.as(env.nameOf(pid));
      await env.api.reportResult(league.lid, match.id, score);
    }
  }
  env.as('Anna');
}

/** GP n drafted (`picks`, default rotation), raced round by round with results by `ranking` (names), completed. */
async function playGp(env, league, n, ranking, picks) {
  await draftGp(env, league, n, picks);
  let round = await env.api.startRace(league.lid, n);
  const total = (await env.api.getLeague(league.lid)).settings.roundsPerGp;
  for (;;) {
    await playByRanking(env, league, round.matches, ranking);
    if (round.round >= total) break;
    round = await env.api.pairNextRound(league.lid, n);
  }
  return env.api.completeGp(league.lid, n);
}

/** Match points of `pid` in a match with its final result, computed here from g1/g2 and the forfeit. */
function refPoints(match, pid) {
  const absent = Array.isArray(match.forfeit) ? match.forfeit : [];
  if (absent.length > 0) return absent.includes(pid) ? 0 : 3;
  const mine = pid === match.p1 ? match.g1 : match.g2;
  const theirs = pid === match.p1 ? match.g2 : match.g1;
  if (mine === 2) return theirs === 0 ? 3 : 2;
  return mine === 1 ? 1 : 0;
}

/**
 * Drivers' and constructors' points of the given matches (results final) and of the byes of `gps` (a 2-0 win for
 * the pilot and the deck), computed here.
 */
function refTotals(matches, gps = []) {
  const drivers = {};
  const constructors = {};
  const add = (map, key, points) => {
    map[key] = (map[key] || 0) + points;
  };
  for (const m of matches) {
    add(drivers, m.p1, refPoints(m, m.p1));
    add(drivers, m.p2, refPoints(m, m.p2));
    add(constructors, ownerOf(m.d1), refPoints(m, m.p1));
    add(constructors, ownerOf(m.d2), refPoints(m, m.p2));
  }
  for (const gp of gps) {
    for (const pid of Object.values(gp.byes || {})) {
      add(drivers, pid, 3);
      add(constructors, ownerOf(gp.deckByPilot[pid]), 3);
    }
  }
  return { drivers, constructors };
}

/** Season standings from the current database. */
async function seasonOf(env, lid) {
  const [league, participants, decks, gps] = await Promise.all([
    env.api.getLeague(lid),
    env.db.getCollection(`leagues/${lid}/participants`),
    env.db.getCollection(`leagues/${lid}/decks`),
    env.db.getCollection(`leagues/${lid}/gps`),
  ]);
  return computeSeasonStandings({ settings: league.settings, participants, decks, gps });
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

test('the API has the draft and race methods and no calendar or tiebreak methods', () => {
  const env = setup();
  const methods = ['proposeDraftOrder', 'startDraft', 'makePick', 'undoLastPick', 'startRace', 'pairNextRound'];
  for (const name of [...methods, 'setForfeit', 'markAbsent', 'markPresent']) {
    assert.equal(typeof env.api[name], 'function', name);
  }
  for (const name of ['getCalendar', 'previewCalendar', 'generateCalendar', 'deleteCalendar', 'setTiebreak']) {
    assert.equal(env.api[name], undefined, name);
  }
});

// ------------------------------------------------------------------------------------------------ leagues

test('createLeague writes the league (settings with match points), invite, GP 1, organizer and user documents', async () => {
  const env = setup();
  await rejectsWith(() => env.api.createLeague({ name: 'Senza utente' }), 'unauthenticated', /accedere/);
  const anna = env.as('Anna');
  await rejectsWith(() => env.api.createLeague({ name: 'ab' }), 'invalid-argument', /da 3 a 60/);
  await rejectsWith(() => env.api.createLeague({ name: 'x'.repeat(61) }), 'invalid-argument', /da 3 a 60/);
  const lid = await env.api.createLeague({
    name: '  Lega   del   giovedì ',
    settings: { gpCount: '5', maxChanges: 3, bogus: true, pointsByPilots: { '4': [9, 5, 2, 1] } },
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
    settings: { ...STORED_SETTINGS, gpCount: 5, maxChanges: 3 },
  });
  assert.ok(!('pointsByPilots' in league.settings), 'no GP points tables in new leagues');
  const invite = await env.db.getDoc(`leagues/${lid}/private/invite`);
  assert.match(invite.code, /^[A-HJ-NP-Z2-9]{10}$/);
  assert.deepEqual(await env.db.getDoc(`leagues/${lid}/gps/1`), { id: '1', ...newGpDoc(1) });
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
  // Custom match points (normalized: 4 non-increasing integers, else the default).
  const lid3 = await env.api.createLeague({ name: 'Punti diversi', settings: { matchPoints: '4-2-1-0' } });
  assert.deepEqual((await env.db.getDoc(`leagues/${lid3}`)).settings.matchPoints, [4, 2, 1, 0]);
  const lid4 = await env.api.createLeague({ name: 'Punti sbagliati', settings: { matchPoints: [1, 2, 3, 4] } });
  assert.deepEqual((await env.db.getDoc(`leagues/${lid4}`)).settings, STORED_SETTINGS);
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

test('getLeague returns null for a missing league and normalized settings otherwise (old leagues too)', async () => {
  const env = setup();
  env.as('Anna');
  assert.equal(await env.api.getLeague('nope'), null);
  await rejectsWith(() => env.api.getLeague('a/b'), 'invalid-argument');
  const lid = await env.api.createLeague({ name: 'Lega' });
  await env.db.updateDoc(`leagues/${lid}`, { settings: { gpCount: 3, pointsByPilots: { '4': [10, 6, 3, 1] } } });
  const league = await env.api.getLeague(lid);
  assert.equal(league.settings.gpCount, 3);
  assert.equal(league.settings.maxChanges, 5);
  assert.deepEqual(league.settings.matchPoints, [3, 2, 1, 0], 'settings without match points get the default');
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

test('updateLeague: fields, partial settings in the new shape, settings lock after the GP 1 reveal, adminUids owner only', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  await rejectsWith(() => env.api.updateLeague(lid, { ownerUid: 'x' }), 'invalid-argument', /ownerUid/);
  await rejectsWith(() => env.api.updateLeague(lid, { registrationOpen: 'no' }), 'invalid-argument');
  await rejectsWith(() => env.api.updateLeague(lid, null), 'invalid-argument');
  await rejectsWith(() => env.api.updateLeague(lid, { settings: 'tutto' }), 'invalid-argument', /Impostazioni/);
  await env.api.updateLeague(lid, {
    name: '  Nuovo nome ',
    settings: { gpCount: 3, matchPoints: [5, 3, 1, 0] },
    registrationOpen: false,
  });
  let doc = await env.db.getDoc(`leagues/${lid}`);
  assert.equal(doc.name, 'Nuovo nome');
  assert.deepEqual(doc.settings, { ...STORED_SETTINGS, gpCount: 3, matchPoints: [5, 3, 1, 0] });
  assert.equal(doc.registrationOpen, false);
  // A partial settings patch keeps the other values; an obsolete points table is dropped.
  await env.api.updateLeague(lid, { settings: { maxChanges: '2', pointsByPilots: { '4': [9, 5, 2, 1] } } });
  doc = await env.db.getDoc(`leagues/${lid}`);
  assert.deepEqual(doc.settings, { ...STORED_SETTINGS, gpCount: 3, maxChanges: 2, matchPoints: [5, 3, 1, 0] });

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
    /non può più diventare costruttore/
  );
  await env.api.updateParticipant(lid, env.uid('Dario'), { active: true, isConstructor: false, joinedGp: 2 });
  dario = await env.db.getDoc(`leagues/${lid}/participants/${env.uid('Dario')}`);
  assert.equal(dario.active, true);
  assert.equal(dario.joinedGp, 2);
  // After the reveal a constructor can still become pilot-only (for example one who never created their decks),
  // but not go back.
  await env.api.updateParticipant(lid, marco, { isConstructor: false });
  assert.equal((await env.db.getDoc(`leagues/${lid}/participants/${marco}`)).isConstructor, false);
  await rejectsWith(() => env.api.updateParticipant(lid, marco, { isConstructor: true }), 'failed-precondition', /costruttore/);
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

test('setDeckActive: the deck of a «Solo pilota» cannot go back in the race until they build again', async () => {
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

test('saveDecklist: submission window (reveal for players, draft start for everyone)', async () => {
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
  await env.api.startDraft(lid, 1);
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

test('late decks: after the GP 1 reveal only an organizer creates a deck', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true, noDeck: ['Dario2'] });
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
});

test('late lists: from GP 2 on, a deck without a list of an earlier GP gets one only from an organizer', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: false, reveal: false });
  const { lid } = league;
  const anna = env.uid('Anna');
  // GP 1 lists only for the first deck of every constructor: the decks drafted in GP 1.
  const gp1Decks = NAMES.map((name) => league.deck(`${name}1`));
  for (const deckId of gp1Decks) {
    env.as(env.nameOf(ownerOf(deckId)));
    await env.api.saveDecklist(lid, { deckId, text: league.demoDeck(deckId).text });
  }
  await playGp(env, league, 1, NAMES);
  assert.equal((await env.api.getLeague(lid)).currentGp, 2);

  const lockMessage =
    /^Questo mazzo non ha liste dei GP precedenti: dopo la pubblicazione delle liste del GP 1 solo un organizzatore può consegnare un mazzo nuovo\.$/;
  const allDecks = Object.values(league.deckIds);
  const late = allDecks.find((id) => !gp1Decks.includes(id) && ownerOf(id) !== anna);
  const raced = allDecks.find((id) => gp1Decks.includes(id) && ownerOf(id) !== anna);
  env.as(env.nameOf(ownerOf(late)));
  await rejectsWith(() => env.api.saveDecklist(lid, { deckId: late, text: league.demoDeck(late).text }), 'failed-precondition', lockMessage);
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/decks/${late}`)).submissions, {}, 'nothing written');

  // A deck with its GP 1 list develops as usual, with a link of its own for the new version.
  env.as(env.nameOf(ownerOf(raced)));
  const update = await env.api.saveDecklist(lid, {
    deckId: raced,
    text: withChanges(league.demoDeck(raced), 2),
    moxfieldUrl: 'https://moxfield.com/decks/gp2',
  });
  assert.equal(update.gp, 2);
  assert.equal(update.changes, 2);
  assert.equal((await env.api.getDecklist(lid, raced, 1)).moxfieldUrl, '');
  assert.equal((await env.api.getDecklist(lid, raced, 2)).moxfieldUrl, 'https://moxfield.com/decks/gp2');
  env.as(NAMES.find((name) => name !== 'Anna' && env.uid(name) !== ownerOf(raced)));
  assert.deepEqual(await env.api.getDecklist(lid, raced, 2), { hidden: true });

  // Organizers may force a late deck in: its first version, changes not counted.
  env.as('Anna');
  const forced = await env.api.saveDecklist(lid, { deckId: late, text: league.demoDeck(late).text });
  assert.equal(forced.gp, 2);
  assert.equal(forced.changes, null);
  // The owner still cannot change it in GP 2: there is no earlier list to count the changes against.
  env.as(env.nameOf(ownerOf(late)));
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: late, text: withChanges(league.demoDeck(late), 1) }),
    'failed-precondition',
    lockMessage
  );
  assert.deepEqual(Object.keys((await env.db.getDoc(`leagues/${lid}/decks/${late}`)).submissions), ['2']);
});

test('getDecklist: only well-formed entries reach the pages; a list tampered with others fails its fingerprint check', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  const bruno1 = league.deck('Bruno1');
  const bruno2 = league.deck('Bruno2');
  const real = league.demoDeck(bruno1);
  // Bruno rewrites his GP 1 lists from the browser console, around the app: the rules check only that main and
  // side are lists. None of these values is a card entry ({ name: non-blank string, qty: positive integer }).
  // These have no positive quantity, so they do not count in canonicalText: the receipt of the app still holds.
  const inert = [null, 'Plains', 7, true, {}, { name: 'Island' }, { name: 'Island', qty: 0 }, { name: 'Island', qty: -2 },
    { name: 'Island', qty: 'x' }];
  // These count in canonicalText, so Bruno also replaces the receipt with the fingerprint of the stored entries.
  const counted = [{ qty: 3 }, { name: 7, qty: 1 }, { name: '  ', qty: 1 }, { name: 'Island', qty: '2' },
    { name: 'Island', qty: 2.5 }, { name: 'Island', qty: 2 ** 53 }];
  async function tamper(deckId, extraMain, extraSide, newReceipt) {
    const path = `leagues/${lid}/decklists/${deckId}_1`;
    const { id, ...saved } = await env.db.getDoc(path);
    const list = { ...saved, main: [...extraMain, ...saved.main], side: [...saved.side, ...extraSide] };
    if (newReceipt) {
      list.fingerprint = await fingerprintDecklist(list, list.salt);
      await env.db.updateDoc(`leagues/${lid}/decks/${deckId}`, { 'submissions.1.fingerprint': list.fingerprint });
    }
    await env.db.setDoc(path, list);
    return list;
  }
  const tampered = await tamper(bruno1, [...inert, ...counted], [{ name: 'Swamp', qty: 1.5 }, null], true);
  await tamper(bruno2, inert, [null], false);
  // What the deck page checks (decks.js, VisibleVersion): the fingerprint recomputed from the list it shows, with
  // the list's salt, against the public receipt.
  const verifies = async (deckId, list) =>
    (await fingerprintDecklist({ main: list.main, side: list.side }, list.salt)) ===
    (await env.db.getDoc(`leagues/${lid}/decks/${deckId}`)).submissions['1'].fingerprint;
  assert.ok(await verifies(bruno1, tampered), 'the stored entries match the new receipt');

  // The owner (before the reveal) and everybody else (after it) get the real entries only, the rest as stored.
  env.as('Bruno');
  for (const deckId of [bruno1, bruno2]) {
    const own = await env.api.getDecklist(lid, deckId, 1);
    assert.deepEqual([own.main, own.side], [league.demoDeck(deckId).main, league.demoDeck(deckId).side]);
  }
  env.tick(2 * HOUR);
  env.as('Carla');
  const shown = await env.api.getDecklist(lid, bruno1, 1);
  assert.deepEqual([shown.main, shown.side], [real.main, real.side]);
  assert.deepEqual({ ...shown, main: null, side: null }, { ...tampered, id: `${bruno1}_1`, main: null, side: null });
  assert.equal(await verifies(bruno1, shown), false, 'the deck page shows «non coincide»');
  assert.deepEqual((await env.api.getEffectiveDecklist(lid, bruno1, 2)).list.main, real.main);
  // Values that never counted leave the list as the app fingerprinted it.
  assert.ok(await verifies(bruno2, await env.api.getDecklist(lid, bruno2, 1)));

  // GP 2: Bruno's changes are counted against the real entries of his GP 1 version.
  await playGp(env, league, 1, NAMES);
  env.as('Bruno');
  const same = await env.api.saveDecklist(lid, { deckId: bruno1, text: real.text });
  assert.equal(same.gp, 2);
  assert.equal(same.changes, 0);
  assert.deepEqual([same.diff.added, same.diff.removed], [[], []]);
  assert.equal((await env.api.saveDecklist(lid, { deckId: bruno1, text: withChanges(real, 3) })).changes, 3);
});

test('saveDecklist: the decks of a withdrawn constructor keep their last list, which only an organizer can change', async () => {
  const withdrawn = exactly(
    'Hai lasciato il campionato: i tuoi mazzi restano nel draft con l’ultima lista consegnata. Può cambiarla solo un organizzatore.'
  );
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  await playGp(env, league, 1, NAMES);
  const [anna1, bruno1, bruno2, carla1] = ['Anna1', 'Bruno1', 'Bruno2', 'Carla1'].map(league.deck);
  const deckOf = (deckId) => env.db.getDoc(`leagues/${lid}/decks/${deckId}`);
  // GP 2 is in development: Bruno leaves the championship.
  env.as('Anna');
  await env.api.updateParticipant(lid, env.uid('Bruno'), { active: false });
  env.as('Bruno');
  for (const deckId of [bruno1, bruno2]) {
    await rejectsWith(
      () => env.api.saveDecklist(lid, { deckId, text: withChanges(league.demoDeck(deckId), 1) }),
      'failed-precondition',
      withdrawn
    );
    assert.deepEqual(Object.keys((await deckOf(deckId)).submissions), ['1'], 'nothing written');
  }
  // The others develop as usual.
  env.as('Carla');
  assert.equal((await env.api.saveDecklist(lid, { deckId: carla1, text: withChanges(league.demoDeck(carla1), 2) })).changes, 2);
  // An organizer can still change his list, and deliver her own while withdrawn herself.
  env.as('Anna');
  const forced = await env.api.saveDecklist(lid, { deckId: bruno1, text: withChanges(league.demoDeck(bruno1), 1) });
  assert.equal(forced.gp, 2);
  assert.equal(forced.changes, 1);
  assert.equal((await deckOf(bruno1)).submissions['2'].by, env.uid('Anna'));
  await env.api.updateParticipant(lid, env.uid('Anna'), { active: false });
  assert.equal((await env.api.saveDecklist(lid, { deckId: anna1, text: withChanges(league.demoDeck(anna1), 1) })).changes, 1);
  // Back in the championship, Bruno delivers again.
  await env.api.updateParticipant(lid, env.uid('Bruno'), { active: true });
  env.as('Bruno');
  assert.equal((await env.api.saveDecklist(lid, { deckId: bruno2, text: withChanges(league.demoDeck(bruno2), 1) })).changes, 1);

  // Before GP 1 too: a withdrawn constructor does not deliver lists, an organizer does.
  const early = setup();
  const earlyLeague = await buildLeague(early, { lists: false, reveal: false });
  early.as('Anna');
  await early.api.updateParticipant(earlyLeague.lid, early.uid('Dario'), { active: false });
  early.as('Dario');
  const dario1 = earlyLeague.deck('Dario1');
  await rejectsWith(
    () => early.api.saveDecklist(earlyLeague.lid, { deckId: dario1, text: DECKS[6].text }),
    'failed-precondition',
    withdrawn
  );
  early.as('Anna');
  assert.equal((await early.api.saveDecklist(earlyLeague.lid, { deckId: dario1, text: DECKS[6].text })).gp, 1);
  // An owner without a participant document is not in the league any more.
  await early.db.deleteDoc(`leagues/${earlyLeague.lid}/participants/${early.uid('Carla')}`);
  early.as('Carla');
  await rejectsWith(
    () => early.api.saveDecklist(earlyLeague.lid, { deckId: earlyLeague.deck('Carla1'), text: DECKS[4].text }),
    'not-found',
    /^Costruttore non trovato\.$/
  );
});

// ------------------------------------------------------------------------------------------------ draft

test('startDraft: validations, dice order for GP 1, decks in the draft, reveal time, restart', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true, noList: ['Dario2'] });
  const { lid } = league;
  const pids = NAMES.map(env.uid);
  env.as('Bruno');
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 2, { order: pids }), 'failed-precondition', /GP in preparazione \(GP 1\)/);
  await rejectsWith(() => env.api.startDraft(lid, 5, { order: pids }), 'invalid-argument', /4 GP/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: [pids[0]] }), 'failed-precondition', /almeno 2 piloti/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: [pids[0], pids[0]] }), 'invalid-argument', /due volte/);
  await rejectsWith(
    () => env.api.startDraft(lid, 1, { order: [pids[0], 'stranger'] }),
    'invalid-argument',
    /^Non può correre il GP 1: stranger\.$/
  );
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids, method: 'coin' }), 'invalid-argument', /Metodo/);
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids, dice: { [pids[0]]: [21] } }), 'invalid-argument', /dado/);
  // A withdrawn pilot cannot race; withdrawn decks and decks without a list are not in the draft.
  await env.api.updateParticipant(lid, pids[3], { active: false });
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'invalid-argument', /Dario/);
  await env.api.updateParticipant(lid, pids[3], { active: true });
  const out = ['Anna1', 'Anna2', 'Bruno1', 'Bruno2'];
  for (const key of out) await env.api.setDeckActive(lid, league.deck(key), false);
  await rejectsWith(
    () => env.api.startDraft(lid, 1, { order: pids }),
    'failed-precondition',
    exactly('Mazzi insufficienti: 3 con la lista per il GP 1, ne servono almeno 4 (uno per pilota).')
  );
  for (const key of out) await env.api.setDeckActive(lid, league.deck(key), true);
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).status, 'development', 'nothing written so far');

  // GP 1: the dice order; the reveal moves to now (it was one hour ahead).
  const dice = rollDiceOrder(pids, seeded(99));
  env.tick(10 * MINUTE);
  const started = await env.api.startDraft(lid, 1, { order: dice.order, dice: dice.dice, method: 'dice' });
  assert.deepEqual(started, { order: dice.order, dice: dice.dice, method: 'dice' });
  let gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'draft');
  assert.deepEqual(gp.draftOrder, dice.order);
  assert.deepEqual(gp.dice, dice.dice);
  assert.equal(gp.orderMethod, 'dice');
  const inDraft = Object.values(league.deckIds).filter((id) => id !== league.deck('Dario2'));
  assert.deepEqual(gp.draftDecks, inDraft.sort(), 'the decks with a GP 1 list, sorted');
  assert.deepEqual(gp.driven, Object.fromEntries(pids.map((pid) => [pid, []])));
  assert.deepEqual([gp.picks, gp.pickedDeckIds], [[], []]);
  assert.equal(gp.revealAt, START + 10 * MINUTE);
  env.as('Carla');
  assert.equal((await env.api.getDecklist(lid, league.deck('Bruno1'), 1)).deckId, league.deck('Bruno1'), 'lists public');
  env.as('Anna');
  await rejectsWith(() => env.api.setGpSchedule(lid, 1, { revealAt: START + 5 * HOUR }), 'failed-precondition');

  // Restart before any pick: allowed, a past reveal is kept. Without an order the API rolls the dice itself.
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
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/gps/1`)).draftOrder, auto.order, 'a proposal writes nothing');
  env.as(env.nameOf(auto.order[0]));
  await env.api.makePick(lid, 1, league.deck('Carla2'));
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 1, { order: pids }), 'failed-precondition', /annulla/);
});

test('picks: turn order, deck rules, organizer picks for the pilot on turn, undo, race start', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: true });
  const { lid } = league;
  env.tick(2 * HOUR);
  env.as('Anna');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Anna1')), 'failed-precondition', /^Il draft non è in corso\.$/);
  await env.api.setDeckActive(lid, league.deck('Dario2'), false);
  await env.api.startDraft(lid, 1, { order: ['Carla', 'Anna', 'Dario', 'Bruno'].map(env.uid), method: 'manual' });
  await rejectsWith(() => env.api.startRace(lid, 1), 'failed-precondition', /draft non è concluso/);
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno1')), 'failed-precondition', /^Non è il tuo turno\.$/);
  env.as('Bruno');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno1'), { pid: env.uid('Carla') }), 'permission-denied');
  env.as('Carla');
  await rejectsWith(() => env.api.makePick(lid, 1, 'missing_9'), 'not-found');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Dario2')), 'failed-precondition', /^Questo mazzo è stato ritirato\.$/);
  const pick = await env.api.makePick(lid, 1, league.deck('Carla1'));
  assert.deepEqual(pick, { pid: env.uid('Carla'), deckId: league.deck('Carla1'), at: START + 2 * HOUR, by: env.uid('Carla') });

  // Anna is on turn: the deck Carla took is gone.
  env.as('Anna');
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Carla1')), 'failed-precondition', /già stato scelto/);
  env.tick(MINUTE);
  await env.api.makePick(lid, 1, league.deck('Anna2'));
  // Dario is on turn: the organizer picks for Dario (and only for the pilot on turn).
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
  for (const stale of [{ ...shown, count: 2 }, { ...shown, pid: env.uid('Anna') }, { ...shown, deckId: league.deck('Anna2') }]) {
    await rejectsWith(
      () => env.api.undoLastPick(lid, 1, { expect: stale }),
      'failed-precondition',
      /^La scelta da annullare è cambiata: ricontrolla e riprova\.$/
    );
  }
  for (const bad of ['3', { ...shown, count: 0 }, { ...shown, count: 2.5 }, { count: 3, pid: 7, deckId: shown.deckId }]) {
    await rejectsWith(() => env.api.undoLastPick(lid, 1, { expect: bad }), 'invalid-argument');
  }
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).picks.length, 3, 'nothing undone');
  assert.equal((await env.api.undoLastPick(lid, 1, { expect: shown })).deckId, league.deck('Bruno1'));
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.deepEqual(gp.pickedDeckIds, ['Carla1', 'Anna2'].map(league.deck));
  await rejectsWith(() => env.api.undoLastPick(lid, 1, { expect: shown }), 'failed-precondition', /cambiata/);
  // Without `expect` the last pick goes, whatever it is.
  assert.equal((await env.api.undoLastPick(lid, 1, {})).deckId, league.deck('Anna2'));
  await env.api.makePick(lid, 1, league.deck('Anna2'));
  env.as('Dario');
  await env.api.makePick(lid, 1, league.deck('Dario1')); // own deck: allowed
  env.as('Bruno');
  await env.api.makePick(lid, 1, league.deck('Anna1'));
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno2')), 'failed-precondition', /già scelto il mazzo/);

  env.as('Anna');
  const first = await env.api.startRace(lid, 1);
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'racing');
  assert.deepEqual(gp.pilots, ['Carla', 'Anna', 'Dario', 'Bruno'].map(env.uid), 'the draft order');
  assert.deepEqual(gp.deckByPilot, {
    [env.uid('Carla')]: league.deck('Carla1'),
    [env.uid('Anna')]: league.deck('Anna2'),
    [env.uid('Dario')]: league.deck('Dario1'),
    [env.uid('Bruno')]: league.deck('Anna1'),
  });
  assert.equal(first.matches.length, 2);
  assert.equal(first.bye, null);
  await rejectsWith(() => env.api.startRace(lid, 1), 'failed-precondition', /già partita/);
  await rejectsWith(() => env.api.undoLastPick(lid, 1), 'failed-precondition', /non è in corso/);
  await rejectsWith(() => env.api.makePick(lid, 1, league.deck('Bruno2')), 'failed-precondition', /^Il draft non è in corso\.$/);
});

test('draft from GP 2: reverse standings order; no deck driven in an earlier GP unless every free deck was', async () => {
  const env = setup();
  const league = await buildLeague(env);
  const { lid } = league;
  await playGp(env, league, 1, NAMES); // rotation: everybody drives their first deck
  const pids = NAMES.map(env.uid);
  const position = new Map((await seasonOf(env, lid)).drivers.map((d) => [d.pid, d.position]));
  const proposal = await env.api.proposeDraftOrder(lid, 2);
  assert.equal(proposal.method, 'standings');
  assert.deepEqual([...proposal.order].sort(), [...pids].sort());
  for (let i = 1; i < proposal.order.length; i += 1) {
    assert.ok(position.get(proposal.order[i - 1]) >= position.get(proposal.order[i]), 'the last in the standings first');
  }
  // Only the four GP 1 decks stay in the draft: every pilot drove one of them.
  for (const name of NAMES) await env.api.setDeckActive(lid, league.deck(`${name}2`), false);
  await env.api.startDraft(lid, 2, { order: pids, method: 'manual' });
  let gp = await env.db.getDoc(`leagues/${lid}/gps/2`);
  assert.deepEqual(gp.driven, Object.fromEntries(NAMES.map((name) => [env.uid(name), [league.deck(`${name}1`)]])));
  const driven = /^Hai già guidato questo mazzo in un GP precedente\.$/;
  await rejectsWith(() => env.api.makePick(lid, 2, league.deck('Anna1')), 'failed-precondition', driven);
  await env.api.makePick(lid, 2, league.deck('Carla1'));
  await rejectsWith(
    () => env.api.makePick(lid, 2, league.deck('Bruno1'), { pid: env.uid('Bruno') }),
    'failed-precondition',
    /^Ha già guidato questo mazzo in un GP precedente\.$/
  );
  env.as('Bruno');
  await env.api.makePick(lid, 2, league.deck('Anna1'));
  env.as('Carla');
  await env.api.makePick(lid, 2, league.deck('Bruno1'));
  // Dario drove the only deck still free: it is allowed again.
  env.as('Dario');
  await env.api.makePick(lid, 2, league.deck('Dario1'));
  gp = await env.db.getDoc(`leagues/${lid}/gps/2`);
  assert.deepEqual(gp.pickedDeckIds, ['Carla1', 'Anna1', 'Bruno1', 'Dario1'].map(league.deck));
});

// ------------------------------------------------------------------------------------------------ race

function setupCountingBatches() {
  const sizes = [];
  const control = { failGp: false };
  const env = setup({
    wrapDb: (db) => ({
      ...db,
      batch(ops) {
        sizes.push(ops.length);
        return db.batch(ops);
      },
      updateDoc(path, patch) {
        if (control.failGp && /\/gps\/\d+$/.test(path)) {
          return Promise.reject(Object.assign(new Error('Rete assente.'), { code: 'unavailable' }));
        }
        return db.updateDoc(path, patch);
      },
    }),
  });
  return { env, sizes, control };
}

test('Swiss rounds: interrupted start, round 1 at random, refusals, redo, no rematch, one bye per round', async () => {
  const { env, sizes, control } = setupCountingBatches();
  const league = await buildLeague(env, { pilots: ['Elena'] });
  const { lid } = league;
  const pilots = league.names.map(env.uid);
  await draftGp(env, league, 1);
  env.as('Bruno');
  await rejectsWith(() => env.api.startRace(lid, 1), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.pairNextRound(lid, 1), 'failed-precondition', /^La gara di questo GP non è ancora partita\.$/);
  await rejectsWith(() => env.api.markAbsent(lid, 1, pilots[0]), 'failed-precondition', /gara del GP è partita/);
  // Leftovers of an interrupted earlier start (another GP's match is left alone).
  const leftover = { gp: 1, round: 9, table: 'A', p1: pilots[0], p2: pilots[1], d1: 'x_1', d2: 'y_1', ...NO_RESULT };
  await env.db.setDoc(`leagues/${lid}/matches/g1-r9-A`, leftover);
  await env.db.setDoc(`leagues/${lid}/matches/g2-r9-A`, { ...leftover, gp: 2 });
  // First attempt: the GP update fails after the matches were written.
  control.failGp = true;
  sizes.length = 0;
  await rejectsWith(() => env.api.startRace(lid, 1), 'unavailable');
  assert.deepEqual(sizes, [1, 2], 'the leftover deleted, then the 2 matches of round 1');
  assert.equal(await env.db.getDoc(`leagues/${lid}/matches/g1-r9-A`), null, 'leftover removed');
  assert.ok(await env.db.getDoc(`leagues/${lid}/matches/g2-r9-A`), 'other GPs untouched');
  await env.db.deleteDoc(`leagues/${lid}/matches/g2-r9-A`);
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).status, 'draft');
  // Second attempt: the matches of the first one are replaced, the GP races.
  control.failGp = false;
  sizes.length = 0;
  env.tick(MINUTE);
  const r1 = await env.api.startRace(lid, 1);
  assert.deepEqual(sizes, [2, 2]);
  assert.deepEqual([r1.round, r1.rematches], [1, 0]);
  assert.deepEqual(r1.matches.map((m) => m.id), ['g1-r1-A', 'g1-r1-B']);
  let gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp.status, 'racing');
  assert.deepEqual(gp.pilots, pilots, 'the draft order');
  assert.deepEqual(gp.deckByPilot, Object.fromEntries(pilots.map((pid, i) => [pid, league.deck(DECK_KEYS[i])])));
  assert.deepEqual(gp.byes, { 1: r1.bye });
  assert.deepEqual(gp.absent, []);
  assert.equal(gp.startedAt, START + MINUTE);
  assert.deepEqual([r1.bye, ...r1.matches.flatMap((m) => [m.p1, m.p2])].sort(), [...pilots].sort(), 'all play or rest');
  for (const m of r1.matches) {
    assert.deepEqual(m, { ...m, gp: 1, round: 1, d1: gp.deckByPilot[m.p1], d2: gp.deckByPilot[m.p2], ...NO_RESULT });
    assert.deepEqual(await env.db.getDoc(`leagues/${lid}/matches/${m.id}`), m);
  }
  for (const path of Object.keys(rawDb(env)).filter((p) => p.includes('/matches/'))) {
    assert.ok(!('id' in rawDb(env)[path]), 'matches are stored without id');
  }

  // Round 2 waits for every result of round 1.
  const label = (m) => `${env.nameOf(m.p1)}–${env.nameOf(m.p2)} al turno 1`;
  const err = await rejectsWith(
    () => env.api.pairNextRound(lid, 1),
    'failed-precondition',
    exactly(
      `Il turno 2 del GP 1 non si può ancora generare: mancano i risultati di 2 partite (${label(r1.matches[0])} e ` +
        `${label(r1.matches[1])}). Ogni partita deve avere un risultato confermato o una sconfitta a tavolino.`
    )
  );
  assert.deepEqual(err.unfinished, { pending: ['g1-r1-A', 'g1-r1-B'], reported: [], disputed: [] });
  env.as('Bruno');
  await rejectsWith(() => env.api.pairNextRound(lid, 1), 'permission-denied');
  // Redo: round 1 paired again while none of its matches has a result.
  env.as('Anna');
  const again = await env.api.pairNextRound(lid, 1, { redo: true });
  assert.equal(again.round, 1);
  assert.deepEqual(await matchesOf(env, lid, 1), again.matches);
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/gps/1`)).byes, { 1: again.bye });
  const [first] = again.matches;
  env.as(env.nameOf(first.p1));
  await env.api.reportResult(lid, first.id, scoreFor(first, first.p1));
  env.as('Anna');
  await rejectsWith(
    () => env.api.pairNextRound(lid, 1, { redo: true }),
    'failed-precondition',
    /^Gli accoppiamenti si possono rifare solo finché nessuna partita del turno ha un risultato\.$/
  );
  await env.api.clearResult(lid, first.id);

  // Three rounds: no rematch, a different pilot rests every round.
  const ranking = ['Elena', 'Carla', 'Anna', 'Dario', 'Bruno'];
  const rounds = [again];
  for (;;) {
    const round = rounds[rounds.length - 1];
    await playByRanking(env, league, round.matches, ranking);
    if (round.round === 3) break;
    rounds.push(await env.api.pairNextRound(lid, 1));
  }
  assert.deepEqual(rounds.map((r) => [r.round, r.matches.length, r.rematches]), [[1, 2, 0], [2, 2, 0], [3, 2, 0]]);
  const pairs = rounds.flatMap((r) => r.matches.map((m) => [m.p1, m.p2].sort().join()));
  assert.equal(new Set(pairs).size, 6, 'no rematch in the GP');
  const byes = rounds.map((r) => r.bye);
  assert.equal(new Set(byes).size, 3, 'a different pilot rests every round');
  gp = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.deepEqual(gp.byes, { 1: byes[0], 2: byes[1], 3: byes[2] });
  await rejectsWith(() => env.api.pairNextRound(lid, 1), 'failed-precondition', /^Il GP 1 ha già tutti i turni previsti \(3\)\.$/);

  // The bye is a 2-0 win for the pilot and the deck.
  const final = await env.api.completeGp(lid, 1);
  const ref = refTotals(await matchesOf(env, lid, 1), [gp]);
  for (const row of final.pilots) {
    assert.equal(row.points, ref.drivers[row.pid], env.nameOf(row.pid));
    assert.equal(row.byes, byes.includes(row.pid) ? 1 : 0);
  }
  for (const team of final.teams) assert.equal(team.points, ref.constructors[team.ownerId] || 0, env.nameOf(team.ownerId));
});

// ------------------------------------------------------------------------------------------------ results

test('reportResult: reported, confirmed, disputed, organizer override and clear', async () => {
  const env = setup();
  const league = await raceGp1(env, { pilots: ['Elena', 'Fabio', 'Gaia', 'Ivo'] }); // 4 matches in round 1
  const { lid, matches } = league;
  const anna = env.uid('Anna');
  const m = matches.find((x) => x.p1 !== anna && x.p2 !== anna);
  const [p1, p2] = [env.nameOf(m.p1), env.nameOf(m.p2)];
  const outsider = NAMES.find((n) => n !== p1 && n !== p2 && n !== 'Anna');

  env.as(outsider);
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 0 }), 'permission-denied', /tue partite/);
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 0 }, { asPid: m.p1 }), 'permission-denied');
  env.as(p2);
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 1, g2: 1 }), 'invalid-argument', /2-0, 2-1/);
  await rejectsWith(() => env.api.reportResult(lid, 'g1-r9-Z', { g1: 2, g2: 0 }), 'not-found');
  env.tick(MINUTE);
  let match = await env.api.reportResult(lid, m.id, { g1: 2, g2: 1 });
  assert.equal(match.status, 'reported');
  let doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.equal(doc.status, 'reported');
  assert.equal(doc.g1, 2);
  assert.equal(doc.g2, 1);
  assert.deepEqual(doc.reports, { [m.p2]: { g1: 2, g2: 1, at: START + MINUTE, by: m.p2 } });
  assert.equal(doc.updatedBy, m.p2);
  assert.equal(doc.confirmedAt, null);

  env.as(p1);
  env.tick(MINUTE);
  match = await env.api.reportResult(lid, m.id, { g1: '2', g2: '1' });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.equal(doc.confirmedAt, START + 2 * MINUTE);
  assert.equal(doc.adminResult, null);
  assert.equal(doc.forfeit, null);
  assert.deepEqual(Object.keys(doc).sort(), ['id', ...Object.keys(m).filter((k) => k !== 'id')].sort(), 'no new fields');

  // Another match: the two reports differ → disputed; the organizer settles it.
  const d = matches.find((x) => x !== m && x.p1 !== anna && x.p2 !== anna) || matches.find((x) => x !== m);
  env.as(env.nameOf(d.p1));
  await env.api.reportResult(lid, d.id, { g1: 2, g2: 0 });
  env.as(env.nameOf(d.p2));
  match = await env.api.reportResult(lid, d.id, { g1: 0, g2: 2 });
  assert.equal(match.status, 'disputed');
  await rejectsWith(() => env.api.adminSetResult(lid, d.id, { g1: 2, g2: 0 }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.adminSetResult(lid, d.id, { g1: 3, g2: 0 }), 'invalid-argument');
  match = await env.api.adminSetResult(lid, d.id, { g1: 1, g2: 2 });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${d.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.deepEqual(doc.adminResult, { g1: 1, g2: 2, at: env.clock.t, by: anna });
  assert.equal(doc.forfeit, null);
  assert.equal(Object.keys(doc.reports).length, 2, 'players reports are kept');
  // A later player report does not override the organizer.
  env.as(env.nameOf(d.p1));
  await env.api.reportResult(lid, d.id, { g1: 2, g2: 1 });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${d.id}`);
  assert.equal(doc.status, 'confirmed');
  assert.equal(doc.g1, 1);
  assert.equal(doc.g2, 2);

  // The organizer reports on behalf of a player (asPid), or clears the result.
  const other = matches.find((x) => x !== m && x !== d && x.p1 !== anna && x.p2 !== anna);
  env.as('Anna');
  await rejectsWith(() => env.api.reportResult(lid, other.id, { g1: 2, g2: 0 }), 'invalid-argument', /per quale pilota/);
  await rejectsWith(() => env.api.reportResult(lid, other.id, { g1: 2, g2: 0 }, { asPid: anna }), 'invalid-argument', /non gioca/);
  match = await env.api.reportResult(lid, other.id, { g1: 0, g2: 2 }, { asPid: other.p2 });
  assert.equal(match.reports[other.p2].by, anna);
  assert.equal(match.status, 'reported');
  match = await env.api.clearResult(lid, other.id);
  doc = await env.db.getDoc(`leagues/${lid}/matches/${other.id}`);
  assert.deepEqual(doc, { ...other, ...NO_RESULT, updatedAt: env.clock.t, updatedBy: anna });
  env.as(env.nameOf(other.p1));
  await rejectsWith(() => env.api.clearResult(lid, other.id), 'permission-denied');
});

test('setForfeit: the absent pilot loses 0-2, both absent lose; players cannot report on it; the organizer replaces or clears it', async () => {
  const env = setup();
  const league = await raceGp1(env);
  const { lid, matches } = league;
  const anna = env.uid('Anna');
  const m = matches.find((x) => x.p1 !== anna && x.p2 !== anna);
  const [p1, p2] = [env.nameOf(m.p1), env.nameOf(m.p2)];

  env.as(p1);
  await rejectsWith(() => env.api.setForfeit(lid, m.id, [m.p2]), 'permission-denied');
  await env.api.reportResult(lid, m.id, { g1: 2, g2: 0 });
  env.as('Anna');
  for (const bad of [[], undefined, null, 42, ['a/b'], [m.p1, m.p2, m.p1]]) {
    await rejectsWith(() => env.api.setForfeit(lid, m.id, bad), 'invalid-argument', /assente/);
  }
  await rejectsWith(() => env.api.setForfeit(lid, m.id, ['outsider']), 'invalid-argument', /non gioca/);
  await rejectsWith(() => env.api.setForfeit(lid, 'g1-r9-Z', [m.p1]), 'not-found');

  env.tick(MINUTE);
  let match = await env.api.setForfeit(lid, m.id, m.p1);
  let doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.deepEqual(match, doc);
  const reports = { [m.p1]: { g1: 2, g2: 0, at: START, by: m.p1 } };
  assert.deepEqual(doc, {
    ...m,
    g1: 0,
    g2: 2,
    status: 'confirmed',
    reports,
    adminResult: { forfeit: [m.p1], at: START + MINUTE, by: anna },
    forfeit: [m.p1],
    confirmedAt: START + MINUTE,
    updatedAt: START + MINUTE,
    updatedBy: anna,
  });
  // Nobody reports on a forfeited match, not even an organizer on behalf of a player.
  for (const name of [p1, p2]) {
    env.as(name);
    await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 1 }), 'failed-precondition', exactly(FORFEITED));
  }
  env.as('Anna');
  await rejectsWith(() => env.api.reportResult(lid, m.id, { g1: 2, g2: 1 }, { asPid: m.p2 }), 'failed-precondition', exactly(FORFEITED));

  // Both absent: a 0-2 loss for both (forfeit in p1/p2 order).
  match = await env.api.setForfeit(lid, m.id, [m.p2, m.p1]);
  assert.deepEqual(match.forfeit, [m.p1, m.p2]);
  assert.equal(match.g1, 0);
  assert.equal(match.g2, 0);
  assert.equal(match.status, 'confirmed');
  // An organizer's result replaces the forfeit; clearing removes everything.
  match = await env.api.adminSetResult(lid, m.id, { g1: 2, g2: 1 });
  doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.equal(doc.forfeit, null);
  assert.deepEqual(doc.adminResult, { g1: 2, g2: 1, at: env.clock.t, by: anna });
  await env.api.setForfeit(lid, m.id, [m.p2]);
  await env.api.clearResult(lid, m.id);
  doc = await env.db.getDoc(`leagues/${lid}/matches/${m.id}`);
  assert.deepEqual(doc, { ...m, ...NO_RESULT, updatedAt: env.clock.t, updatedBy: anna });
  // Then the players report again as usual.
  env.as(p2);
  assert.equal((await env.api.reportResult(lid, m.id, { g1: 1, g2: 2 })).status, 'reported');
});

test('markAbsent: forfeits for the matches still to play, double with an absent opponent; no pairing until present', async () => {
  const env = setup();
  const league = await raceGp1(env);
  const { lid, matches } = league;
  const anna = env.uid('Anna');
  const [m, other] = matches;
  const leaving = m.p2;
  const doc = (x) => env.db.getDoc(`leagues/${lid}/matches/${x.id}`);
  const absentList = async () => (await env.db.getDoc(`leagues/${lid}/gps/1`)).absent;
  // m: played, waiting for the confirmation. other: its first pilot lost by forfeit.
  env.as(env.nameOf(m.p1));
  await env.api.reportResult(lid, m.id, scoreFor(m, m.p1));
  env.as('Anna');
  await env.api.setForfeit(lid, other.id, [other.p1]);

  env.as('Bruno');
  await rejectsWith(() => env.api.markAbsent(lid, 1, leaving), 'permission-denied');
  await rejectsWith(() => env.api.markPresent(lid, 1, leaving), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.markAbsent(lid, 1, 'outsider'), 'invalid-argument', /non corre/);
  await rejectsWith(() => env.api.markAbsent(lid, 1, 'a/b'), 'invalid-argument');
  await rejectsWith(() => env.api.markAbsent(lid, 9, leaving), 'invalid-argument', /4 GP/);
  await rejectsWith(() => env.api.markAbsent(lid, 2, leaving), 'not-found', /GP 2/);
  await rejectsWith(() => env.api.markPresent(lid, 2, leaving), 'not-found', /GP 2/);
  const reported = await doc(m);
  assert.deepEqual(await env.api.markAbsent(lid, 1, leaving), [], 'a match already played stays');
  assert.deepEqual(await doc(m), reported);
  assert.deepEqual(await absentList(), [leaving]);
  // A match still to be played (pending, no report) becomes a 0-2 forfeit of the absent pilot.
  await env.api.clearResult(lid, m.id);
  env.tick(MINUTE);
  assert.deepEqual((await env.api.markAbsent(lid, 1, leaving)).map((x) => x.id), [m.id]);
  const lost = await doc(m);
  assert.deepEqual(lost.forfeit, [leaving]);
  assert.equal(lost.status, 'confirmed');
  assert.deepEqual([lost.g1, lost.g2], [2, 0]);
  assert.deepEqual(lost.adminResult, { forfeit: [leaving], at: START + MINUTE, by: anna });
  assert.deepEqual(await env.api.markAbsent(lid, 1, leaving), []);
  assert.deepEqual(await absentList(), [leaving], 'listed once');
  // The opponent of a pilot who lost by forfeit leaves too: a double forfeit.
  assert.deepEqual((await env.api.markAbsent(lid, 1, other.p2)).map((x) => x.id), [other.id]);
  assert.deepEqual((await doc(other)).forfeit, [other.p1, other.p2]);
  assert.deepEqual(await absentList(), [leaving, other.p2]);

  // Round 2 pairs only the pilots still there.
  let r2 = await env.api.pairNextRound(lid, 1);
  assert.deepEqual(r2.matches.map((x) => [x.p1, x.p2].sort()), [[m.p1, other.p1].sort()]);
  assert.equal(r2.bye, null);
  // An absence taken back (the forfeit stays): round 2 paired again, three pilots, one rests.
  await env.api.markPresent(lid, 1, other.p2);
  assert.deepEqual(await absentList(), [leaving]);
  r2 = await env.api.pairNextRound(lid, 1, { redo: true });
  assert.equal(r2.matches.length, 1);
  assert.deepEqual([r2.bye, r2.matches[0].p1, r2.matches[0].p2].sort(), [m.p1, other.p1, other.p2].sort());
  assert.deepEqual((await doc(other)).forfeit, [other.p1, other.p2]);

  // Once the GP is completed, absences need a reopen.
  await playByRanking(env, league, r2.matches, NAMES);
  await env.api.completeGp(lid, 1);
  await rejectsWith(() => env.api.markAbsent(lid, 1, leaving), 'failed-precondition', /riaprilo/);
  await rejectsWith(() => env.api.markPresent(lid, 1, leaving), 'failed-precondition', /^Le assenze si cambiano solo durante/);
  await rejectsWith(() => env.api.setForfeit(lid, m.id, [m.p1]), 'failed-precondition', /riapri/);
});

test('completeGp: every match needs its final result; the errors list the matches; forfeits and byes count', async () => {
  const env = setup();
  const league = await raceGp1(env, { pilots: ['Elena'] });
  const { lid } = league;
  const anna = env.uid('Anna');
  const complete = () => {
    env.as('Anna');
    return env.api.completeGp(lid, 1);
  };
  const report = async (m, pid, score) => {
    env.as(env.nameOf(pid));
    await env.api.reportResult(lid, m.id, score);
  };
  const tail = ' Ogni partita deve avere un risultato confermato o una sconfitta a tavolino.';
  const label = (m) => `${env.nameOf(m.p1)}–${env.nameOf(m.p2)} al turno ${m.round}`;
  const [a, b] = league.matches;
  let err = await rejectsWith(
    complete,
    'failed-precondition',
    exactly(`Il GP 1 non si può ancora concludere: mancano i risultati di 2 partite (${label(a)} e ${label(b)}).${tail}`)
  );
  assert.deepEqual(err.unfinished, { pending: [a.id, b.id], reported: [], disputed: [] });
  env.as(env.nameOf(a.p1 === anna ? a.p2 : a.p1));
  await rejectsWith(() => env.api.completeGp(lid, 1), 'permission-denied');
  await report(a, a.p1, { g1: 2, g2: 0 });
  await report(b, b.p1, { g1: 2, g2: 0 });
  await report(b, b.p2, { g1: 0, g2: 2 }); // differs: disputed
  err = await rejectsWith(
    complete,
    'failed-precondition',
    exactly(
      `Il GP 1 non si può ancora concludere: il risultato di ${label(a)} è ancora da confermare; ` +
        `il risultato di ${label(b)} è contestato.${tail}`
    )
  );
  assert.deepEqual(err.unfinished, { pending: [], reported: [a.id], disputed: [b.id] });
  await report(a, a.p2, { g1: 2, g2: 0 });
  env.as('Anna');
  await env.api.adminSetResult(lid, b.id, { g1: 1, g2: 2 });
  // Round 2: a forfeit and a double forfeit; the GP may end before its last round (the app warns).
  const r2 = await env.api.pairNextRound(lid, 1);
  const [c, d] = r2.matches;
  await env.api.setForfeit(lid, c.id, [c.p1]);
  await env.api.setForfeit(lid, d.id, [d.p1, d.p2]);
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/1`)).status, 'racing', 'nothing written so far');

  env.tick(MINUTE);
  const final = await complete();
  const stored = await matchesOf(env, lid, 1);
  const [gp, decks] = [await env.db.getDoc(`leagues/${lid}/gps/1`), await env.db.getCollection(`leagues/${lid}/decks`)];
  const { complete: done, counted, total, ...expected } = computeGpResults({
    gp, matches: stored, settings: DEFAULT_SETTINGS, onlyConfirmed: true, decks,
  });
  assert.deepEqual([done, counted, total], [true, 4, 4]);
  assert.deepEqual(final, expected);
  assert.deepEqual(Object.keys(final).sort(), ['decks', 'matchPoints', 'pilots', 'teamWinners', 'teams', 'winners']);
  assert.deepEqual(final.matchPoints, [3, 2, 1, 0]);
  // The points, computed here from the results: forfeits 2-0, a double forfeit 0-2 for both, byes 2-0.
  const ref = refTotals(stored, [gp]);
  for (const row of final.pilots) {
    assert.equal(row.points, ref.drivers[row.pid], env.nameOf(row.pid));
    assert.equal(row.deckId, gp.deckByPilot[row.pid]);
    assert.equal(row.deckOwnerId, ownerOf(row.deckId));
    assert.equal(row.matchWins + row.matchLosses, 2, 'two rounds: a match or a bye in each');
    assert.equal(row.byes, Object.values(gp.byes).filter((pid) => pid === row.pid).length);
  }
  assert.equal(final.pilots.reduce((s, r) => s + r.forfeits, 0), 3);
  assert.deepEqual(final.decks.map((r) => r.deckId).sort(), Object.values(gp.deckByPilot).sort());
  const best = Math.max(...final.pilots.map((r) => r.points));
  assert.ok(final.winners.length >= 1 && final.winners.every((pid) => ref.drivers[pid] === best));

  assert.deepEqual(Object.keys(gp).sort(), ['id', ...Object.keys(newGpDoc(1))].sort(), 'no other fields');
  assert.deepEqual([gp.status, gp.completedAt, gp.final], ['completed', START + MINUTE, final]);
  assert.equal((await env.api.getLeague(lid)).currentGp, 2);
  assert.deepEqual(await env.db.getDoc(`leagues/${lid}/gps/2`), { id: '2', ...newGpDoc(2) });
  await rejectsWith(complete, 'failed-precondition', /^Questo GP è già concluso\.$/);
  await rejectsWith(() => env.api.completeGp(lid, 2), 'failed-precondition', /^La gara di questo GP non è ancora partita\.$/);
  await rejectsWith(() => env.api.pairNextRound(lid, 1), 'failed-precondition', /^Questo GP è già concluso\.$/);
  await rejectsWith(() => env.api.reportResult(lid, a.id, { g1: 2, g2: 0 }, { asPid: a.p1 }), 'failed-precondition', /in gara/);
  await rejectsWith(() => env.api.adminSetResult(lid, a.id, { g1: 2, g2: 0 }), 'failed-precondition', /riapri/);
  await rejectsWith(() => env.api.clearResult(lid, a.id), 'failed-precondition', /riapri/);
});

// ------------------------------------------------------------------------------------------------ penalties, reopen

test('penalties: zero points in GP n in both championships, also after completion; removePenalty', async () => {
  const env = setup();
  const league = await buildLeague(env);
  const { lid } = league;
  // Dario drives Anna's first deck.
  const picks = { Anna: 'Dario1', Bruno: 'Bruno1', Carla: 'Carla1', Dario: 'Anna1' };
  await playGp(env, league, 1, ['Carla', 'Anna', 'Dario', 'Bruno'], picks);
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  const before = await seasonOf(env, lid);
  // The penalized pilot: Dario. The owner of the deck he drove keeps the deck's points.
  const dario = env.uid('Dario');
  const drove = gp1.deckByPilot[dario];
  const deckPoints = gp1.final.decks.find((r) => r.deckId === drove).points;

  env.as('Bruno');
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: dario, reason: 'Accordo' }), 'permission-denied');
  env.as('Anna');
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: dario, reason: '  ' }), 'invalid-argument', /motivo/);
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: 'nobody', reason: 'x' }), 'not-found');
  await rejectsWith(() => env.api.addPenalty(lid, 3, { pid: dario, reason: 'x' }), 'not-found', /GP 3/);
  env.tick(MINUTE);
  const penalties = await env.api.addPenalty(lid, 1, { pid: dario, reason: ' Ha perso apposta ' });
  assert.deepEqual(penalties, [{ pid: dario, reason: 'Ha perso apposta', by: env.uid('Anna'), at: env.clock.t }]);
  await rejectsWith(() => env.api.addPenalty(lid, 1, { pid: dario, reason: 'Di nuovo' }), 'failed-precondition', /già una penalità/);
  const after = await seasonOf(env, lid);
  assert.equal(pointsOf(after, dario), 0, 'no drivers points');
  assert.equal(after.constructors.find((c) => c.pid === dario).points, 0, 'no constructors points');
  for (const name of ['Anna', 'Bruno', 'Carla']) {
    const pid = env.uid(name);
    assert.equal(pointsOf(after, pid), pointsOf(before, pid), `${name} keeps the drivers points`);
    if (ownerOf(drove) === pid) {
      assert.equal(after.constructors.find((c) => c.pid === pid).points, before.constructors.find((c) => c.pid === pid).points);
      assert.ok(after.constructors.find((c) => c.pid === pid).perGp[1].decks.some((d) => d.deckId === drove && d.points === deckPoints));
    }
  }

  const remaining = await env.api.removePenalty(lid, 1, dario);
  assert.deepEqual(remaining, []);
  await rejectsWith(() => env.api.removePenalty(lid, 1, dario), 'not-found', /non ha penalità/);
  assert.deepEqual(await seasonOf(env, lid), before);
  assert.deepEqual((await env.db.getDoc(`leagues/${lid}/gps/1`)).penalties, []);
});

test('reopenGp: only the last completed GP while the next is in development', async () => {
  const env = setup();
  const league = await buildLeague(env);
  const { lid } = league;
  env.as('Anna');
  await rejectsWith(() => env.api.reopenGp(lid, 1), 'failed-precondition', /concluso/);
  const final = await playGp(env, league, 1, ['Carla', 'Anna', 'Dario', 'Bruno']);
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
  // The draft of GP 2 starts only once GP 1 is completed again (whatever currentGp says).
  await env.db.updateDoc(`leagues/${lid}`, { currentGp: 2 });
  await rejectsWith(() => env.api.startDraft(lid, 2), 'failed-precondition', /^Il GP 1 non è ancora concluso\.$/);
  await env.db.updateDoc(`leagues/${lid}`, { currentGp: 1 });

  // Fix a result (the loser of the first match now wins) and complete again: GP 2 is not recreated.
  await env.api.setGpSchedule(lid, 2, { date: '2026-02-01T21:00' });
  const [m] = await matchesOf(env, lid, 1);
  await env.api.adminSetResult(lid, m.id, m.g1 > m.g2 ? { g1: 0, g2: 2 } : { g1: 2, g2: 0 });
  const again = await env.api.completeGp(lid, 1);
  assert.notEqual(JSON.stringify(again.pilots), JSON.stringify(final.pilots));
  assert.equal((await env.db.getDoc(`leagues/${lid}/gps/2`)).date, '2026-02-01T21:00');
  doc = await env.api.getLeague(lid);
  assert.equal(doc.currentGp, 2);

  // Once the GP 2 draft starts, GP 1 cannot be reopened.
  await draftGp(env, league, 2);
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
  const league = await raceGp1(env);
  const { lid, matches } = league;
  const carla = env.uid('Carla');
  const calls = {
    getInviteCode: () => env.api.getInviteCode(lid),
    regenerateInviteCode: () => env.api.regenerateInviteCode(lid),
    updateLeague: () => env.api.updateLeague(lid, { name: 'Presa' }),
    addManagedParticipant: () => env.api.addManagedParticipant(lid, { displayName: 'Ugo' }),
    updateParticipant: () => env.api.updateParticipant(lid, carla, { displayName: 'Carlotta' }),
    setDeckActive: () => env.api.setDeckActive(lid, league.deck('Anna1'), false),
    setGpSchedule: () => env.api.setGpSchedule(lid, 1, { date: '2026-03-05' }),
    startDraft: () => env.api.startDraft(lid, 1),
    makePick: () => env.api.makePick(lid, 1, league.deck('Anna2'), { pid: carla }),
    undoLastPick: () => env.api.undoLastPick(lid, 1),
    startRace: () => env.api.startRace(lid, 1),
    adminSetResult: () => env.api.adminSetResult(lid, matches[0].id, { g1: 2, g2: 0 }),
    setForfeit: () => env.api.setForfeit(lid, matches[0].id, [matches[0].p1]),
    markAbsent: () => env.api.markAbsent(lid, 1, carla),
    markPresent: () => env.api.markPresent(lid, 1, carla),
    pairNextRound: () => env.api.pairNextRound(lid, 1),
    clearResult: () => env.api.clearResult(lid, matches[0].id),
    addPenalty: () => env.api.addPenalty(lid, 1, { pid: carla, reason: 'x' }),
    removePenalty: () => env.api.removePenalty(lid, 1, carla),
    completeGp: () => env.api.completeGp(lid, 1),
    reopenGp: () => env.api.reopenGp(lid, 1),
    deleteLeague: () => env.api.deleteLeague(lid),
    saveDeckMeta: () => env.api.saveDeckMeta(lid, { ownerId: env.uid('Anna'), slot: 1, name: 'Mio' }),
    saveDecklist: () => env.api.saveDecklist(lid, { deckId: league.deck('Anna1'), text: DECKS[0].text }),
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
    saveDecklist: () => env.api.saveDecklist(lid, { deckId: league.deck('Anna1'), text: DECKS[0].text }),
    getInviteCode: () => env.api.getInviteCode(lid),
    listMyLeagues: () => env.api.listMyLeagues(),
    startDraft: () => env.api.startDraft(lid, 1),
    makePick: () => env.api.makePick(lid, 1, league.deck('Anna2')),
    setForfeit: () => env.api.setForfeit(lid, matches[0].id, [matches[0].p1]),
    markAbsent: () => env.api.markAbsent(lid, 1, carla),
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
  assert.deepEqual(Object.keys(first).sort(), ['decks', 'gps', 'league', 'matches', 'participants']);
  assert.equal(first.league.id, lid);
  assert.equal(first.league.settings.gpCount, 4);
  assert.deepEqual(first.league.settings.matchPoints, [3, 2, 1, 0]);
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
  await env.db.batch([
    { type: 'delete', path: `leagues/${lid}/gps/10` },
    { type: 'delete', path: `leagues/${lid}/gps/2` },
  ]);
  await settle();
  assert.equal(calls.length, 3);

  // API writes are delivered too.
  env.as('Anna');
  await env.api.updateLeague(lid, { registrationOpen: false });
  await settle();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].data.league.registrationOpen, false);

  stop();
  await env.api.updateLeague(lid, { registrationOpen: true });
  await settle();
  assert.equal(calls.length, 4, 'no callback after unsubscribe');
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
      watchDoc(path, onNext, onError) {
        const unsubscribe = db.watchDoc(path, onNext, onError);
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
  assert.equal(detached, 4, 'league, participants, decks and gps listeners detached');
  await failing.api.updateLeague(flid, { name: 'Altro nome' });
  await settle();
  assert.equal(results.length, 1, 'nothing after the error');
});

// ------------------------------------------------------------------------------------------------ deleteLeague

test('deleteLeague removes every document of the league and the owner reference', async () => {
  const { env, sizes } = setupCountingBatches();
  const league = await buildLeague(env);
  const { lid } = league;
  await playGp(env, league, 1, NAMES);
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

test('full season: rulebook draft orders, Swiss rounds, an absence, a pilot leaving, a late joiner, champions', async () => {
  const env = setup({ rngSeed: 2026 });
  const league = await buildLeague(env, { lists: true, reveal: true, pilots: ['Elena'] });
  const { lid } = league;
  const [anna, bruno, carla, dario, elena] = league.names.map(env.uid);
  env.tick(2 * HOUR); // GP 1 lists public before the draft

  const rankings = {
    1: ['Carla', 'Elena', 'Anna', 'Dario', 'Bruno'],
    2: ['Anna', 'Bruno', 'Carla', 'Dario', 'Elena'],
    3: ['Gaia', 'Dario', 'Elena', 'Carla', 'Bruno', 'Anna'],
    4: ['Elena', 'Carla', 'Gaia', 'Anna', 'Bruno', 'Dario'],
  };
  const finals = {};
  // GP n: the rulebook order without `skip` (absent all evening), every pilot picks the first deck allowed,
  // three Swiss rounds (`during` runs before the results of each round).
  const race = async (n, { skip = [], during } = {}) => {
    env.as('Anna');
    const proposal = await env.api.proposeDraftOrder(lid, n);
    assert.equal(proposal.method, n === 1 ? 'dice' : 'standings');
    const order = proposal.order.filter((pid) => !skip.includes(pid));
    const dice = proposal.dice && Object.fromEntries(Object.entries(proposal.dice).filter(([pid]) => order.includes(pid)));
    await env.api.startDraft(lid, n, { order, dice, method: proposal.method });
    for (const pid of order) {
      const [deckId] = allowedDecks(await env.db.getDoc(`leagues/${lid}/gps/${n}`), pid).decks;
      env.as(env.nameOf(pid));
      await env.api.makePick(lid, n, deckId);
    }
    env.as('Anna');
    let round = await env.api.startRace(lid, n);
    for (;;) {
      if (during) await during(round);
      await playByRanking(env, league, round.matches, rankings[n]);
      if (round.round === 3) break;
      round = await env.api.pairNextRound(lid, n);
    }
    finals[n] = await env.api.completeGp(lid, n);
    const gp = await env.db.getDoc(`leagues/${lid}/gps/${n}`);
    const ref = refTotals(await matchesOf(env, lid, n), [gp]);
    for (const row of finals[n].pilots) assert.equal(row.points, ref.drivers[row.pid], `GP ${n}: ${env.nameOf(row.pid)}`);
    for (const team of finals[n].teams) {
      assert.equal(team.points, ref.constructors[team.ownerId] || 0, `GP ${n}: team ${env.nameOf(team.ownerId)}`);
    }
    // The decks nobody picked score nothing.
    assert.deepEqual(finals[n].decks.map((r) => r.deckId).sort(), Object.values(gp.deckByPilot).sort());
    return { gp, order };
  };

  // ---- GP 1: five pilots, one rests each round.
  const gp1 = (await race(1)).gp;
  assert.equal(new Set(Object.values(gp1.byes)).size, 3);
  assert.equal(gp1.revealAt, START + HOUR, 'a past reveal is kept');

  // ---- GP 2 development: deck development within the 5-change limit.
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
  assert.deepEqual([five.gp, five.changes, five.maxChanges], [2, 5, 5]);
  assert.match(five.changesMessage, /5 cambi su 5/);
  const deckB1 = await env.db.getDoc(`leagues/${lid}/decks/${b1}`);
  assert.deepEqual(Object.keys(deckB1.submissions).sort(), ['1', '2']);
  assert.equal(deckB1.submissions['2'].changes, 5);
  // The GP 2 version stays hidden from the others until the GP 2 draft starts.
  env.as('Carla');
  assert.deepEqual(await env.api.getDecklist(lid, b1, 2), { hidden: true });
  assert.deepEqual(await env.api.getEffectiveDecklist(lid, b1, 2), { hidden: true });
  assert.equal((await env.api.getEffectiveDecklist(lid, b1, 1)).version, 1, 'the GP 1 version is public');
  await rejectsWith(
    () => env.api.saveDecklist(lid, { deckId: league.deck('Carla1'), text: withChanges(DECKS[4], 8) }),
    'invalid-argument',
    /8 cambi/
  );
  env.as('Anna');
  assert.equal((await env.api.saveDecklist(lid, { deckId: league.deck('Carla1'), text: withChanges(DECKS[4], 8) })).changes, 8);

  // ---- GP 2: Elena is absent all evening: out of the draft, no points.
  await race(2, {
    skip: [elena],
    during: async (round) => {
      if (round.round > 1) return;
      env.as('Carla');
      assert.equal((await env.api.getDecklist(lid, b1, 2)).fingerprint, five.fingerprint, 'public once the draft starts');
      env.as('Anna');
    },
  });
  assert.equal(finals[2].pilots.find((r) => r.pid === elena), undefined);

  // ---- GP 3: Gaia joins as a pilot and picks first; Dario leaves after the pairings of round 2.
  const gaia = env.as('Gaia').uid;
  await env.api.joinLeague(lid, league.code, { displayName: 'Gaia', isConstructor: false });
  assert.equal((await env.db.getDoc(`leagues/${lid}/participants/${gaia}`)).joinedGp, 3);
  const third = await race(3, {
    during: async (round) => {
      if (round.round !== 2) return;
      assert.equal((await env.api.markAbsent(lid, 3, dario)).length, 1);
    },
  });
  assert.equal(third.order[0], gaia, 'no standings position yet: first to pick');
  const darioRow = finals[3].pilots.find((r) => r.pid === dario);
  assert.equal(darioRow.forfeits, 1);
  assert.equal(darioRow.matchWins + darioRow.matchLosses, 2, 'not paired after leaving');

  // ---- GP 4: a double forfeit on the first match of the evening.
  await race(4, {
    during: async (round) => {
      if (round.round === 1) await env.api.setForfeit(lid, round.matches[0].id, [round.matches[0].p1, round.matches[0].p2]);
    },
  });

  const doc = await env.api.getLeague(lid);
  assert.equal(doc.status, 'finished');
  assert.equal(doc.currentGp, 4);
  assert.equal(await env.db.getDoc(`leagues/${lid}/gps/5`), null, 'no GP after the last one');
  env.as('Ivo');
  await rejectsWith(() => env.api.joinLeague(lid, league.code), 'failed-precondition', /concluso/);
  env.as('Anna');
  await rejectsWith(() => env.api.startDraft(lid, 4), 'failed-precondition', /concluso/);

  // ---- Standings: the season totals computed here from every match and bye.
  const all = (await env.db.getCollection(`leagues/${lid}/matches`)).filter((m) => m.gp >= 1 && m.gp <= 4);
  const ref = refTotals(all, await env.db.getCollection(`leagues/${lid}/gps`));
  let season = await seasonOf(env, lid);
  assert.equal(season.finished, true);
  assert.deepEqual(season.completedGps, [1, 2, 3, 4]);
  for (const d of season.drivers) assert.equal(d.points, ref.drivers[d.pid] || 0, `drivers: ${env.nameOf(d.pid)}`);
  assert.deepEqual(season.drivers.map((d) => d.pid).sort(), [anna, bruno, carla, dario, elena, gaia].sort());
  for (const c of season.constructors) assert.equal(c.points, ref.constructors[c.pid] || 0, `constructors: ${env.nameOf(c.pid)}`);
  assert.deepEqual(season.constructors.map((c) => c.pid).sort(), [anna, bruno, carla, dario].sort());
  const top = Math.max(...season.drivers.map((d) => d.points));
  assert.deepEqual(season.champions.drivers, season.drivers.filter((d) => d.position === 1).map((d) => d.pid));
  assert.ok(season.champions.drivers.every((pid) => ref.drivers[pid] === top));

  // Fair-play penalty after the season: the GP 4 points of the champion are gone.
  const champion = season.champions.drivers[0];
  const gp4Points = finals[4].pilots.find((r) => r.pid === champion).points;
  await env.api.addPenalty(lid, 4, { pid: champion, reason: 'Accordo sul risultato' });
  season = await seasonOf(env, lid);
  assert.equal(pointsOf(season, champion), top - gp4Points);
  await env.api.removePenalty(lid, 4, champion);

  // Reopen the last GP of a finished season, then complete it again.
  await env.api.reopenGp(lid, 4);
  assert.equal((await env.api.getLeague(lid)).status, 'active');
  await env.api.completeGp(lid, 4);
  assert.equal((await env.api.getLeague(lid)).status, 'finished');
  season = await seasonOf(env, lid);
  assert.equal(pointsOf(season, champion), top);
});

// ------------------------------------------------------------------------------------------------ previous version

test('a league created with the previous version (old settings and GP 1 fields) runs the draft and the rounds', async () => {
  const env = setup();
  const league = await buildLeague(env, { lists: true, reveal: false });
  const { lid } = league;
  // The documents as the first version stored them (the key sets observed on the real championship).
  const OLD_SETTINGS = {
    decksPerConstructor: 2,
    gpCount: 4,
    maxChanges: 5,
    maxCopies: 4,
    maxSide: 15,
    minMain: 60,
    pointsByPilots: { '3': [10, 6, 3], '4': [10, 6, 3, 1], '5': [10, 6, 3, 1, 0] },
    sets: ['dsk', 'dft', 'eoe'],
  };
  const OLD_GP1 = {
    completedAt: null,
    date: null,
    deckByPilot: {},
    dice: null,
    draftOrder: [],
    final: null,
    number: 1,
    orderMethod: null,
    penalties: [],
    pickedDeckIds: [],
    picks: [],
    pilots: [],
    revealAt: null,
    startedAt: null,
    status: 'development',
    tiebreaks: [],
  };
  await env.db.updateDoc(`leagues/${lid}`, { settings: OLD_SETTINGS });
  await env.db.setDoc(`leagues/${lid}/gps/1`, OLD_GP1);
  // Every read path normalizes the old settings; other league updates keep them as they are.
  const { settings } = await env.api.getLeague(lid);
  assert.deepEqual([settings.matchPoints, settings.roundsPerGp], [[3, 2, 1, 0], 3]);
  env.as('Anna');
  await env.api.updateLeague(lid, { registrationOpen: true, name: 'Campionato vero' });
  assert.deepEqual(rawDb(env)[`leagues/${lid}`].settings, OLD_SETTINGS);
  // The draft writes its fields over the old ones; the race runs the rounds of the default settings.
  env.tick(MINUTE);
  await playGp(env, league, 1, NAMES);
  const gp1 = rawDb(env)[`leagues/${lid}/gps/1`];
  assert.equal(gp1.status, 'completed');
  assert.equal(gp1.revealAt, START + MINUTE);
  assert.deepEqual(gp1.final.matchPoints, [3, 2, 1, 0]);
  assert.equal((await matchesOf(env, lid, 1)).length, 6, 'three rounds of two matches');

  // Before the GP 1 reveal, an organizer's settings update writes the new shape over the old values.
  const second = await buildLeague(env, { lists: false, reveal: false });
  await env.db.updateDoc(`leagues/${second.lid}`, { settings: { ...OLD_SETTINGS, maxChanges: 4 } });
  env.as('Anna');
  await env.api.updateLeague(second.lid, { settings: { maxCopies: 3 } });
  assert.deepEqual(rawDb(env)[`leagues/${second.lid}`].settings, { ...STORED_SETTINGS, maxChanges: 4, maxCopies: 3 });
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

test('seedDemoLeague start: six joined players, eight revealed legal lists, GP 1 in development', async () => {
  const env = setup();
  assert.equal(env.auth.current(), null);
  const lid = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL });
  const users = env.auth.demoUsers();
  assert.deepEqual(users.map((u) => u.displayName), [...DEMO_PLAYERS]);
  assert.deepEqual(DEMO_PLAYERS, ['Anna', 'Bruno', 'Carla', 'Dario', 'Elena', 'Fabio']);
  assert.equal(env.auth.current().displayName, 'Anna', 'Anna is signed in when nobody was');
  const byName = Object.fromEntries(users.map((u) => [u.displayName, u.uid]));
  const league = await env.api.getLeague(lid);
  assert.equal(league.ownerUid, byName.Anna);
  assert.equal(league.currentGp, 1);
  assert.equal(league.status, 'active');
  assert.equal(league.registrationOpen, true);
  const participants = await env.db.getCollection(`leagues/${lid}/participants`);
  assert.deepEqual(participants.map((p) => p.displayName).sort(), [...DEMO_PLAYERS]);
  assert.ok(participants.every((p) => p.active && p.joinedGp === 1 && !p.managed));
  for (const p of participants) assert.equal(p.isConstructor, DEMO_CONSTRUCTORS.includes(p.displayName), p.displayName);
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'development');
  assert.ok(gp1.revealAt < env.clock.t, 'lists revealed');
  assert.match(gp1.date, /^\d{4}-\d{2}-\d{2}T21:00$/);
  const decks = await env.db.getCollection(`leagues/${lid}/decks`);
  assert.equal(decks.length, 8);
  // Elena (a pilot, not a deck owner) can read every list, and each one is legal.
  env.auth.demoSwitch(byName.Elena);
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
  assert.equal(env.auth.demoUsers().length, 6);
  assert.equal(env.auth.current().displayName, 'Carla');
  assert.equal((await env.api.getLeague(lid2)).ownerUid, byName.Carla, 'the signed-in player organizes');
  // A pilot-only demo player organizing still plays as a pilot.
  env.auth.demoSwitch(byName.Fabio);
  const lid3 = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL });
  assert.equal((await env.db.getDoc(`leagues/${lid3}/participants/${byName.Fabio}`)).isConstructor, false);
  assert.equal((await env.db.getCollection(`leagues/${lid3}/participants`)).length, 6);
  await rejectsWith(() => seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL, stage: 'finale' }), 'invalid-argument');
  await rejectsWith(
    () => seedDemoLeague({ api: env.api, auth: { current: () => null }, pool: POOL }),
    'failed-precondition',
    /demo/
  );
});

test('seedDemoLeague midseason: GP 1 drafted, three Swiss rounds, 2-0 and 2-1 results and one forfeit, completed', async () => {
  const env = setup();
  const zoe = env.as('Zoe');
  const lid = await seedDemoLeague({ api: env.api, auth: env.auth, pool: POOL, stage: 'midseason' });
  assert.equal(env.auth.current().uid, zoe.uid, 'the original user is signed in again');
  const league = await env.api.getLeague(lid);
  assert.equal(league.ownerUid, zoe.uid, 'the signed-in user organizes');
  assert.equal(league.currentGp, 2);
  assert.equal(await env.db.getDoc(`leagues/${lid}/participants/${zoe.uid}`), null, 'Zoe does not play');
  assert.deepEqual((await env.api.listMyLeagues()).map((l) => [l.id, l.isOwner]), [[lid, true]]);
  const byName = Object.fromEntries(env.auth.demoUsers().map((u) => [u.displayName, u.uid]));
  const gp1 = await env.db.getDoc(`leagues/${lid}/gps/1`);
  assert.equal(gp1.status, 'completed');
  assert.equal(gp1.picks.length, 6);
  assert.deepEqual(Object.keys(gp1.deckByPilot).sort(), DEMO_PLAYERS.map((name) => byName[name]).sort());
  assert.equal(gp1.final.pilots.length, 6);
  const matches = await matchesOf(env, lid, 1);
  assert.deepEqual(matches.map((m) => m.round), [1, 1, 1, 2, 2, 2, 3, 3, 3], 'three rounds of three matches');
  // One forfeit: the absent pilot's match of the last round.
  const absent = byName[DEMO_ABSENT];
  const forfeits = matches.filter((m) => m.forfeit);
  assert.equal(forfeits.length, 1);
  assert.deepEqual(forfeits[0].forfeit, [absent]);
  assert.equal(forfeits[0].round, 3);
  assert.equal(gp1.final.pilots.find((r) => r.pid === absent).forfeits, 1);
  // The other results: confirmed by both players, the stronger demo player wins, 2-0 and 2-1 alternately.
  const strength = new Map(DEMO_STRENGTH.map((name, i) => [byName[name], i]));
  const played = matches.filter((m) => !m.forfeit);
  for (const m of played) {
    assert.equal(m.status, 'confirmed');
    assert.deepEqual(Object.keys(m.reports).sort(), [m.p1, m.p2].sort(), 'both players reported');
    assert.equal(m.adminResult, null);
    const winner = m.g1 > m.g2 ? m.p1 : m.p2;
    assert.ok(strength.get(winner) < strength.get(winner === m.p1 ? m.p2 : m.p1), 'the stronger wins');
  }
  assert.deepEqual(played.map((m) => Math.min(m.g1, m.g2)), played.map((_, i) => i % 2), '2-0, 2-1, 2-0, ...');
  const ref = refTotals(matches, [gp1]);
  for (const row of gp1.final.pilots) assert.equal(row.points, ref.drivers[row.pid]);
  const gp2 = await env.db.getDoc(`leagues/${lid}/gps/2`);
  assert.equal(gp2.status, 'development');
  assert.match(gp2.date, /T21:00$/);
  const season = await seasonOf(env, lid);
  assert.deepEqual(season.completedGps, [1]);
  assert.equal(pointsOf(season, byName.Carla), ref.drivers[byName.Carla]);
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
