// Security rules checker: `bash scripts/test-rules.sh` runs tests/rules/check.html in headless Edge.
// The real js/store/api.js flows run through a DocStore that enforces firestore.rules (engine.js evaluates the
// rules, store.js applies the writes the way Firestore would), plus:
// - DENY: direct reads and writes the rules must refuse (attacks, malformed documents);
// - API refuses: refusals api.js must make before the rules are reached;
// - budget: Firestore's limits per operation and per request (document accesses, expressions, call depth);
// - coverage: every allow statement grants at least one request.
// The scenario: league 1 is the demo league (six pilots, GP 1 drafted and played in Swiss rounds with a forfeit)
// played to the end of the season (lists, a constructor who withdraws, the GP 2 draft with the pilots' own picks,
// Swiss rounds, reports, forfeits, absences, penalties, reopening); league 2 goes through the registrations, decks
// and settings before the season, a late deck after the GP 1 reveal, a draft with a deck without its list, an
// interrupted race start and a late deck at GP 2. A tab still running the first version of the app (round robin, no
// forfeits): its GP and match documents, its corrections of a forfeited match and its GP results are refused.
// ?mutation=N weakens one guard of the rules in memory (MUTATIONS below): the suite must then fail, which shows
// that some check depends on that guard. The rules text comes from tests/rules/rules-text.js, which the script
// generates from firestore.rules.
import RULES_TEXT from './rules-text.js';
import { RTimestamp, compileRules } from './engine.js';
import { createRulesStore, writeKind } from './store.js';
import bundled from '../../data/cardpool.js';
import { createPool } from '../../js/logic/cards.js';
import { serializeDecklist } from '../../js/logic/decklist.js';
import { fingerprintDecklist } from '../../js/logic/hash.js';
import { allowedDecks } from '../../js/logic/draft.js';
import { forfeitOf } from '../../js/logic/results.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../js/logic/settings.js';
import { newGpDoc } from '../../js/logic/phases.js';
import { createApi } from '../../js/store/api.js';
import { createDemoAuth, createLocalDocStore, createMemoryStorage } from '../../js/store/docstore-local.js';
import { buildDemoDecklists, seedDemoLeague } from '../../js/store/demo-seed.js';
import { SERVER_TIME, arrayUnion, timestamp } from '../../js/store/sentinels.js';

const POOL = createPool(bundled);
const DECKS = buildDemoDecklists(POOL);

// Firestore's limits for security rules: document accesses (get/getAfter/exists) per operation and per batch or
// transaction, function call depth, expressions evaluated per request. engine.js only estimates the expression
// count, so the checker keeps a 25% margin under the 1,000 of Firestore.
const LIMITS = { opAccess: 10, requestAccess: 20, requestExprs: 1000, exprBudget: 750, depth: 20 };
// What api.js promises: match creates in batches of 4 (MATCH_BATCH), rule-checked deletes in batches of 19.
const MATCH_BATCH = 4;
const DELETE_BATCH = 19;

// Mutation testing: ?mutation=N applies the edits of MUTATIONS[N] ([label, [find, replace], ...]) to the rules;
// each `find` must occur exactly once. Every mutation must make the suite fail.
const MUTATIONS = [
  // ---------------------------------------------------------------- leagues and settings
  ['league updates by organizers', ['return isAdminIn(before)', 'return true']],
  [
    'adminUids changed by the owner only',
    ['(isUser(before.ownerUid) && after.adminUids is list && before.ownerUid in after.adminUids)', 'true'],
  ],
  [
    'league created with the creator only',
    ['&& d.adminUids is list && d.adminUids.size() == 1 && d.adminUids[0] == request.auth.uid', ''],
  ],
  ['league deleted by the owner', ['allow delete: if isUser(resource.data.ownerUid);', 'allow delete: if signedIn();']],
  ['settings: the match points a list', ['s.matchPoints is list && s.matchPoints.size() == 4', 's.matchPoints.size() == 4']],
  ['settings: four match points', ['s.matchPoints is list && s.matchPoints.size() == 4', 's.matchPoints is list']],
  ['settings: at least one round per GP', ['s.roundsPerGp is int && s.roundsPerGp >= 1', 's.roundsPerGp is int']],
  ['user document read', ['allow get: if isUser(uid);', 'allow get: if true;']],
  [
    'invite read by organizers',
    ["allow get: if docId == 'invite' && isAdminNow(lid);", "allow get: if docId == 'invite';"],
  ],
  ['join requests listing', ['allow list: if isAdminNow(lid);', 'allow list: if true;']],
  // ---------------------------------------------------------------- participants and self-join
  ['self-join: invite code', ['&& joinRequestAfter(lid, uid).code == inviteNow(lid).code', '']],
  [
    'participant rule: registrations open (also guarded by joinRequests)',
    ['&& league.registrationOpen == true\n        && joinRequestAfter', '&& joinRequestAfter'],
  ],
  [
    'self-join joinedGp',
    ["&& d.joinedGp == (current.status == 'development' ? league.currentGp : league.currentGp + 1)", ''],
  ],
  ['constructor self-join only before the reveal', ['&& (!d.isConstructor || !isRevealed(current))', '']],
  ['self update: name only', ["&& changesOnly(['displayName'])", '']],
  // ---------------------------------------------------------------- decks
  // Public deck documents hold nothing that reveals a hidden list (no Moxfield link).
  [
    'new deck: exactly the saveDeckMeta fields',
    [
      "hasExactly(d, ['ownerId', 'slot', 'name', 'active', 'submissions', 'createdAt'])",
      "d.keys().hasAll(['ownerId', 'slot', 'name', 'active', 'submissions', 'createdAt'])",
    ],
  ],
  ['deck slot bound', ['&& d.slot <= league.settings.decksPerConstructor', '']],
  ['decks only for constructors', ['&& participantNow(lid, d.ownerId).isConstructor == true;', ';']],
  // Late decks: after the GP 1 reveal a deck enters only by organizer decision.
  [
    'new deck by its owner only before the GP 1 reveal',
    ["(isUser(d.ownerId) && !isRevealed(gpNow(lid, '1')))", 'isUser(d.ownerId)'],
  ],
  [
    'new deck by its owner only (or an organizer)',
    ["(isUser(d.ownerId) && !isRevealed(gpNow(lid, '1')))", "!isRevealed(gpNow(lid, '1'))"],
  ],
  [
    'owner deck update: the name only (no link on the public deck)',
    ["&& changesOnly(['name'])", "&& changesOnly(['name', 'moxfieldUrl'])"],
  ],
  [
    'organizer deck update: no link on the public deck',
    ["changesOnly(['name', 'active', 'submissions'])", "changesOnly(['name', 'active', 'submissions', 'moxfieldUrl'])"],
  ],
  [
    'owner deck update: own decks only',
    ["return isUser(before.ownerId)\n        && changesOnly(['name'])", "return true\n        && changesOnly(['name'])"],
  ],
  ['owner deck update: still a constructor', ['&& participantNow(lid, before.ownerId).isConstructor == true', '']],
  ['deck name frozen at the GP 1 reveal', ["&& (after.name == before.name || !isRevealed(gpNow(lid, '1')))", '']],
  // ---------------------------------------------------------------- decklists and receipts
  ['lists closed at the reveal', ["return gp.status == 'development' && !isRevealed(gp);", "return gp.status == 'development';"]],
  ['lists hidden before the reveal', ['|| isRevealed(gpNow(lid, string(resource.data.gp)));', '|| true;']],
  ['lists only by the deck owner', ['|| (isUser(deck.ownerId)', '|| (true']],
  ['list ownerId of the deck', ['&& d.ownerId == deck.ownerId', '']],
  ['owner lists for the current GP only', ['&& d.gp == league.currentGp', '']],
  ['list submittedBy', ['&& d.submittedBy == request.auth.uid', '']],
  ['owner list from GP 2 on only for a deck with an earlier list', ['&& hasEarlierVersion(deck, string(d.gp))', '']],
  [
    // The receipt guard alone is redundant (the receipt needs the list written by the same request, which has
    // the same guard on the same deck), so no check can catch its removal alone: it is mutated with its twin.
    'the same guard on list and receipt together',
    ['&& hasEarlierVersion(deck, string(d.gp))', ''],
    ['&& hasEarlierVersion(before, gp)', ''],
  ],
  // A constructor who withdrew delivers no more lists (his decks race with the last one delivered).
  ['owner lists only while not withdrawn', ["\n            && participantNow(lid, deck.ownerId).get('active', true) == true", '']],
  [
    // The receipt guard is redundant in the same way (the list of the same request has it): mutated with its twin.
    'not withdrawn: the same guard on list and receipt together',
    ["\n            && participantNow(lid, deck.ownerId).get('active', true) == true", ''],
    ["\n        && participantNow(lid, before.ownerId).get('active', true) == true", ''],
  ],
  [
    'receipt matches the list of the same request',
    ["&& isWrittenNow(decklistAfter(lid, deckId + '_' + gp), entry.fingerprint)", ''],
  ],
  ['receipt of the current GP only', ['&& after.submissions.diff(before.submissions).affectedKeys().hasOnly([gp])', '']],
  // Decklists: the Moxfield link and the salt of the fingerprint are hidden with the list.
  ['list salt: 32 lower-case hex characters', ["&& d.salt is string && d.salt.matches('^[0-9a-f]{32}$')", '']],
  ['list link: a Moxfield deck link or empty', ['&& isMoxfieldUrl(d.moxfieldUrl)', '']],
  [
    'list link: normalized (no www.)',
    ["'^https://moxfield[.]com/decks/[A-Za-z0-9_-]+$'", "'^https://(www[.])?moxfield[.]com/decks/[A-Za-z0-9_-]+$'"],
  ],
  ['list link: at most 200 characters', ['(value.size() <= 200 && value.matches(', '(value.matches(']],
  [
    'list: exactly the saveDecklist fields',
    [
      "hasExactly(d, ['deckId', 'ownerId', 'gp', 'main', 'side', 'raw', 'moxfieldUrl', 'salt', 'fingerprint',",
      "d.keys().hasAll(['deckId', 'ownerId', 'gp', 'main', 'side', 'raw', 'moxfieldUrl', 'salt', 'fingerprint',",
    ],
  ],
  [
    'receipt: exactly its public fields (no salt, no link)',
    [
      "hasExactly(entry, ['fingerprint', 'at', 'changes', 'mainCount', 'sideCount', 'by'])",
      "entry.keys().hasAll(['fingerprint', 'at', 'changes', 'mainCount', 'sideCount', 'by'])",
    ],
  ],
  // ---------------------------------------------------------------- GPs
  [
    'new GP: exactly the newGpDoc fields',
    [
      "hasExactly(d, ['number', 'status', 'date', 'revealAt', 'draftOrder', 'dice', 'orderMethod',",
      "d.keys().hasAll(['number', 'status', 'date', 'revealAt', 'draftOrder', 'dice', 'orderMethod',",
    ],
  ],
  ['new GP: an id of 1 to 3 digits', ["return n.matches('^[1-9][0-9]{0,2}$')", 'return true']],
  ['new GP: the number of its id', ['&& d.number == int(n)', '']],
  ['new GP: in development', ["&& d.status == 'development'\n        && d.revealAt == null", '&& d.revealAt == null']],
  ['new GP: lists not revealed', ["&& d.status == 'development'\n        && d.revealAt == null", "&& d.status == 'development'"]],
  ['new GP: no draft order yet', ['&& d.draftOrder is list && d.draftOrder.size() == 0', '']],
  ['new GP: no decks in the draft yet', ['&& d.draftDecks is list && d.draftDecks.size() == 0', '']],
  ['new GP: no decks driven yet', ['&& d.driven is map && d.driven.size() == 0', '']],
  ['new GP: no picks yet', ['&& d.picks is list && d.picks.size() == 0', '']],
  ['new GP: no picked decks yet', ['&& d.pickedDeckIds is list && d.pickedDeckIds.size() == 0', '']],
  ['new GP: no byes yet', ['&& d.byes is map && d.byes.size() == 0', '']],
  ['new GP: nobody absent yet', ['&& d.absent is list && d.absent.size() == 0', '']],
  ['new GP: no pilots yet', ['&& d.pilots is list && d.pilots.size() == 0', '']],
  ['new GP: no decks assigned yet', ['&& d.deckByPilot is map && d.deckByPilot.size() == 0', '']],
  ['new GP: no penalties yet', ['&& d.penalties is list && d.penalties.size() == 0', '']],
  ['new GP: no results yet', ['&& d.final == null;', ';']],
  ['GP update: the number never changes', ['return after.number == resource.data.number', 'return true']],
  ['GP update: a known status', ["after.status in ['development', 'draft', 'racing', 'completed']", 'after.status is string']],
  ['GP revealAt: a Timestamp or null', ["&& (after.get('revealAt', null) == null || after.revealAt is timestamp)", '']],
  [
    "GP results in the new shape (not the previous app's { pointsTable, rows })",
    ["\n        && (after.get('final', null) == null || after.final.get('pilots', null) is list)", ''],
  ],
  // ---------------------------------------------------------------- draft picks
  ['GP updates by organizers (else only own picks)', ['(isAdminAfter(lid) && isAdminGpUpdate()) ||', '(signedIn() && isAdminGpUpdate()) ||']],
  ['own pick: only while the GP is in draft', ["return before.status == 'draft'\n        && changesOnly(['picks', 'pickedDeckIds'])", "return true\n        && changesOnly(['picks', 'pickedDeckIds'])"]],
  ['own pick: picks and pickedDeckIds only', ["&& changesOnly(['picks', 'pickedDeckIds'])\n        && turn", '&& turn']],
  ['own pick: in their turn', ['&& before.draftOrder[turn] == request.auth.uid', '']],
  ['own pick: exactly one pick appended', ['&& after.picks == before.picks.concat([pick])', '']],
  ['own pick: pickedDeckIds follows the picks', ['&& after.pickedDeckIds == before.pickedDeckIds.concat([pick.deckId])', '']],
  ['own pick: exactly the makePick fields', ["&& hasExactly(pick, ['pid', 'deckId', 'at', 'by'])", '']],
  ['own pick: for themselves', ['&& pick.pid == request.auth.uid', '']],
  ['own pick: by themselves', ['&& pick.by == request.auth.uid', '']],
  ['own pick: a numeric time', ['&& pick.at is number', '']],
  ['own pick: a deck still free', ['&& pick.deckId in free\n', '\n']],
  ['own pick: not a deck driven in an earlier GP', ['&& (pick.deckId in fresh || fresh.size() == 0)', '']],
  ['own pick: a driven deck when every free deck was driven', ['(pick.deckId in fresh || fresh.size() == 0)', '(pick.deckId in fresh)']],
  // ---------------------------------------------------------------- matches
  [
    'matches created by organizers',
    [
      'allow create: if isAdminAfter(lid) && isNewMatch(mid, request.resource.data);',
      'allow create: if isNewMatch(mid, request.resource.data);',
    ],
  ],
  [
    'new match: exactly the startRace fields',
    [
      "hasExactly(d, ['gp', 'round', 'table', 'p1', 'p2', 'd1', 'd2', 'g1', 'g2', 'status', 'reports',",
      "d.keys().hasAll(['gp', 'round', 'table', 'p1', 'p2', 'd1', 'd2', 'g1', 'g2', 'status', 'reports',",
    ],
  ],
  ['new match: the deck of p1', ['&& d.d1 is string && d.d2 is string', '&& d.d2 is string']],
  ['new match: the deck of p2', ['&& d.d1 is string && d.d2 is string', '&& d.d1 is string']],
  ['new match: no forfeit', ['&& d.adminResult == null\n        && d.forfeit == null;', '&& d.adminResult == null;']],
  [
    'organizer match update: players and decks never change',
    [
      "'forfeit', 'confirmedAt', 'updatedAt',\n          'updatedBy'])",
      "'forfeit', 'confirmedAt', 'updatedAt',\n          'updatedBy', 'p1', 'p2', 'd1', 'd2'])",
    ],
  ],
  ['forfeit: players of the match only', ['\n            && after.forfeit.hasOnly([resource.data.p1, resource.data.p2])', '']],
  ['forfeit: at least one player', ['after.forfeit.size() >= 1 && ', '']],
  ['forfeit: at most two players', [' && after.forfeit.size() <= 2', '']],
  // A forfeit kept by an organizer write is recorded: the previous app's result and clear leave it in place.
  [
    'a kept forfeit is recorded',
    [
      "\n        && (resource.data.get('forfeit', null) == null || after.get('forfeit', null) == null\n" +
        "          || (after.status == 'confirmed'\n" +
        "            && (after.get('adminResult', null) == null || after.adminResult.get('forfeit', null) == after.forfeit)))",
      '',
    ],
  ],
  [
    'a kept forfeit: a confirmed result',
    [
      "|| (after.status == 'confirmed'\n            && (after.get('adminResult', null) == null",
      "|| (true\n            && (after.get('adminResult', null) == null",
    ],
  ],
  ['a kept forfeit: the organizer result names it', ["after.adminResult.get('forfeit', null) == after.forfeit", 'true']],
  ['no player report on a forfeit', ["&& before.get('forfeit', null) == null", '']],
  [
    'player report: never the forfeit',
    [
      "changesOnly(['reports', 'g1', 'g2', 'status', 'confirmedAt', 'updatedAt', 'updatedBy'])",
      "changesOnly(['reports', 'g1', 'g2', 'status', 'confirmedAt', 'updatedAt', 'updatedBy', 'forfeit'])",
    ],
  ],
  ['report state machine', ['&& isReportOutcome(before, after, mine, after.reports.get(opponent, null))', '']],
  ['only own report key', ['&& after.reports.diff(before.reports).affectedKeys().hasOnly([me])', '']],
  ['report by', ['&& mine.by == me', '']],
  ['report updatedBy', ['&& after.updatedBy == me', '']],
  ['reports only while racing', ["&& gpNow(lid, string(before.gp)).status == 'racing'", '']],
];

const MUTATION_PARAM = new URLSearchParams(location.search).get('mutation');
const MUTATION = MUTATION_PARAM === null || MUTATION_PARAM === '' ? -1 : Number(MUTATION_PARAM);
// Line endings depend on the checkout (Windows: CRLF); the mutations are written with '\n'.
const RULES = RULES_TEXT.replace(/\r\n?/g, '\n');
let RULES_SOURCE = RULES;
let mutationProblem = null;
if (MUTATION !== -1) {
  const entry = Number.isInteger(MUTATION) && MUTATION >= 0 ? MUTATIONS[MUTATION] : undefined;
  if (!entry) mutationProblem = `no mutation ${MUTATION_PARAM} (0 to ${MUTATIONS.length - 1})`;
  else {
    for (const [find, replace] of entry.slice(1)) {
      const count = RULES_SOURCE.split(find).length - 1;
      if (count !== 1) {
        mutationProblem = `found ${count} times in the rules (must be once): ${find}`;
        break;
      }
      RULES_SOURCE = RULES_SOURCE.replace(find, () => replace);
    }
  }
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BASICS = new Set(['Plains', 'Island', 'Swamp', 'Mountain', 'Forest']);


const lines = [];
let passed = 0;
let failed = 0;
let currentStep = '';
let showStep = () => {};

function record(ok, name, detail) {
  if (ok) passed += 1;
  else failed += 1;
  lines.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `\n    ${String(detail).replace(/\n/g, '\n    ')}` : ''}`);
}

async function step(name, fn) {
  const outer = currentStep;
  currentStep = name;
  showStep(name);
  try {
    await fn();
    record(true, name);
  } catch (e) {
    record(false, name, (e && (e.stack || e.message)) || String(e));
  } finally {
    currentStep = outer;
    showStep(outer);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message || 'assertion failed');
}

async function expectDenied(name, fn) {
  await step(`DENY ${name}`, async () => {
    let error = null;
    try {
      await fn();
    } catch (e) {
      error = e;
    }
    if (!error) throw new Error('ALLOWED, expected a rules denial');
    if (!(error.code === 'permission-denied' && error.rules)) {
      throw new Error(`expected a rules denial, got ${error.code}: ${error.message}`);
    }
  });
}

/** api.js must refuse with `code` before any request reaches the rules; `inspect(error)` checks the details. */
async function expectApiError(name, code, fn, inspect) {
  await step(`API refuses ${name}`, async () => {
    let error = null;
    try {
      await fn();
    } catch (e) {
      error = e;
    }
    assert(error, 'no error');
    assert(error.code === code, `expected ${code}, got ${error.code}: ${error.message}`);
    assert(!error.rules, `the rules answered first: ${error.message}`);
    if (inspect) inspect(error);
  });
}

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

/** Sorted keys of a document, comma separated. */
const keysOf = (doc) => Object.keys(doc).sort().join(',');

/** JSON with the map keys sorted: compares documents whatever the order of their fields. */
function canon(value) {
  const sortKeys = (v) => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sortKeys(value));
}

const P = {
  user: (u) => `users/${u}`,
  league: (l) => `leagues/${l}`,
  invite: (l) => `leagues/${l}/private/invite`,

  joinRequests: (l) => `leagues/${l}/joinRequests`,
  joinRequest: (l, u) => `leagues/${l}/joinRequests/${u}`,
  participant: (l, p) => `leagues/${l}/participants/${p}`,
  deck: (l, d) => `leagues/${l}/decks/${d}`,
  decklists: (l) => `leagues/${l}/decklists`,
  decklist: (l, d, g) => `leagues/${l}/decklists/${d}_${g}`,
  gp: (l, n) => `leagues/${l}/gps/${n}`,
  matches: (l) => `leagues/${l}/matches`,
  match: (l, m) => `leagues/${l}/matches/${m}`,
};

function makeEnv() {
  const clock = { t: Date.UTC(2026, 0, 10, 18, 0, 0) };
  const now = () => clock.t;
  const storage = createMemoryStorage();
  const session = createMemoryStorage();
  const base = createLocalDocStore({ storage, now, listenStorageEvents: false });
  const auth = createDemoAuth({ storage, session });
  const rules = compileRules(RULES_SOURCE);
  const db = createRulesStore({
    base,
    auth,
    now,
    rules,
    beforeCommit: () => {
      clock.t += 1;
    },
  });
  // randomSalt: the default generateSalt (crypto.getRandomValues), so the real salts meet the rules.
  const api = createApi({ db, auth, mode: 'firebase', getPool: async () => POOL, now, rng: seeded(11) });
  const users = {};
  const env = {
    clock,
    now,
    base,
    auth,
    rules,
    db,
    api,
    users,
    as(name) {
      const found = users[name] || auth.demoUsers().find((u) => u.displayName === name);
      if (found) {
        users[name] = found;
        auth.demoSwitch(found.uid);
      } else {
        users[name] = auth.demoCreateUser(name);
      }
      db.setLabel(name);
      return users[name].uid;
    },
    uid(name) {
      return users[name].uid;
    },
    nameOf(uid) {
      return Object.keys(users).find((n) => users[n].uid === uid);
    },
    async signOut() {
      await auth.signOut();
      db.setLabel('(signed out)');
    },
    tick(ms) {
      clock.t += ms;
    },
    async raw(path) {
      const doc = await base.getDoc(path);
      if (!doc) return null;
      const { id, ...rest } = doc;
      return rest;
    },
    /** Committed requests (store.js log) from index `from` on. */
    requestsSince(from) {
      return db.stats.requests.slice(from);
    },
    lastRequest() {
      return db.stats.requests[db.stats.requests.length - 1] || null;
    },
    /** revealAt of a GP as the rules see it: ms of a Timestamp, or null; anything else fails. */
    revealAt(l, n) {
      const gp = db.typedDoc(P.gp(l, n));
      assert(gp, `no GP ${n}`);
      const v = gp.revealAt;
      if (v === null || v === undefined) return null;
      assert(v instanceof RTimestamp, `revealAt of GP ${n} is not a Timestamp: ${JSON.stringify(v)}`);
      return v.ms;
    },
  };
  showStep = (name) => db.setStep(name);
  return env;
}

/** The demo deck with `k` basic lands swapped for the other colour's basic (k changes, still legal). */
function changedText(deck, k) {
  const main = deck.main.map((e) => ({ ...e }));
  const basics = main.filter((e) => BASICS.has(e.name));
  assert(basics.length >= 2, 'deck without two basic types');
  basics[0].qty -= k;
  basics[1].qty += k;
  return serializeDecklist({ main, side: deck.side });
}

const SALT = '0123456789abcdef0123456789abcdef';

/** A decklist document in the saveDecklist shape; `extra` overrides fields (the fingerprint follows the salt). */
async function listData(deckId, ownerId, gp, by, deck, extra = {}) {
  const salt = extra.salt === undefined ? SALT : extra.salt;
  return {
    deckId,
    ownerId,
    gp,
    main: deck.main,
    side: deck.side,
    raw: deck.text,
    moxfieldUrl: '',
    salt,
    fingerprint: await fingerprintDecklist(deck, typeof salt === 'string' ? salt : ''),
    submittedBy: by,
    submittedAt: SERVER_TIME,
    ...extra,
  };
}

function receipt(fingerprint, by, extra = {}) {
  return { fingerprint, at: SERVER_TIME, changes: 0, mainCount: 60, sideCount: 15, by, ...extra };
}

function deckData(ownerId, slot, extra = {}) {
  return {
    ownerId,
    slot,
    name: `Mazzo ${ownerId.slice(-5)} ${slot}`,
    active: true,
    submissions: {},
    createdAt: SERVER_TIME,
    ...extra,
  };
}

/** List + receipt written directly as saveDecklist does (one batch). */
async function writeListAndReceipt(db, l, deckId, ownerId, gp, by, deck, extra = {}, receiptExtra = {}) {
  const data = await listData(deckId, ownerId, gp, by, deck, extra);
  await db.batch([
    { type: 'set', path: P.decklist(l, deckId, gp), data },
    { type: 'update', path: P.deck(l, deckId), data: { [`submissions.${gp}`]: receipt(data.fingerprint, by, receiptExtra) } },
  ]);
  return data;
}

/** A match in the writeRound shape (a Swiss pairing + no result, no forfeit); `extra` overrides fields. */
function newMatchData(m, extra = {}) {
  return {
    gp: m.gp,
    round: m.round,
    table: m.table,
    p1: m.p1,
    p2: m.p2,
    d1: m.d1,
    d2: m.d2,
    g1: null,
    g2: null,
    status: 'pending',
    reports: {},
    adminResult: null,
    forfeit: null,
    confirmedAt: null,
    updatedAt: null,
    updatedBy: null,
    ...extra,
  };
}

/** Settings as the first version of the app stored them (observed on the live championship). */
function prevSettings(extra = {}) {
  return {
    gpCount: 4,
    decksPerConstructor: 2,
    minMain: 60,
    maxSide: 15,
    maxCopies: 4,
    maxChanges: 5,
    sets: ['dsk', 'dft', 'eoe'],
    pointsByPilots: { 3: [10, 6, 3], 4: [10, 6, 3, 1], 5: [10, 6, 3, 1, 0] },
    ...extra,
  };
}

/** A GP document as the first version of the app created it (round robin: no draftDecks, driven, byes, absent). */
function prevGpDoc(n) {
  const { draftDecks, driven, byes, absent, ...rest } = newGpDoc(n);
  return { ...rest, tiebreaks: [] };
}

/**
 * The requests of a startRace or pairNextRound: deletes of the stale matches of GP n (batches of at most 19), then the matches
 * (batches of at most 4, `count` of them), then the GP update on its own, last.
 */
function checkRaceRequests(reqs, l, n, count, staleDeletes = 0) {
  const describe = () =>
    reqs.map((r) => r.ops.map((op) => `${op.method} ${op.path.split('/').pop()}`).join(', ')).join(' | ');
  assert(reqs.length > 0, 'no request');
  const last = reqs[reqs.length - 1];
  assert(
    last.ops.length === 1 && last.ops[0].method === 'update' && last.ops[0].path === P.gp(l, n),
    `the GP is not written last, on its own: ${describe()}`
  );
  const before = reqs.slice(0, -1);
  assert(
    before.every((r) => r.ops.every((op) => op.path.startsWith(`${P.matches(l)}/`))),
    `only matches before the GP: ${describe()}`
  );
  const deletes = before.filter((r) => r.ops.every((op) => op.method === 'delete'));
  const writes = before.filter((r) => r.ops.every((op) => op.method !== 'delete'));
  assert(deletes.length + writes.length === before.length, `a batch mixes deletes and match writes: ${describe()}`);
  const sequence = before.map((r) => (deletes.includes(r) ? 'd' : 'w')).join('');
  assert(/^d*w*$/.test(sequence), `deletes after match writes: ${describe()}`);
  assert(deletes.every((r) => r.ops.length <= DELETE_BATCH), `delete batch over ${DELETE_BATCH}: ${describe()}`);
  assert(writes.every((r) => r.ops.length <= MATCH_BATCH), `match batch over ${MATCH_BATCH}: ${describe()}`);
  const written = writes.flatMap((r) => r.ops);
  assert(
    written.length === count && new Set(written.map((op) => op.path)).size === count,
    `${written.length} match writes, expected ${count}`
  );
  const deleted = deletes.flatMap((r) => r.ops).length;
  assert(deleted === staleDeletes, `${deleted} stale matches deleted, expected ${staleDeletes}`);
}

async function main() {
  // A mutation that cannot be applied, or that breaks the rules themselves, proves nothing: it is reported as
  // NOT APPLICABLE (a failure the script does not count as caught).
  const notApplicable = (why) => record(false, `MUTATION ${MUTATION_PARAM} NOT APPLICABLE: ${why}`);
  if (mutationProblem) {
    notApplicable(mutationProblem);
    finish(null);
    return;
  }
  let env = null;
  try {
    env = makeEnv();
  } catch (e) {
    if (MUTATION !== -1) notApplicable(`the mutated rules do not compile: ${e.message}`);
    else record(false, 'the rules compile', (e && (e.stack || e.message)) || String(e));
    finish(null);
    return;
  }
  const { api, db } = env;
  if (MUTATION !== -1 && env.rules.staticReport.problems.length > 0) {
    notApplicable(`the mutated rules fail the static checks: ${env.rules.staticReport.problems.join('; ')}`);
    finish(env);
    return;
  }

  await step('rules parse; static checks (names, arity, lets <= 10, params <= 7, no recursion)', async () => {
    assert(env.rules.version === '2', 'rules_version');
    const report = env.rules.staticReport;
    assert(report.problems.length === 0, report.problems.join('\n'));
    const allows = env.rules.allows.length;
    lines.push(`    info: ${report.functions} functions, ${allows} allow statements, max static call depth ${report.maxDepth}`);
  });

  /** The matches of GP n of a league (public read), by id. */
  const gpMatches = async (l, n) =>
    (await db.getCollection(P.matches(l))).filter((m) => Number(m.gp) === n).sort((a, b) => (a.id < b.id ? -1 : 1));

  /** First delivery of watchLeague (then unsubscribed). */
  const watchOnce = (l) =>
    new Promise((resolve, reject) => {
      const stop = api.watchLeague(l, (d, e) => {
        stop();
        if (e) reject(e);
        else resolve(d);
      });
    });

  /**
   * Right after startRace(n): the GP is racing with the pilots of the draft order and the decks they picked, and
   * its matches are round 1 only: every pilot (but the bye) once, with the deck they picked, no result, no forfeit.
   */
  async function checkRaceState(l, n) {
    const gp = await env.raw(P.gp(l, n));
    assert(gp.status === 'racing', `GP ${n} is ${gp.status}`);
    assert(canon(gp.pilots) === canon(gp.draftOrder), 'pilots of the GP');
    const picked = Object.fromEntries(gp.picks.map((p) => [p.pid, p.deckId]));
    assert(canon(gp.deckByPilot) === canon(picked), 'decks of the GP');
    assert(canon(gp.absent) === '[]', 'absent pilots at the start');
    const stored = await gpMatches(l, n);
    const seated = stored.flatMap((m) => [m.p1, m.p2]);
    const bye = gp.byes['1'] || null;
    assert(stored.every((m) => m.round === 1), 'matches of other rounds');
    assert(canon([...seated, ...(bye ? [bye] : [])].sort()) === canon([...gp.pilots].sort()), `round 1 seats ${seated}`);
    assert((bye !== null) === (gp.pilots.length % 2 === 1), `bye ${bye}`);
    const fresh = stored.every(
      (m) =>
        m.d1 === gp.deckByPilot[m.p1] && m.d2 === gp.deckByPilot[m.p2] && m.status === 'pending' && m.g1 === null &&
        m.g2 === null && m.forfeit === null && m.adminResult === null
    );
    assert(fresh, 'a new match has another deck, a result or a forfeit');
  }

  // ============================================================================ league 1: the seeded season
  let lid = null;
  await step('seedDemoLeague midseason (create, invite, 5 joins, 8 decks + lists, reveal, GP 1 drafted and raced with a forfeit, completeGp)', async () => {
    lid = await seedDemoLeague({ api, auth: env.auth, pool: POOL, stage: 'midseason' });
  });
  if (!lid) {
    finish(env);
    return;
  }
  for (const u of env.auth.demoUsers()) env.users[u.displayName] = u;
  const anna = env.uid('Anna');
  const bruno = env.uid('Bruno');
  const carla = env.uid('Carla');
  const dario = env.uid('Dario');
  const elena = env.uid('Elena');
  const fabio = env.uid('Fabio');
  const allDecks = [anna, bruno, carla, dario].flatMap((p) => [`${p}_1`, `${p}_2`]);
  const mallory = env.as('Mallory');
  const nico = env.as('Nico');

  // ---------------------------------------------------------------- public reads
  await step('signed-out: getLeague, watchLeague (league, participants, decks, gps, matches)', async () => {
    await env.signOut();
    const league = await api.getLeague(lid);
    assert(league && league.currentGp === 2, 'league');
    assert(league.settings.matchPoints.join() === '3,2,1,0' && league.settings.roundsPerGp === 3, 'settings');
    const data = await watchOnce(lid);
    assert(data && data.gps.length === 2 && data.matches.length === 9 && data.decks.length === 8, 'watch data');
    assert(data.decks.every((d) => !('moxfieldUrl' in d)), 'a public deck carries a Moxfield link');
    assert(
      data.matches.every((m) => typeof m.d1 === 'string' && typeof m.d2 === 'string' && 'forfeit' in m),
      'a match without decks or forfeit field'
    );
    assert(data.matches.filter((m) => forfeitOf(m).length === 1).length === 1, 'the forfeit of GP 1');
  });
  await step('listMyLeagues (Bruno)', async () => {
    env.as('Bruno');
    const list = await api.listMyLeagues();
    assert(list.some((x) => x.id === lid && !x.isAdmin), 'Bruno list');
  });
  await expectDenied('signed-out lists every league', async () => {
    await env.signOut();
    await db.getCollection('leagues');
  });
  await expectDenied('user reads another user document', async () => {
    env.as('Mallory');
    await db.getDoc(P.user(anna));
  });
  await expectDenied('user writes another user document', async () => {
    env.as('Mallory');
    await db.setDoc(P.user(anna), { leagues: [] }, { merge: true });
  });
  await expectDenied('user deletes own user document (api.js never does)', async () => {
    env.as('Mallory');
    await db.deleteDoc(P.user(mallory));
  });

  // ---------------------------------------------------------------- invite and league document
  let code = null;
  await step('organizer reads and regenerates the invite code', async () => {
    env.as('Anna');
    const first = await api.getInviteCode(lid);
    code = await api.regenerateInviteCode(lid);
    assert(/^[A-Z0-9]{10}$/.test(code) && code !== first, 'code');
  });
  await expectDenied('player reads the invite', async () => {
    env.as('Bruno');
    await db.getDoc(P.invite(lid));
  });
  await expectDenied('signed-out reads the invite', async () => {
    await env.signOut();
    await db.getDoc(P.invite(lid));
  });
  await expectDenied('player writes the invite', async () => {
    env.as('Bruno');
    await db.setDoc(P.invite(lid), { code: 'ABCDEFGHJK' });
  });
  await expectDenied('organizer writes another private document', async () => {
    env.as('Anna');
    await db.setDoc(`leagues/${lid}/private/other`, { code: 'ABCDEFGHJK' });
  });
  await expectDenied('non-member renames the league', async () => {
    env.as('Mallory');
    await db.updateDoc(P.league(lid), { name: 'Hacked' });
  });
  await expectDenied('player changes currentGp', async () => {
    env.as('Bruno');
    await db.updateDoc(P.league(lid), { currentGp: 3 });
  });
  await expectDenied('player changes settings', async () => {
    env.as('Bruno');
    await db.updateDoc(P.league(lid), { settings: normalizeSettings({ maxChanges: 50 }) });
  });
  await expectDenied('player makes himself organizer', async () => {
    env.as('Bruno');
    await db.updateDoc(P.league(lid), { adminUids: [anna, bruno] });
  });
  await expectDenied('non-member overwrites the league with set()', async () => {
    env.as('Mallory');
    const league = await env.raw(P.league(lid));
    await db.setDoc(P.league(lid), { ...league, ownerUid: mallory, adminUids: [mallory], createdAt: SERVER_TIME });
  });
  await expectDenied('player deletes the league', async () => {
    env.as('Bruno');
    await db.deleteDoc(P.league(lid));
  });

  const newLeague = (uid, extra = {}) => ({
    name: 'Lega di Mallory',
    ownerUid: uid,
    adminUids: [uid],
    createdAt: SERVER_TIME,
    status: 'active',
    registrationOpen: true,
    currentGp: 1,
    settings: normalizeSettings({}),
    ...extra,
  });
  await step('ALLOW create a league with exactly the createLeague shape (match points in the settings)', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague1', newLeague(mallory));
    const stored = await env.raw('leagues/malloryLeague1');
    assert(keysOf(stored.settings) === keysOf(DEFAULT_SETTINGS) && !('pointsByPilots' in stored.settings), keysOf(stored.settings));
  });
  await expectDenied('create a league with another organizer', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague2', newLeague(mallory, { adminUids: [mallory, anna] }));
  });
  await expectDenied('create a league owned by someone else', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague3', newLeague(mallory, { ownerUid: anna, adminUids: [anna] }));
  });
  await expectDenied('create a league at GP 2', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague4', newLeague(mallory, { currentGp: 2 }));
  });
  await expectDenied('create a finished league', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague5', newLeague(mallory, { status: 'finished' }));
  });
  await expectDenied('create a league with a client createdAt', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague6', newLeague(mallory, { createdAt: env.now() }));
  });
  await expectDenied('create a league with an extra field', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague7', newLeague(mallory, { extra: true }));
  });
  await expectDenied('create a league with a 61-character name', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague8', newLeague(mallory, { name: 'x'.repeat(61) }));
  });
  await expectDenied('create a league with three match points', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague9', newLeague(mallory, { settings: { ...normalizeSettings({}), matchPoints: [3, 2, 1] } }));
  });
  await expectDenied('create a league with the match points as text', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague9', newLeague(mallory, { settings: { ...normalizeSettings({}), matchPoints: '3210' } }));
  });
  await expectDenied('signed-out creates a league', async () => {
    await env.signOut();
    await db.setDoc('leagues/malloryLeague9', newLeague(mallory));
  });
  await expectDenied('create GP 1 under a league that does not exist', async () => {
    env.as('Mallory');
    await db.setDoc(P.gp('noSuchLeague', 1), newGpDoc(1));
  });

  // ---------------------------------------------------------------- join requests and self-join
  await expectDenied('player lists the join requests', async () => {
    env.as('Bruno');
    await db.getCollection(P.joinRequests(lid));
  });
  await expectDenied('player reads another join request', async () => {
    env.as('Bruno');
    await db.getDoc(P.joinRequest(lid, carla));
  });
  await step('player reads own join request; organizer lists them', async () => {
    env.as('Carla');
    assert(await db.getDoc(P.joinRequest(lid, carla)), 'own request');
    env.as('Anna');
    assert((await db.getCollection(P.joinRequests(lid))).length === 5, 'list');
  });
  await expectDenied('join request written for another user', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, carla), { code, at: SERVER_TIME });
  });
  /**
   * A self-join written directly (join request + participant, + users/{uid} with `withUser`), as joinLeague (also
   * the previous app's) does; each field can be forged.
   */
  const joinBatch = (options) => {
    const { who = nico, name = 'Nico', c = code, joinedGp = 2, isConstructor = false, managed = false } = options;
    const { pid = who, uidField = pid, withRequest = true, withUser = false, l = lid } = options;
    const ops = [];
    if (withRequest) ops.push({ type: 'set', path: P.joinRequest(l, who), data: { code: c, at: SERVER_TIME } });
    ops.push({
      type: 'set',
      path: P.participant(l, pid),
      data: { uid: uidField, displayName: name, isConstructor, active: true, managed, joinedAt: SERVER_TIME, joinedGp },
    });
    if (withUser) {
      ops.push({ type: 'set', path: P.user(who), data: { displayName: name, leagues: arrayUnion(l) }, merge: true });
    }
    return db.batch(ops);
  };
  await step('Elena joins again: refused, league re-added to users/{uid}', async () => {
    env.as('Elena');
    await db.setDoc(P.user(elena), { leagues: [] }, { merge: true });
    let error = null;
    try {
      await api.joinLeague(lid, code);
    } catch (e) {
      error = e;
    }
    assert(error && error.code === 'failed-precondition', error && error.message);
    assert((await env.raw(P.user(elena))).leagues.includes(lid), 'league re-added');
  });
  await expectDenied('a participant re-joins over the existing document (same name)', async () => {
    env.as('Elena');
    await joinBatch({ who: elena, name: 'Elena' });
  });

  await expectDenied('join request with a 65-character code', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, nico), { code: 'A'.repeat(65), at: SERVER_TIME });
  });
  await expectDenied('join request with an extra field', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, nico), { code, at: SERVER_TIME, isAdmin: true });
  });
  await expectDenied('user document with an extra field', async () => {
    env.as('Nico');
    await db.setDoc(P.user(nico), { leagues: [lid], isAdmin: true }, { merge: true });
  });
  await step('ALLOW user document written as createLeague/joinLeague do (merge, arrayUnion)', async () => {
    env.as('Nico');
    await db.setDoc(P.user(nico), { displayName: 'Nico', leagues: [] }, { merge: true });
  });
  await step('ALLOW a user writes only his join request (right code) while registrations are open', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, nico), { code, at: SERVER_TIME });
  });
  await step('organizer renames the league and closes the registrations (API)', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { name: 'Campionato rinominato', registrationOpen: false });
  });

  // ---------------------------------------------------------------- participants
  await expectDenied('player turns himself into a pilot-only participant', async () => {
    env.as('Bruno');
    await db.updateDoc(P.participant(lid, bruno), { isConstructor: false });
  });
  await expectDenied('player withdraws himself', async () => {
    env.as('Bruno');
    await db.updateDoc(P.participant(lid, bruno), { active: false });
  });
  await expectDenied('player changes his joinedGp', async () => {
    env.as('Bruno');
    await db.updateDoc(P.participant(lid, bruno), { joinedGp: 3 });
  });
  await expectDenied('player renames another participant', async () => {
    env.as('Bruno');
    await db.updateDoc(P.participant(lid, carla), { displayName: 'Carla?' });
  });
  await expectDenied('player renames himself with 41 characters', async () => {
    env.as('Bruno');
    await db.updateDoc(P.participant(lid, bruno), { displayName: 'x'.repeat(41) });
  });
  await expectDenied('player deletes a participant', async () => {
    env.as('Bruno');
    await db.deleteDoc(P.participant(lid, carla));
  });
  await expectDenied('player creates a managed participant', async () => {
    env.as('Bruno');
    await db.setDoc(P.participant(lid, 'm_fake1'), {
      uid: null,
      displayName: 'Finto',
      isConstructor: false,
      active: true,
      managed: true,
      joinedAt: SERVER_TIME,
      joinedGp: 2,
    });
  });
  await expectDenied('organizer adds another real account as participant', async () => {
    env.as('Anna');
    await db.setDoc(P.participant(lid, nico), {
      uid: nico,
      displayName: 'Nico',
      isConstructor: false,
      active: true,
      managed: false,
      joinedAt: SERVER_TIME,
      joinedGp: 2,
    });
  });
  await step('player renames himself (API)', async () => {
    env.as('Carla');
    await api.updateParticipant(lid, carla, { displayName: 'Carla B.' });
  });
  await step('organizer deactivates and reactivates a pilot, changes joinedGp and the name (API)', async () => {
    env.as('Anna');
    await api.updateParticipant(lid, fabio, { active: false });
    await api.updateParticipant(lid, fabio, { active: true, joinedGp: 1, displayName: 'Fabio R.' });
  });
  await expectApiError('a pilot made constructor after the GP 1 reveal', 'failed-precondition', async () => {
    env.as('Anna');
    await api.updateParticipant(lid, elena, { isConstructor: true });
  });

  // ---------------------------------------------------------------- deck meta after the GP 1 reveal
  // (attacks on deck creation run in league 2 before its reveal, where only the attacked guard refuses them)
  await expectDenied('owner renames his deck after the GP 1 reveal', async () => {
    env.as('Bruno');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { name: 'Nuovo nome' });
  });
  await expectApiError('owner renames his deck after the GP 1 reveal', 'failed-precondition', async () => {
    env.as('Bruno');
    await api.saveDeckMeta(lid, { ownerId: bruno, slot: 1, name: 'Nuovo nome' });
  });
  await step('saveDeckMeta ignores a Moxfield link: nothing written, no link on the public deck (API)', async () => {
    env.as('Bruno');
    const from = db.stats.requests.length;
    const id = await api.saveDeckMeta(lid, { ownerId: bruno, slot: 1, moxfieldUrl: 'https://www.moxfield.com/decks/AbC_12-x?x=1' });
    assert(id === `${bruno}_1`, id);
    assert(db.stats.requests.length === from, 'an unchanged deck was written');
    assert(!('moxfieldUrl' in (await env.raw(P.deck(lid, `${bruno}_1`)))), 'link stored on the deck');
  });
  await expectDenied('owner puts a valid Moxfield link on the public deck', async () => {
    env.as('Bruno');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { moxfieldUrl: 'https://moxfield.com/decks/abc' });
  });
  await expectDenied('organizer puts a Moxfield link on a public deck', async () => {
    env.as('Anna');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { moxfieldUrl: 'https://moxfield.com/decks/abc' });
  });
  await expectDenied('owner withdraws his deck', async () => {
    env.as('Bruno');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { active: false });
  });
  await expectDenied('owner gives his deck to someone else', async () => {
    env.as('Bruno');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { ownerId: carla });
  });
  await expectDenied('owner deletes his deck', async () => {
    env.as('Bruno');
    await db.deleteDoc(P.deck(lid, `${bruno}_2`));
  });
  await step('organizer withdraws a deck and puts it back in (API)', async () => {
    env.as('Anna');
    await api.setDeckActive(lid, `${dario}_2`, false);
    await api.setDeckActive(lid, `${dario}_2`, true);
  });

  // ---------------------------------------------------------------- GP 2 lists (development, not revealed)
  await step('Carla submits a GP 2 list with 1 change, then resubmits with 2 (API)', async () => {
    env.as('Carla');
    const first = await api.saveDecklist(lid, { deckId: `${carla}_1`, text: changedText(DECKS[4], 1) });
    assert(first.changes === 1, `changes ${first.changes}`);
    const second = await api.saveDecklist(lid, { deckId: `${carla}_1`, text: changedText(DECKS[4], 2) });
    assert(second.changes === 2, `changes ${second.changes}`);
  });
  await step('Dario resubmits his GP 1 list for GP 2 (0 changes, API)', async () => {
    env.as('Dario');
    const r = await api.saveDecklist(lid, { deckId: `${dario}_1`, text: DECKS[6].text });
    assert(r.changes === 0, `changes ${r.changes}`);
  });
  await step('organizer forces a list for Bruno deck 2 (API)', async () => {
    env.as('Anna');
    await api.saveDecklist(lid, { deckId: `${bruno}_2`, text: changedText(DECKS[3], 1) });
  });
  const brunoDeck = { main: DECKS[2].main, side: DECKS[2].side, text: DECKS[2].text };
  await step('ALLOW owner writes list + receipt directly in the saveDecklist shape', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck);
  });
  await expectDenied('list in the old shape (no salt, no link)', async () => {
    env.as('Bruno');
    const data = await listData(`${bruno}_1`, bruno, 2, bruno, brunoDeck);
    delete data.salt;
    delete data.moxfieldUrl;
    data.fingerprint = await fingerprintDecklist(brunoDeck);
    await db.batch([
      { type: 'set', path: P.decklist(lid, `${bruno}_1`, 2), data },
      { type: 'update', path: P.deck(lid, `${bruno}_1`), data: { 'submissions.2': receipt(data.fingerprint, bruno) } },
    ]);
  });
  await expectDenied('list without the salt (unsalted receipt)', async () => {
    env.as('Bruno');
    const data = await listData(`${bruno}_1`, bruno, 2, bruno, brunoDeck);
    delete data.salt;
    data.fingerprint = await fingerprintDecklist(brunoDeck);
    await db.batch([
      { type: 'set', path: P.decklist(lid, `${bruno}_1`, 2), data },
      { type: 'update', path: P.deck(lid, `${bruno}_1`), data: { 'submissions.2': receipt(data.fingerprint, bruno) } },
    ]);
  });
  await expectDenied('list with an empty salt', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { salt: '' });
  });
  await expectDenied('list with an upper-case salt', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { salt: 'ABCDEF0123456789ABCDEF0123456789' });
  });
  await expectDenied('list with a short salt', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { salt: 'abc' });
  });
  await expectDenied('list with a salt that is not a string', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { salt: 1234567890 });
  });
  await expectDenied('list without the moxfieldUrl field', async () => {
    env.as('Bruno');
    const data = await listData(`${bruno}_1`, bruno, 2, bruno, brunoDeck);
    delete data.moxfieldUrl;
    await db.setDoc(P.decklist(lid, `${bruno}_1`, 2), data);
  });
  await expectDenied('list with a link that is not Moxfield', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { moxfieldUrl: 'https://evil.example/decks/x' });
  });
  await expectDenied('list with a www.moxfield.com link (not normalized)', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { moxfieldUrl: 'https://www.moxfield.com/decks/Br-2' });
  });
  await expectDenied('list with a 207-character Moxfield link', async () => {
    env.as('Bruno');
    const long = `https://moxfield.com/decks/${'a'.repeat(180)}`;
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { moxfieldUrl: long });
  });
  await expectDenied('list with an extra field', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { public: true });
  });
  await expectDenied('receipt that carries the salt', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, {}, { salt: SALT });
  });
  await expectDenied('receipt that carries the Moxfield link', async () => {
    env.as('Bruno');
    const link = 'https://moxfield.com/decks/Br-2';
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { moxfieldUrl: link }, { moxfieldUrl: link });
  });
  await step('ALLOW owner writes list (with a Moxfield link) + receipt', async () => {
    env.as('Bruno');
    await writeListAndReceipt(db, lid, `${bruno}_1`, bruno, 2, bruno, brunoDeck, { moxfieldUrl: 'https://moxfield.com/decks/Br-2' });
  });
  await step('saveDecklist through the rules: a new salt per version, link and salt only in the hidden list (API)', async () => {
    env.as('Bruno');
    const plainSave = await api.saveDecklist(lid, { deckId: `${bruno}_1`, text: DECKS[2].text });
    const r = await api.saveDecklist(lid, { deckId: `${bruno}_1`, text: DECKS[2].text, moxfieldUrl: 'www.moxfield.com/decks/Br3?x' });
    assert(plainSave.moxfieldUrl === '' && r.moxfieldUrl === 'https://moxfield.com/decks/Br3', r.moxfieldUrl);
    assert(plainSave.fingerprint !== r.fingerprint, 'the same list saved twice has the same fingerprint');
    const stored = await env.raw(P.decklist(lid, `${bruno}_1`, 2));
    assert(/^[0-9a-f]{32}$/.test(stored.salt) && stored.moxfieldUrl === 'https://moxfield.com/decks/Br3', JSON.stringify(stored));
    assert(r.fingerprint === (await fingerprintDecklist(stored, stored.salt)), 'receipt = salted fingerprint');
    assert(r.fingerprint !== (await fingerprintDecklist(stored)), 'receipt = unsalted fingerprint');
    const deck = await env.raw(P.deck(lid, `${bruno}_1`));
    const entry = deck.submissions[2];
    assert(entry.fingerprint === r.fingerprint, 'receipt');
    assert(!('salt' in entry) && !('moxfieldUrl' in entry) && !('moxfieldUrl' in deck), JSON.stringify(deck));
    env.as('Carla');
    assert((await api.getDecklist(lid, `${bruno}_1`, 2)).hidden === true, 'Carla sees the GP 2 version');
  });
  await step('visibility before the reveal (getDecklist maps the denial to { hidden: true })', async () => {
    env.as('Bruno');
    assert((await api.getDecklist(lid, `${carla}_1`, 2)).hidden === true, 'Bruno sees Carla');
    env.as('Carla');
    assert(Array.isArray((await api.getDecklist(lid, `${carla}_1`, 2)).main), 'Carla sees her list');
    await env.signOut();
    assert((await api.getDecklist(lid, `${carla}_1`, 2)).hidden === true, 'signed out');
    env.as('Bruno');
    assert(Array.isArray((await api.getDecklist(lid, `${bruno}_2`, 2)).main), 'owner sees the forced list');
    env.as('Anna');
    assert(Array.isArray((await api.getDecklist(lid, `${bruno}_2`, 2)).main), 'submitter sees the forced list');
    assert((await api.getDecklist(lid, `${carla}_1`, 2)).hidden === true, 'organizer does not see other lists');
    env.as('Carla');
    assert((await api.getDecklist(lid, `${bruno}_2`, 2)).hidden === true, 'Carla does not see Bruno');
    env.as('Bruno');
    assert(Array.isArray((await api.getDecklist(lid, `${carla}_2`, 1)).main), 'GP 1 lists are public');
    assert((await api.getDecklist(lid, `${carla}_2`, 3)) === null, 'a missing list reads as null');
    const eff = await api.getEffectiveDecklist(lid, `${carla}_2`, 2);
    assert(eff && eff.version === 1, 'effective list of GP 2 = version 1');
  });
  await expectDenied('player reads a hidden list (with its link and salt) directly', async () => {
    env.as('Bruno');
    await db.getDoc(P.decklist(lid, `${carla}_1`, 2));
  });
  await expectDenied('player queries the decklists collection', async () => {
    env.as('Carla');
    await db.getCollection(P.decklists(lid));
  });
  await expectDenied('owner rewrites the receipt of a past GP', async () => {
    env.as('Bruno');
    await db.updateDoc(P.deck(lid, `${bruno}_1`), { 'submissions.1': receipt('f'.repeat(64), bruno) });
  });
  await expectDenied('owner writes a receipt without the list', async () => {
    env.as('Dario');
    await db.updateDoc(P.deck(lid, `${dario}_2`), { 'submissions.2': receipt('f'.repeat(64), dario) });
  });
  await expectDenied('owner writes a receipt that does not match the list', async () => {
    env.as('Dario');
    const data = await listData(`${dario}_2`, dario, 2, dario, DECKS[7]);
    await db.batch([
      { type: 'set', path: P.decklist(lid, `${dario}_2`, 2), data },
      { type: 'update', path: P.deck(lid, `${dario}_2`), data: { 'submissions.2': receipt('a'.repeat(64), dario) } },
    ]);
  });
  await expectDenied('owner writes a valid GP 2 list + receipt and also rewrites his GP 1 receipt', async () => {
    env.as('Dario');
    const data = await listData(`${dario}_2`, dario, 2, dario, DECKS[7]);
    await db.batch([
      { type: 'set', path: P.decklist(lid, `${dario}_2`, 2), data },
      {
        type: 'update',
        path: P.deck(lid, `${dario}_2`),
        data: { 'submissions.2': receipt(data.fingerprint, dario), 'submissions.1': receipt(data.fingerprint, dario) },
      },
    ]);
  });
  await expectDenied('owner removes a receipt', async () => {
    env.as('Dario');
    const deck = await env.raw(P.deck(lid, `${dario}_1`));
    const { 2: removed, ...others } = deck.submissions;
    await db.updateDoc(P.deck(lid, `${dario}_1`), { submissions: others });
  });
  await expectDenied('player writes the list of another player deck', async () => {
    env.as('Bruno');
    await db.setDoc(P.decklist(lid, `${carla}_2`, 2), await listData(`${carla}_2`, carla, 2, bruno, DECKS[5]));
  });
  await expectDenied('player overwrites the list of another player', async () => {
    env.as('Bruno');
    await db.setDoc(P.decklist(lid, `${carla}_1`, 2), await listData(`${carla}_1`, carla, 2, bruno, DECKS[4]));
  });
  await expectDenied('owner writes his list with a spoofed ownerId', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 2), await listData(`${dario}_2`, carla, 2, dario, DECKS[7]));
  });
  await expectDenied('owner writes a list for a future GP', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 3), await listData(`${dario}_2`, dario, 3, dario, DECKS[7]));
  });
  await expectDenied('owner rewrites the list of the past GP', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 1), await listData(`${dario}_2`, dario, 1, dario, DECKS[6]));
  });
  await expectDenied('owner writes a list with a spoofed submitter', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 2), await listData(`${dario}_2`, dario, 2, carla, DECKS[7]));
  });
  await expectDenied('owner writes a list with a client timestamp', async () => {
    env.as('Dario');
    await db.setDoc(
      P.decklist(lid, `${dario}_2`, 2),
      await listData(`${dario}_2`, dario, 2, dario, DECKS[7], { submittedAt: env.now() })
    );
  });
  await expectDenied('owner writes a list under another id', async () => {
    env.as('Dario');
    await db.setDoc(`leagues/${lid}/decklists/${dario}_2_x`, await listData(`${dario}_2`, dario, 2, dario, DECKS[7]));
  });
  await expectDenied('owner writes an empty list', async () => {
    env.as('Dario');
    await db.setDoc(
      P.decklist(lid, `${dario}_2`, 2),
      await listData(`${dario}_2`, dario, 2, dario, DECKS[7], { main: [], side: [] })
    );
  });
  await expectDenied('player deletes a list', async () => {
    env.as('Dario');
    await db.deleteDoc(P.decklist(lid, `${dario}_1`, 2));
  });

  // ---------------------------------------------------------------- a constructor who withdraws ("Ritiri")
  // His decks race on with the last list he delivered: no list of his own while he is withdrawn (direct writes),
  // while an organizer can still deliver one.
  await step('organizer withdraws Dario (a constructor) after the GP 1 reveal (API)', async () => {
    env.as('Anna');
    await api.updateParticipant(lid, dario, { active: false });
    assert((await env.raw(P.participant(lid, dario))).active === false, 'Dario still active');
  });
  await expectDenied('a withdrawn constructor writes list + receipt of his deck (the saveDecklist batch)', async () => {
    env.as('Dario');
    await writeListAndReceipt(db, lid, `${dario}_2`, dario, 2, dario, DECKS[7]);
  });
  await expectDenied('a withdrawn constructor writes only the list of his deck', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 2), await listData(`${dario}_2`, dario, 2, dario, DECKS[7]));
  });
  await step('organizer still delivers a list for a deck of the withdrawn Dario (API)', async () => {
    env.as('Anna');
    const r = await api.saveDecklist(lid, { deckId: `${dario}_1`, text: DECKS[6].text });
    const sub = (await env.raw(P.deck(lid, `${dario}_1`))).submissions[2];
    assert(sub.fingerprint === r.fingerprint && sub.by === anna, `receipt ${JSON.stringify(sub)}`);
  });
  await step('organizer reinstates Dario (API)', async () => {
    env.as('Anna');
    await api.updateParticipant(lid, dario, { active: true });
  });

  // ---------------------------------------------------------------- league management and GP documents
  await expectApiError('settings after the GP 1 reveal', 'failed-precondition', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { settings: { maxChanges: 6 } });
  });
  await step('GP 2 schedule: reveal in 1 hour (a Timestamp), then the date changed and cleared (API)', async () => {
    env.as('Anna');
    const planned = env.now() + HOUR;
    await api.setGpSchedule(lid, 2, { date: '2026-01-20T21:00', revealAt: planned });
    assert(env.revealAt(lid, 2) === planned, 'revealAt stored as a Timestamp');
    await api.setGpSchedule(lid, 2, { date: '' });
    await api.setGpSchedule(lid, 2, { date: '2026-01-20' });
  });
  await expectDenied('player moves the reveal time', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { revealAt: timestamp(env.now() + 10 * HOUR) });
  });
  await expectDenied('organizer writes revealAt as a number (not a Timestamp)', async () => {
    env.as('Anna');
    await db.updateDoc(P.gp(lid, 2), { revealAt: env.now() + 2 * HOUR });
  });
  await expectDenied('organizer changes the number of a GP', async () => {
    env.as('Anna');
    await db.updateDoc(P.gp(lid, 2), { number: 5 });
  });
  await expectDenied('organizer puts a GP in an unknown status', async () => {
    env.as('Anna');
    await db.updateDoc(P.gp(lid, 2), { status: 'paused' });
  });
  await expectDenied('player opens the draft of a GP', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { status: 'draft', draftOrder: [carla, bruno, anna, dario, elena, fabio] });
  });
  await expectDenied('player starts the race of a GP', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { status: 'racing', startedAt: SERVER_TIME });
  });
  await expectDenied('player picks a deck while the GP is in development', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), {
      picks: [{ pid: carla, deckId: allDecks[0], at: env.now(), by: carla }],
      pickedDeckIds: [allDecks[0]],
    });
  });
  await expectDenied('player creates a GP', async () => {
    env.as('Carla');
    await db.setDoc(P.gp(lid, 3), newGpDoc(3));
  });
  await expectDenied('player deletes a GP', async () => {
    env.as('Carla');
    await db.deleteDoc(P.gp(lid, 1));
  });
  // GP documents created by an organizer: exactly newGpDoc (the GP 9 does not exist, every write is a create).
  const gpDenials = [
    ['a GP in the shape of the first version (round robin)', '9', prevGpDoc(9)],
    ['a GP with an extra field (the tiebreaks of the first version)', '9', { ...newGpDoc(9), tiebreaks: [] }],
    ['a GP in draft', '9', { ...newGpDoc(9), status: 'draft' }],
    ['a GP with a draft order', '9', { ...newGpDoc(9), draftOrder: [anna] }],
    ['a GP with decks in the draft', '9', { ...newGpDoc(9), draftDecks: [`${anna}_1`] }],
    ['a GP with decks driven', '9', { ...newGpDoc(9), driven: { [anna]: [`${anna}_1`] } }],
    ['a GP with a pick', '9', { ...newGpDoc(9), picks: [{ pid: anna, deckId: `${anna}_1`, at: env.now(), by: anna }] }],
    ['a GP with a picked deck', '9', { ...newGpDoc(9), pickedDeckIds: [`${anna}_1`] }],
    ['a GP with a bye', '9', { ...newGpDoc(9), byes: { 1: anna } }],
    ['a GP with an absent pilot', '9', { ...newGpDoc(9), absent: [anna] }],
    ['a GP under the id 01', '01', newGpDoc(1)],
    ['a GP whose number is not its id', '9', { ...newGpDoc(9), number: 8 }],
    ['a GP already racing', '9', { ...newGpDoc(9), status: 'racing' }],
    ['a GP with its lists already revealed', '9', { ...newGpDoc(9), revealAt: SERVER_TIME }],
    ['a GP with pilots', '9', { ...newGpDoc(9), pilots: [anna] }],
    ['a GP with the decks assigned', '9', { ...newGpDoc(9), deckByPilot: { [anna]: `${anna}_1` } }],
    ['a GP with a penalty', '9', { ...newGpDoc(9), penalties: [{ pid: bruno, reason: 'x', by: anna, at: env.now() }] }],
    ['a GP with results', '9', { ...newGpDoc(9), final: { winners: [anna] } }],
  ];
  for (const [name, n, data] of gpDenials) {
    await expectDenied(`organizer creates ${name}`, async () => {
      env.as('Anna');
      await db.setDoc(P.gp(lid, n), data);
    });
  }

  await step('organizer publishes the GP 2 lists now: revealAt = server time of the request (API)', async () => {
    env.as('Anna');
    await api.setGpSchedule(lid, 2, { revealAt: 'now' });
    const req = env.lastRequest();
    assert(req.ops.length === 1 && req.ops[0].path === P.gp(lid, 2), 'one GP update');
    assert(env.revealAt(lid, 2) === req.time, `revealAt ${env.revealAt(lid, 2)}, request time ${req.time}`);
  });
  await expectDenied('owner submits after the reveal', async () => {
    env.as('Dario');
    await writeListAndReceipt(db, lid, `${dario}_2`, dario, 2, dario, DECKS[7]);
  });
  await expectApiError('a list after the reveal', 'failed-precondition', async () => {
    env.as('Dario');
    await api.saveDecklist(lid, { deckId: `${dario}_2`, text: DECKS[7].text });
  });
  await step('after the reveal: lists, links and salts public, anyone verifies a receipt; organizer fixes a list (API)', async () => {
    env.as('Bruno');
    assert(Array.isArray((await api.getDecklist(lid, `${carla}_1`, 2)).main), 'Bruno sees Carla');
    await env.signOut();
    assert(Array.isArray((await api.getDecklist(lid, `${bruno}_2`, 2)).main), 'signed out sees');
    env.as('Carla');
    const list = await api.getDecklist(lid, `${bruno}_1`, 2);
    assert(list.moxfieldUrl === 'https://moxfield.com/decks/Br3', `link ${list.moxfieldUrl}`);
    const deck = await env.raw(P.deck(lid, `${bruno}_1`));
    assert((await fingerprintDecklist(list, list.salt)) === deck.submissions[2].fingerprint, 'the receipt does not verify');
    env.as('Anna');
    await api.saveDecklist(lid, { deckId: `${dario}_2`, text: changedText(DECKS[7], 1) });
  });

  // ---------------------------------------------------------------- GP 2 draft
  await expectApiError('the GP 2 draft started by a player', 'permission-denied', async () => {
    env.as('Bruno');
    await api.startDraft(lid, 2);
  });
  let order2 = [];
  await step('organizer starts the GP 2 draft (one GP update): standings order, every deck with a list, the decks each pilot drove; then a manual order (API)', async () => {
    env.as('Anna');
    const from = db.stats.requests.length;
    const r = await api.startDraft(lid, 2);
    const reqs = env.requestsSince(from);
    assert(reqs.length === 1 && reqs[0].ops.length === 1 && reqs[0].ops[0].path === P.gp(lid, 2), 'one GP update');
    const gp = await env.raw(P.gp(lid, 2));
    const gp1 = await env.raw(P.gp(lid, 1));
    assert(gp.status === 'draft' && gp.orderMethod === 'standings' && canon(gp.draftOrder) === canon(r.order), JSON.stringify(gp));
    assert(canon([...gp.draftOrder].sort()) === canon([...gp1.pilots].sort()), `draft order ${gp.draftOrder}`);
    assert(canon(gp.draftDecks) === canon([...allDecks].sort()), `draftDecks ${gp.draftDecks}`);
    for (const pid of gp.draftOrder) {
      assert(canon(gp.driven[pid]) === canon([gp1.deckByPilot[pid]]), `driven by ${env.nameOf(pid)}: ${gp.driven[pid]}`);
    }
    // The attacked picks are by players (Anna's own writes are organizer writes; the demo GP 1 results, hence the
    // standings order, are random): the organizer restarts the draft, no pick yet, with herself third.
    const manual = gp.draftOrder.filter((pid) => pid !== anna);
    manual.splice(2, 0, anna);
    await api.startDraft(lid, 2, { order: manual });
    const again = await env.raw(P.gp(lid, 2));
    assert(again.orderMethod === 'manual' && canon(again.draftOrder) === canon(manual) && again.picks.length === 0, JSON.stringify(again));
    assert(canon(again.draftDecks) === canon(gp.draftDecks) && canon(again.driven) === canon(gp.driven), 'draft decks or driven changed');
    order2 = manual;
  });
  if (order2.length !== 6) {
    finish(env);
    return;
  }
  const [first2, second2] = order2;
  const last2 = order2[5];
  /** A GP update appending the pick of `pid` in the makePick shape; `extra` overrides fields of the pick. */
  const pickPatch = (gp, pid, deckId, extra = {}) => ({
    picks: [...gp.picks, { pid, deckId, at: env.now(), by: pid, ...extra }],
    pickedDeckIds: [...gp.pickedDeckIds, deckId],
  });
  const draft2 = await env.raw(P.gp(lid, 2));
  const fresh1 = allowedDecks(draft2, first2).decks[0];
  const fresh2 = allowedDecks(draft2, second2).decks.find((id) => id !== fresh1);
  const twice = pickPatch(draft2, first2, fresh1);
  twice.picks.push({ pid: second2, deckId: fresh2, at: env.now(), by: first2 });
  const pickDenials = [
    ['a pilot picks out of turn', second2, pickPatch(draft2, second2, fresh2)],
    ['the pilot on turn picks the deck they drove in GP 1 (other decks are free)', first2, pickPatch(draft2, first2, draft2.driven[first2][0])],
    ['the pilot on turn picks a deck outside the draft', first2, pickPatch(draft2, first2, `${anna}_9`)],
    ['the pilot on turn picks for another pilot', first2, pickPatch(draft2, second2, fresh1, { by: first2 })],
    ['the pilot on turn records the pick as made by the organizer', first2, pickPatch(draft2, first2, fresh1, { by: anna })],
    ['the pilot on turn picks with an extra field', first2, pickPatch(draft2, first2, fresh1, { note: 'x' })],
    ['the pilot on turn picks with the time as text', first2, pickPatch(draft2, first2, fresh1, { at: 'adesso' })],
    ['the pilot on turn picks without updating pickedDeckIds', first2, { picks: pickPatch(draft2, first2, fresh1).picks }],
    ['the pilot on turn picks twice (also for the next pilot)', first2, twice],
    ['the pilot on turn picks and rewrites the draft order', first2, { ...pickPatch(draft2, first2, fresh1), draftOrder: [...order2].reverse() }],
  ];
  for (const [name, who, patch] of pickDenials) {
    await expectDenied(name, async () => {
      env.as(env.nameOf(who));
      await db.updateDoc(P.gp(lid, 2), patch);
    });
  }
  await step('ALLOW organizer puts the GP back to development directly, the draft order kept (organizers are trusted)', async () => {
    env.as('Anna');
    await db.updateDoc(P.gp(lid, 2), { status: 'development' });
  });
  await expectDenied('the pilot on turn picks while the GP is not in draft', async () => {
    env.as(env.nameOf(first2));
    await db.updateDoc(P.gp(lid, 2), pickPatch(draft2, first2, fresh1));
  });
  await step('ALLOW organizer puts the GP back in draft directly', async () => {
    env.as('Anna');
    await db.updateDoc(P.gp(lid, 2), { status: 'draft' });
  });
  await step('ALLOW the pilot on turn picks directly, in the makePick shape', async () => {
    env.as(env.nameOf(first2));
    await db.updateDoc(P.gp(lid, 2), pickPatch(draft2, first2, fresh1));
  });
  await expectDenied('the next pilot picks the deck just picked', async () => {
    env.as(env.nameOf(second2));
    await db.updateDoc(P.gp(lid, 2), pickPatch(await env.raw(P.gp(lid, 2)), second2, fresh1));
  });
  await expectApiError('a pick out of turn', 'failed-precondition', async () => {
    env.as(env.nameOf(last2));
    await api.makePick(lid, 2, fresh2);
  }, (e) => assert(/turno/.test(e.message), e.message));
  await expectApiError('a pick of the deck the pilot drove in GP 1 while other decks are free', 'failed-precondition', async () => {
    env.as(env.nameOf(second2));
    await api.makePick(lid, 2, draft2.driven[second2][0]);
  });
  await expectApiError('a player picks for another pilot', 'permission-denied', async () => {
    env.as(env.nameOf(last2));
    await api.makePick(lid, 2, fresh2, { pid: second2 });
  });
  await step('organizer picks for the pilot on turn; an undo of another pick is refused, the right one undoes it; the pilot picks again (API)', async () => {
    env.as('Anna');
    const pick = await api.makePick(lid, 2, fresh2, { pid: second2 });
    assert(pick.pid === second2 && pick.by === anna && pick.deckId === fresh2, JSON.stringify(pick));
    let refused = null;
    await api.undoLastPick(lid, 2, { expect: { count: 2, pid: first2, deckId: fresh1 } }).catch((e) => (refused = e.code));
    assert(refused === 'failed-precondition', `undo of a changed pick: ${refused}`);
    const undone = await api.undoLastPick(lid, 2, { expect: { count: 2, pid: second2, deckId: fresh2 } });
    assert(undone.pid === second2 && (await env.raw(P.gp(lid, 2))).picks.length === 1, 'undo');
    env.as(env.nameOf(second2));
    await api.makePick(lid, 2, fresh2);
  });
  await expectApiError('a player undoes a pick', 'permission-denied', async () => {
    env.as(env.nameOf(second2));
    await api.undoLastPick(lid, 2);
  });
  await expectDenied('a player removes the last pick directly', async () => {
    env.as(env.nameOf(second2));
    const gp = await env.raw(P.gp(lid, 2));
    await db.updateDoc(P.gp(lid, 2), { picks: gp.picks.slice(0, -1), pickedDeckIds: gp.pickedDeckIds.slice(0, -1) });
  });
  await step('the next three pilots pick their first allowed deck (API)', async () => {
    for (const pid of order2.slice(2, 5)) {
      env.as(env.nameOf(pid));
      await api.makePick(lid, 2, allowedDecks(await env.raw(P.gp(lid, 2)), pid).decks[0]);
    }
  });
  // The last pilot: once every deck still free is one they drove, they may drive one of them again.
  await step('ALLOW organizer records every free deck as driven by the last pilot, directly', async () => {
    env.as('Anna');
    const gp = await env.raw(P.gp(lid, 2));
    const free = gp.draftDecks.filter((id) => !gp.pickedDeckIds.includes(id));
    assert(free.length === 3, `${free.length} free decks`);
    await db.updateDoc(P.gp(lid, 2), { driven: { ...gp.driven, [last2]: free } });
  });
  await expectDenied('the last pilot, who drove every free deck, picks a deck already picked', async () => {
    env.as(env.nameOf(last2));
    const gp = await env.raw(P.gp(lid, 2));
    await db.updateDoc(P.gp(lid, 2), pickPatch(gp, last2, gp.pickedDeckIds[0]));
  });
  await step('the last pilot, who drove every free deck, picks one of them again (API)', async () => {
    env.as(env.nameOf(last2));
    const { decks, repeat } = allowedDecks(await env.raw(P.gp(lid, 2)), last2);
    assert(repeat && decks.length === 3, `repeat ${repeat}, ${decks.length} decks`);
    const pick = await api.makePick(lid, 2, decks[0]);
    assert(pick.pid === last2 && pick.deckId === decks[0], JSON.stringify(pick));
  });
  await expectDenied('a pick once every pilot has picked', async () => {
    env.as(env.nameOf(last2));
    const gp = await env.raw(P.gp(lid, 2));
    await db.updateDoc(P.gp(lid, 2), pickPatch(gp, last2, gp.draftDecks.find((id) => !gp.pickedDeckIds.includes(id))));
  });

  // ---------------------------------------------------------------- GP 2 race: Swiss rounds
  let matches = [];
  await step('organizer starts the GP 2 race: round 1 (3 matches, no bye) in one batch, then the GP (API)', async () => {
    env.as('Anna');
    const revealed = env.revealAt(lid, 2);
    const from = db.stats.requests.length;
    const first = await api.startRace(lid, 2);
    assert(first.round === 1 && first.matches.length === 3 && first.bye === null, JSON.stringify(first));
    checkRaceRequests(env.requestsSince(from), lid, 2, 3);
    await checkRaceState(lid, 2);
    assert(env.revealAt(lid, 2) === revealed, 'a past reveal time was rewritten');
    matches = first.matches;
  });
  if (matches.length !== 3) {
    finish(env);
    return;
  }
  // The attacked matches are between players who are not organizers (Anna's own writes are organizer writes):
  // mA and mB in round 1 (no player in common), mC and mD in round 2 (mD's p1, `absentee`, leaves the GP).
  const [mA, mB] = matches.filter((m) => m.p1 !== anna && m.p2 !== anna);
  let [mC, mD, absentee] = [];
  const outsider = mB.p1;
  const reportPatch = (match, pid, score, extra = {}) => {
    const at = env.now();
    const reports = { ...match.reports, [pid]: { g1: score.g1, g2: score.g2, at, by: pid } };
    return { reports, g1: score.g1, g2: score.g2, status: 'reported', confirmedAt: null, updatedAt: at, updatedBy: pid, ...extra };
  };
  const p1Name = env.nameOf(mA.p1);
  await expectDenied('a player reports a match he does not play', async () => {
    env.as(env.nameOf(outsider));
    await db.updateDoc(P.match(lid, mA.id), reportPatch(mA, outsider, { g1: 2, g2: 0 }));
  });
  await expectDenied('a player writes the report of his opponent', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p2, { g1: 2, g2: 0 }), updatedBy: mA.p1 });
  });
  await expectDenied('a player writes his report and a matching one for the opponent (fake confirmation)', async () => {
    env.as(p1Name);
    const at = env.now();
    const p = reportPatch(mA, mA.p1, { g1: 2, g2: 0 }, { status: 'confirmed', confirmedAt: at });
    p.reports[mA.p2] = { g1: 2, g2: 0, at, by: mA.p2 };
    await db.updateDoc(P.match(lid, mA.id), p);
  });
  await expectDenied('a player confirms his own report alone', async () => {
    env.as(p1Name);
    const at = env.now();
    await db.updateDoc(P.match(lid, mA.id), reportPatch(mA, mA.p1, { g1: 2, g2: 0 }, { status: 'confirmed', confirmedAt: at }));
  });
  await expectDenied('a player sets the organizer result', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), {
      ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }),
      adminResult: { g1: 2, g2: 0, at: env.now(), by: mA.p1 },
    });
  });
  await expectDenied('a player swaps the players of his match', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }), p2: anna });
  });
  await expectDenied('a player changes the decks of his match', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }), d1: mA.d2, d2: mA.d1 });
  });
  await expectDenied('a player reports and marks his opponent absent (forfeit)', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }), forfeit: [mA.p2] });
  });
  await expectDenied('a player reports 3-0', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), reportPatch(mA, mA.p1, { g1: 3, g2: 0 }));
  });
  await expectDenied('a player reports with g1/g2 different from his report', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }), g1: 0, g2: 2 });
  });
  await expectDenied('a player reports as somebody else ("by")', async () => {
    env.as(p1Name);
    const p = reportPatch(mA, mA.p1, { g1: 2, g2: 0 });
    p.reports[mA.p1].by = anna;
    await db.updateDoc(P.match(lid, mA.id), p);
  });
  await expectDenied('a player reports with a forged updatedBy', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), { ...reportPatch(mA, mA.p1, { g1: 2, g2: 0 }), updatedBy: anna });
  });
  await step('ALLOW a player report written directly in the reportResult shape', async () => {
    env.as(p1Name);
    await db.updateDoc(P.match(lid, mA.id), reportPatch(mA, mA.p1, { g1: 2, g2: 0 }));
  });
  await step('the opponent disagrees (disputed), then agrees (confirmed), then p1 changes (disputed) (API)', async () => {
    env.as(env.nameOf(mA.p2));
    let m = await api.reportResult(lid, mA.id, { g1: 0, g2: 2 });
    assert(m.status === 'disputed', m.status);
    m = await api.reportResult(lid, mA.id, { g1: 2, g2: 0 });
    assert(m.status === 'confirmed', m.status);
    env.as(p1Name);
    m = await api.reportResult(lid, mA.id, { g1: 2, g2: 1 });
    assert(m.status === 'disputed', m.status);
    env.as(env.nameOf(mA.p2));
    m = await api.reportResult(lid, mA.id, { g1: 2, g2: 1 });
    assert(m.status === 'confirmed', m.status);
    env.as(p1Name);
    m = await api.reportResult(lid, mA.id, { g1: 2, g2: 1 });
    assert(m.status === 'confirmed', `re-report of the same score: ${m.status}`);
  });
  await expectDenied('a confirmed match: a player turns it back to reported', async () => {
    env.as(p1Name);
    const current = await env.raw(P.match(lid, mA.id));
    await db.updateDoc(P.match(lid, mA.id), reportPatch(current, mA.p1, { g1: 2, g2: 0 }, { status: 'reported' }));
  });
  await step('organizer override: adminSetResult, a later report keeps it, clearResult, reports again (API)', async () => {
    env.as('Anna');
    let m = await api.adminSetResult(lid, mB.id, { g1: 2, g2: 1 });
    assert(m.status === 'confirmed' && m.adminResult && m.forfeit === null, 'admin result');
    env.as(env.nameOf(mB.p1));
    m = await api.reportResult(lid, mB.id, { g1: 0, g2: 2 });
    assert(m.status === 'confirmed' && m.g1 === 2 && m.g2 === 1, JSON.stringify(m));
    env.as('Anna');
    m = await api.clearResult(lid, mB.id);
    assert(m.status === 'pending' && m.forfeit === null, m.status);
    env.as(env.nameOf(mB.p1));
    await api.reportResult(lid, mB.id, { g1: 1, g2: 2 });
    env.as(env.nameOf(mB.p2));
    m = await api.reportResult(lid, mB.id, { g1: 1, g2: 2 });
    assert(m.status === 'confirmed', m.status);
  });
  await step('organizer confirms the same result with adminSetResult (API)', async () => {
    env.as('Anna');
    const m = await api.adminSetResult(lid, mB.id, { g1: 1, g2: 2 });
    assert(m.adminResult && m.adminResult.g1 === 1 && m.status === 'confirmed', JSON.stringify(m));
  });
  await expectDenied('a player clears the organizer result', async () => {
    env.as(env.nameOf(mB.p1));
    const at = env.now();
    await db.updateDoc(P.match(lid, mB.id), {
      g1: null,
      g2: null,
      status: 'pending',
      reports: {},
      adminResult: null,
      forfeit: null,
      confirmedAt: null,
      updatedAt: at,
      updatedBy: mB.p1,
    });
  });

  // ---------------------------------------------------------------- round 2
  const settled = (m) => forfeitOf(m).length > 0 || m.status === 'confirmed';
  await expectApiError('round 2 paired while a round 1 match is open (err.unfinished lists it)', 'failed-precondition', async () => {
    env.as('Anna');
    await api.pairNextRound(lid, 2);
  }, (e) => {
    const open = matches.filter((m) => m !== mA && m !== mB).map((m) => m.id);
    assert(canon(e.unfinished.pending) === canon(open), JSON.stringify(e.unfinished));
  });
  await expectApiError('round 2 paired by a player', 'permission-denied', async () => {
    env.as('Bruno');
    await api.pairNextRound(lid, 2);
  });
  await step('organizer settles the last match of round 1 and pairs round 2: 3 matches, no rematch, then the GP (API)', async () => {
    env.as('Anna');
    const last = matches.find((m) => m !== mA && m !== mB);
    await api.adminSetResult(lid, last.id, { g1: 2, g2: 0 });
    const from = db.stats.requests.length;
    const second = await api.pairNextRound(lid, 2);
    checkRaceRequests(env.requestsSince(from), lid, 2, 3);
    assert(second.round === 2 && second.matches.length === 3 && second.bye === null && second.rematches === 0, JSON.stringify(second));
    [mC, mD] = second.matches.filter((m) => m.p1 !== anna && m.p2 !== anna);
    absentee = mD.p1;
  });
  if (!mD) {
    finish(env);
    return;
  }

  // ---------------------------------------------------------------- forfeits ("sconfitta a tavolino")
  await step('organizer records a forfeit: p2 absent, 2-0 confirmed for p1 (API)', async () => {
    env.as('Anna');
    const m = await api.setForfeit(lid, mC.id, [mC.p2]);
    assert(m.status === 'confirmed' && m.g1 === 2 && m.g2 === 0, JSON.stringify(m));
    const stored = await env.raw(P.match(lid, mC.id));
    assert(canon(stored.forfeit) === canon([mC.p2]) && canon(stored.adminResult.forfeit) === canon([mC.p2]), JSON.stringify(stored));
    assert(stored.adminResult.by === anna, 'adminResult.by');
  });
  await expectApiError('a report on a forfeited match (the present player)', 'failed-precondition', async () => {
    env.as(env.nameOf(mC.p1));
    await api.reportResult(lid, mC.id, { g1: 2, g2: 0 });
  });
  await expectApiError('a report on a forfeited match (the absent player)', 'failed-precondition', async () => {
    env.as(env.nameOf(mC.p2));
    await api.reportResult(lid, mC.id, { g1: 0, g2: 2 });
  });
  await expectDenied('the absent player reports on his forfeited match', async () => {
    env.as(env.nameOf(mC.p2));
    const current = await env.raw(P.match(lid, mC.id));
    await db.updateDoc(P.match(lid, mC.id), reportPatch(current, mC.p2, { g1: 2, g2: 1 }));
  });
  await expectDenied('the absent player removes the forfeit and reports', async () => {
    env.as(env.nameOf(mC.p2));
    const current = await env.raw(P.match(lid, mC.id));
    await db.updateDoc(P.match(lid, mC.id), { ...reportPatch(current, mC.p2, { g1: 2, g2: 1 }), forfeit: null, adminResult: null });
  });
  await expectDenied('the present player rewrites the forfeit as a double forfeit', async () => {
    env.as(env.nameOf(mC.p1));
    await db.updateDoc(P.match(lid, mC.id), { forfeit: [mC.p1, mC.p2], g1: 0, g2: 0 });
  });
  // The previous app knows nothing of forfeits: its adminSetResult and clearResult leave `forfeit` in place (a
  // played result, or a pending match, still marked as a forfeit).
  await expectDenied("the previous app's adminSetResult on a forfeited match (the forfeit left in place)", async () => {
    env.as('Anna');
    const at = env.now();
    await db.updateDoc(P.match(lid, mC.id), {
      g1: 2,
      g2: 1,
      status: 'confirmed',
      adminResult: { g1: 2, g2: 1, at, by: anna },
      confirmedAt: at,
      updatedAt: at,
      updatedBy: anna,
    });
  });
  await expectDenied("the previous app's clearResult on a forfeited match (the forfeit left in place)", async () => {
    env.as('Anna');
    const at = env.now();
    await db.updateDoc(P.match(lid, mC.id), {
      g1: null,
      g2: null,
      status: 'pending',
      reports: {},
      adminResult: null,
      confirmedAt: null,
      updatedAt: at,
      updatedBy: anna,
    });
  });
  await step('double forfeit, then adminSetResult replaces it, clearResult, a forfeit again (API)', async () => {
    env.as('Anna');
    let m = await api.setForfeit(lid, mC.id, [mC.p2, mC.p1]);
    assert(m.g1 === 0 && m.g2 === 0 && canon(m.forfeit) === canon([mC.p1, mC.p2]), JSON.stringify(m));
    m = await api.adminSetResult(lid, mC.id, { g1: 2, g2: 1 });
    assert(m.forfeit === null && (await env.raw(P.match(lid, mC.id))).forfeit === null, 'forfeit kept');
    m = await api.clearResult(lid, mC.id);
    assert(m.status === 'pending' && m.forfeit === null && m.adminResult === null, JSON.stringify(m));
    m = await api.setForfeit(lid, mC.id, mC.p1);
    assert(m.g1 === 0 && m.g2 === 2 && canon(m.forfeit) === canon([mC.p1]), JSON.stringify(m));
  });
  await expectApiError('a forfeit of a pilot who does not play the match', 'invalid-argument', async () => {
    env.as('Anna');
    await api.setForfeit(lid, mD.id, [mallory]);
  });
  await expectApiError('a player records a forfeit', 'permission-denied', async () => {
    env.as(env.nameOf(mD.p1));
    await api.setForfeit(lid, mD.id, [mD.p2]);
  });
  await expectDenied('organizer forfeit naming someone outside the match', async () => {
    env.as('Anna');
    await db.updateDoc(P.match(lid, mD.id), { forfeit: [mallory] });
  });
  await expectDenied('organizer forfeit with nobody', async () => {
    env.as('Anna');
    await db.updateDoc(P.match(lid, mD.id), { forfeit: [] });
  });
  await expectDenied('organizer forfeit with three entries', async () => {
    env.as('Anna');
    await db.updateDoc(P.match(lid, mD.id), { forfeit: [mD.p1, mD.p2, mD.p1] });
  });
  await expectDenied('organizer changes the decks of a match', async () => {
    env.as('Anna');
    await db.updateDoc(P.match(lid, mD.id), { d1: mD.d2, d2: mD.d1 });
  });
  await expectDenied('organizer changes a player of a match', async () => {
    env.as('Anna');
    await db.updateDoc(P.match(lid, mD.id), { p2: mallory });
  });
  await step('ALLOW organizer writes a forfeit directly, without adminResult (organizers are trusted)', async () => {
    env.as('Anna');
    const at = env.now();
    await db.updateDoc(P.match(lid, mD.id), {
      forfeit: [mD.p2],
      g1: 2,
      g2: 0,
      status: 'confirmed',
      confirmedAt: at,
      updatedAt: at,
      updatedBy: anna,
    });
  });
  await expectDenied('a player reports on a forfeit written without adminResult', async () => {
    env.as(env.nameOf(mD.p1));
    const current = await env.raw(P.match(lid, mD.id));
    assert(current.adminResult === null && forfeitOf(current).length === 1, JSON.stringify(current));
    await db.updateDoc(P.match(lid, mD.id), reportPatch(current, mD.p1, { g1: 2, g2: 0 }));
  });
  await step('organizer clears that forfeit (API)', async () => {
    env.as('Anna');
    const m = await api.clearResult(lid, mD.id);
    assert(m.status === 'pending' && m.forfeit === null, JSON.stringify(m));
  });

  // ---------------------------------------------------------------- absences ("Segna assente")
  await step('markAbsent: the open matches of the pilot become forfeits (the one lost by the opponent a double forfeit), the pilot joins gp.absent (API, one transaction)', async () => {
    env.as('Anna');
    const x = absentee;
    const y = mD.p1 === x ? mD.p2 : mD.p1;
    await api.setForfeit(lid, mD.id, [y]);
    const own = (await gpMatches(lid, 2)).filter((m) => m.p1 === x || m.p2 === x);
    const expected = own.filter((m) => {
      const absent = forfeitOf(m);
      if (absent.includes(x)) return false;
      return absent.length > 0 || m.status === 'pending';
    });
    assert(expected.length === 1 && expected[0].id === mD.id, `matches to forfeit: ${expected.map((m) => m.id)}`);
    const from = db.stats.requests.length;
    const updated = await api.markAbsent(lid, 2, x);
    const reqs = env.requestsSince(from);
    assert(updated.length === 1, `${updated.length} matches updated`);
    assert(reqs.length === 1 && reqs[0].ops.length === 2, `requests: ${reqs.map((r) => r.ops.length).join(', ')}`);
    const stored = await env.raw(P.match(lid, mD.id));
    assert(canon([...forfeitOf(stored)].sort()) === canon([mD.p1, mD.p2].sort()) && stored.status === 'confirmed', JSON.stringify(stored));
    assert(canon((await env.raw(P.gp(lid, 2))).absent) === canon([x]), 'gp.absent');
    assert((await api.markAbsent(lid, 2, x)).length === 0, 'marking the pilot absent again changed something');
  });
  await expectApiError('a player marks a pilot absent', 'permission-denied', async () => {
    env.as('Bruno');
    await api.markAbsent(lid, 2, carla);
  });
  await expectApiError('a pilot who does not race the GP marked absent', 'invalid-argument', async () => {
    env.as('Anna');
    await api.markAbsent(lid, 2, mallory);
  });

  await expectDenied('a player takes themselves off the absent pilots', async () => {
    env.as(env.nameOf(absentee));
    await db.updateDoc(P.gp(lid, 2), { absent: [] });
  });
  await expectDenied('a player writes the bye of a round', async () => {
    env.as(env.nameOf(absentee));
    await db.updateDoc(P.gp(lid, 2), { byes: { 3: absentee } });
  });
  await step('markPresent: the pilot leaves gp.absent, the forfeits stay; then marked absent again (API)', async () => {
    env.as('Anna');
    await api.markPresent(lid, 2, absentee);
    assert(canon((await env.raw(P.gp(lid, 2))).absent) === '[]', 'still absent');
    assert(forfeitOf(await env.raw(P.match(lid, mD.id))).length === 2, 'the double forfeit is gone');
    assert((await api.markAbsent(lid, 2, absentee)).length === 0, 'a match forfeited again');
    assert(canon((await env.raw(P.gp(lid, 2))).absent) === canon([absentee]), 'not absent');
  });
  await step('round 3 without the absent pilot: 2 matches and a bye (gp.byes); paired again while untouched (API)', async () => {
    env.as('Anna');
    const open = (await gpMatches(lid, 2)).filter((m) => !settled(m));
    assert(open.length === 1 && open[0].round === 2, `open matches: ${open.map((m) => m.id)}`);
    await api.adminSetResult(lid, open[0].id, { g1: 1, g2: 2 });
    let from = db.stats.requests.length;
    const third = await api.pairNextRound(lid, 2);
    checkRaceRequests(env.requestsSince(from), lid, 2, 2);
    const seated = third.matches.flatMap((m) => [m.p1, m.p2]);
    assert(third.round === 3 && third.matches.length === 2 && third.bye && third.bye !== absentee && !seated.includes(absentee), JSON.stringify(third));
    assert((await env.raw(P.gp(lid, 2))).byes['3'] === third.bye, 'gp.byes');
    from = db.stats.requests.length;
    const again = await api.pairNextRound(lid, 2, { redo: true });
    checkRaceRequests(env.requestsSince(from), lid, 2, 2, 2);
    assert(again.round === 3 && (await env.raw(P.gp(lid, 2))).byes['3'] === again.bye, JSON.stringify(again));
    matches = await gpMatches(lid, 2);
    assert(matches.length === 8, `${matches.length} matches in GP 2`);
  });

  // ---------------------------------------------------------------- matches during the race
  await step('organizer renames a player deck after the reveal (API)', async () => {
    env.as('Anna');
    await api.saveDeckMeta(lid, { ownerId: bruno, slot: 2, name: 'Rinominato da Anna' });
  });
  const strayMatch = (extra = {}) =>
    newMatchData({ gp: 9, round: 1, table: 'Z', p1: carla, p2: bruno, d1: allDecks[0], d2: allDecks[2] }, extra);
  await expectDenied('a player creates a match', async () => {
    env.as('Carla');
    await db.setDoc(P.match(lid, 'g9-r1-Z'), strayMatch());
  });
  await expectDenied('organizer creates a match without the deck of p1', async () => {
    env.as('Anna');
    await db.setDoc(P.match(lid, 'g9-r1-Z'), strayMatch({ d1: null }));
  });
  await expectDenied('organizer creates a match without the deck of p2', async () => {
    env.as('Anna');
    await db.setDoc(P.match(lid, 'g9-r1-Z'), strayMatch({ d2: null }));
  });
  await expectDenied('organizer creates a match already forfeited', async () => {
    env.as('Anna');
    await db.setDoc(P.match(lid, 'g9-r1-Z'), strayMatch({ forfeit: [carla] }));
  });
  await expectDenied('organizer creates a match with an extra field', async () => {
    env.as('Anna');
    await db.setDoc(P.match(lid, 'g9-r1-Z'), strayMatch({ note: 'x' }));
  });
  await expectDenied("organizer creates a match in the previous app's shape (no decks, no forfeit)", async () => {
    env.as('Anna');
    const { d1, d2, forfeit, ...old } = strayMatch();
    await db.setDoc(P.match(lid, 'g9-r1-Z'), old);
  });
  await expectDenied('a player deletes a match', async () => {
    env.as('Carla');
    await db.deleteDoc(P.match(lid, matches[0].id));
  });
  await expectDenied('a player writes a penalty', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { penalties: [{ pid: bruno, reason: 'x', by: carla, at: env.now() }] });
  });

  // ---------------------------------------------------------------- GP 2 results and completion
  await expectApiError('completeGp while matches are open (err.unfinished lists them)', 'failed-precondition', async () => {
    env.as('Anna');
    await api.completeGp(lid, 2);
  }, (e) => {
    const open = matches.map((m) => m.id).filter((id) => !settled(db.typedDoc(P.match(lid, id))));
    const listed = [...e.unfinished.pending, ...e.unfinished.reported, ...e.unfinished.disputed].sort();
    assert(open.length > 0 && canon(listed) === canon(open.sort()), `${listed} instead of ${open}`);
  });
  await step('every remaining GP 2 result reported by both players (the organizer once on behalf of p1)', async () => {
    let onBehalf = false;
    for (const [i, m] of matches.entries()) {
      const current = await env.raw(P.match(lid, m.id));
      if (settled(current)) continue;
      const score = i % 2 === 0 ? { g1: 2, g2: 0 } : { g1: 1, g2: 2 };
      if (!onBehalf) {
        onBehalf = true;
        env.as('Anna');
        await api.reportResult(lid, m.id, score, { asPid: m.p1 });
      } else {
        env.as(env.nameOf(m.p1));
        await api.reportResult(lid, m.id, score);
      }
      env.as(env.nameOf(m.p2));
      const r = await api.reportResult(lid, m.id, score);
      assert(r.status === 'confirmed', `${m.id}: ${r.status}`);
    }
    assert(onBehalf, 'no open match left');
  });
  await expectApiError('round 3 paired again once its matches have results', 'failed-precondition', async () => {
    env.as('Anna');
    await api.pairNextRound(lid, 2, { redo: true });
  });
  await expectApiError('a fourth round in a GP of 3 rounds', 'failed-precondition', async () => {
    env.as('Anna');
    await api.pairNextRound(lid, 2);
  });
  await step('penalty added, removed and added again (API)', async () => {
    env.as('Anna');
    await api.addPenalty(lid, 2, { pid: dario, reason: 'Accordo sul risultato' });
    await api.removePenalty(lid, 2, dario);
    await api.addPenalty(lid, 2, { pid: dario, reason: 'Accordo sul risultato' });
  });
  await step('completeGp 2 (GP 3 created as newGpDoc), then reopenGp 2 (API)', async () => {
    env.as('Anna');
    const final = await api.completeGp(lid, 2);
    // Teams whose decks race GP 2 (with 6 pilots and 8 decks both decks of a team may sit a GP out).
    const decks2 = Object.values((await env.raw(P.gp(lid, 2))).deckByPilot);
    const teams2 = new Set(decks2.map((id) => id.slice(0, id.lastIndexOf('_'))));
    assert(final.matchPoints.join() === '3,2,1,0' && final.pilots.length === 6, JSON.stringify(final));
    assert(final.decks.length === 6 && final.teams.length === teams2.size, `${final.teams.length} teams, ${teams2.size} racing`);
    assert((await env.raw(P.league(lid))).currentGp === 3, 'currentGp 3');
    assert(keysOf(await env.raw(P.gp(lid, 3))) === keysOf(newGpDoc(3)), 'GP 3 shape');
    await api.reopenGp(lid, 2);
    assert((await env.raw(P.league(lid))).currentGp === 2, 'reopened');
  });
  await expectDenied("the previous app's completeGp of the reopened GP 2 (final { pointsTable, rows }; GP 3 exists)", async () => {
    env.as('Anna');
    const gp = await env.raw(P.gp(lid, 2));
    const pointsTable = [10, 6, 3, 1, 0, 0];
    const rows = gp.pilots.map((pid, i) => {
      const deckId = typeof gp.deckByPilot[pid] === 'string' ? gp.deckByPilot[pid] : null;
      const deckOwnerId = deckId ? deckId.slice(0, deckId.lastIndexOf('_')) : null;
      const record = { matchWins: 0, matchLosses: 0, gameWins: 0, gameLosses: 0 };
      return { pid, position: i + 1, points: pointsTable[i] ?? 0, deckId, deckOwnerId, ...record };
    });
    await db.batch([
      { type: 'update', path: P.gp(lid, 2), data: { status: 'completed', final: { pointsTable, rows }, completedAt: SERVER_TIME } },
      { type: 'update', path: P.league(lid), data: { currentGp: 3 } },
    ]);
  });
  await expectDenied('owner writes a GP 3 list while GP 2 is reopened (GP 3 in development)', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 3), await listData(`${dario}_2`, dario, 3, dario, DECKS[7]));
  });
  await step('completeGp 2 again (API)', async () => {
    env.as('Anna');
    await api.completeGp(lid, 2);
    assert((await env.raw(P.gp(lid, 3))).status === 'development', 'GP 3 open');
  });
  await expectDenied('a player reports after the GP is completed', async () => {
    const m = await env.raw(P.match(lid, mA.id));
    env.as(env.nameOf(mA.p1));
    const patch = reportPatch(m, mA.p1, { g1: 2, g2: 1 }, { status: 'confirmed', confirmedAt: m.confirmedAt });
    await db.updateDoc(P.match(lid, mA.id), patch);
  });

  // ---------------------------------------------------------------- GP 3 and GP 4
  /**
   * Plays GP n: the organizer opens the draft (standings order) and picks for every pilot the first deck allowed,
   * starts the race (checks its requests), marks `absent` absent, sets every result and pairs the Swiss rounds,
   * then completes the GP. Returns the time of the startDraft request.
   */
  async function playGp(n, absent) {
    env.as('Anna');
    let from = db.stats.requests.length;
    await api.startDraft(lid, n);
    const drafted = env.requestsSince(from);
    for (const pid of (await env.raw(P.gp(lid, n))).draftOrder) {
      await api.makePick(lid, n, allowedDecks(await env.raw(P.gp(lid, n)), pid).decks[0], { pid });
    }
    from = db.stats.requests.length;
    const first = await api.startRace(lid, n);
    checkRaceRequests(env.requestsSince(from), lid, n, first.matches.length);
    await checkRaceState(lid, n);
    if (absent) assert((await api.markAbsent(lid, n, absent)).length === 1, 'markAbsent');
    for (let round = 1; round <= 3; round++) {
      if (round > 1) await api.pairNextRound(lid, n);
      for (const m of await gpMatches(lid, n)) {
        if (!settled(m)) await api.adminSetResult(lid, m.id, { g1: 2, g2: 1 });
      }
    }
    await api.completeGp(lid, n);
    return drafted[drafted.length - 1].time;
  }
  await step('GP 3: reveal planned for tomorrow; startDraft publishes the lists now (revealAt = server time); played with an absence (API)', async () => {
    env.as('Carla');
    await api.saveDecklist(lid, { deckId: `${carla}_2`, text: changedText(DECKS[5], 3) });
    env.as('Anna');
    const planned = env.now() + DAY;
    await api.setGpSchedule(lid, 3, { revealAt: planned });
    assert(env.revealAt(lid, 3) === planned, 'planned reveal');
    const draftedAt = await playGp(3, elena);
    assert(env.revealAt(lid, 3) === draftedAt, `revealAt ${env.revealAt(lid, 3)}, request time ${draftedAt}`);
  });
  await step('GP 4: startDraft with no reveal time publishes the lists now; GP 4 played, the league is finished (API)', async () => {
    env.as('Anna');
    assert(env.revealAt(lid, 4) === null, 'GP 4 reveal already set');
    const draftedAt = await playGp(4, null);
    assert(env.revealAt(lid, 4) === draftedAt, 'revealAt is not the request time');
    const league = await env.raw(P.league(lid));
    assert(league.status === 'finished' && league.currentGp === 4, JSON.stringify(league));
  });
  await step('reopen the last GP of a finished season and complete it again; penalty on a completed GP (API)', async () => {
    env.as('Anna');
    await api.reopenGp(lid, 4);
    assert((await env.raw(P.league(lid))).status === 'active', 'active again');
    await api.completeGp(lid, 4);
    await api.addPenalty(lid, 1, { pid: carla, reason: 'Concessione' });
    await api.removePenalty(lid, 1, carla);
  });
  await expectDenied('self-join of a finished league (right code)', async () => {
    env.as('Nico');
    await joinBatch({ joinedGp: 5 });
  });

  // ---------------------------------------------------------------- organizers and ownership
  await step('owner adds Bruno as organizer (API); Bruno renames the league (API)', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { adminUids: [anna, bruno] });
    env.as('Bruno');
    await api.updateLeague(lid, { name: 'Campionato di Bruno e Anna' });
    await api.updateParticipant(lid, carla, { displayName: 'Carla' });
  });
  await expectDenied('co-organizer changes the organizers', async () => {
    env.as('Bruno');
    await db.updateDoc(P.league(lid), { adminUids: [bruno] });
  });
  await expectDenied('owner removes himself from the organizers', async () => {
    env.as('Anna');
    await db.updateDoc(P.league(lid), { adminUids: [bruno] });
  });
  await expectDenied('organizer changes the owner', async () => {
    env.as('Bruno');
    await db.updateDoc(P.league(lid), { ownerUid: bruno });
  });
  await expectDenied('organizer changes createdAt', async () => {
    env.as('Anna');
    await db.updateDoc(P.league(lid), { createdAt: SERVER_TIME });
  });
  await expectDenied('co-organizer deletes the league', async () => {
    env.as('Bruno');
    await db.deleteDoc(P.league(lid));
  });
  await expectDenied('signed-out user reports a result', async () => {
    await env.signOut();
    await db.updateDoc(P.match(lid, matches[0].id), { status: 'confirmed' });
  });
  await step('owner removes Bruno from the organizers (API)', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { adminUids: [anna] });
  });

  // ============================================================================ league 2: before the season
  // Every constructor of league 2 has an account and is not an organizer, but Max (managed); Zoe (the organizer)
  // only drives.
  let lid2 = null;
  let code2 = null;
  const zoe = env.as('Zoe');
  await step('Zoe creates a league without playing, then joins it herself as a pilot (organizer self path)', async () => {
    env.as('Zoe');
    lid2 = await api.createLeague({ name: 'Lega di Zoe', organizerPlays: false });
    code2 = await api.getInviteCode(lid2);
    await api.joinLeague(lid2, code2, { displayName: 'Zoe', isConstructor: false });
    const p = await env.raw(P.participant(lid2, zoe));
    assert(p && p.isConstructor === false && p.joinedGp === 1, JSON.stringify(p));
  });
  if (!lid2) {
    finish(env);
    return;
  }
  const join2 = (options) => joinBatch({ l: lid2, c: code2, joinedGp: 1, ...options });
  // Self-join before the season, GP 1 in development and not revealed: only the attacked guard refuses each.
  await expectDenied('self-join with a wrong code', async () => {
    env.as('Nico');
    await join2({ c: 'WRONGCODE2' });
  });
  await expectDenied('self-join without writing the join request', async () => {
    env.as('Nico');
    await join2({ withRequest: false });
  });
  await expectDenied('self-join from GP 2 while GP 1 is in development', async () => {
    env.as('Nico');
    await join2({ joinedGp: 2 });
  });
  await expectDenied('self-join as a managed participant', async () => {
    env.as('Nico');
    await join2({ managed: true });
  });
  await expectDenied('self-join creating someone else', async () => {
    env.as('Nico');
    await join2({ pid: 'someoneElse' });
  });
  await expectDenied('self-join with uid of another user', async () => {
    env.as('Nico');
    await join2({ uidField: zoe });
  });
  await step('Omar with a wrong code: the batch is denied and mapped to the invite message', async () => {
    const omar = env.as('Omar');
    let error = null;
    try {
      await api.joinLeague(lid2, 'ABCDEFGHJK', { displayName: 'Omar' });
    } catch (e) {
      error = e;
    }
    assert(error && error.code === 'permission-denied' && /invito/.test(error.message), error && error.message);
    assert(!(await env.raw(P.participant(lid2, omar))), 'no participant');
    assert(!(await env.raw(P.joinRequest(lid2, omar))), 'no join request');
  });
  await step('ALLOW a user writes only his join request (right code) while registrations are open', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid2, nico), { code: code2, at: SERVER_TIME });
  });
  await step('organizer closes the registrations (API)', async () => {
    env.as('Zoe');
    await api.updateLeague(lid2, { registrationOpen: false });
  });
  await expectDenied('self-join while registrations are closed (right code)', async () => {
    env.as('Nico');
    await join2({});
  });
  await expectDenied('participant written alone after registrations closed (join request already there)', async () => {
    env.as('Nico');
    await join2({ withRequest: false });
  });
  await step('organizer reopens the registrations (API)', async () => {
    env.as('Zoe');
    await api.updateLeague(lid2, { registrationOpen: true });
  });
  const yuri = env.as('Yuri');
  const walt = env.as('Walt');
  const tina = env.as('Tina');
  const sam = env.as('Sam');
  const xena = env.as('Xena');
  const rita = env.as('Rita');
  let max = null;
  let ugo = null;
  await step('pre-season: joins (code checked by the rules), managed participants, role changes (API)', async () => {
    env.as('Yuri');
    await api.joinLeague(lid2, code2.toLowerCase(), { displayName: 'Yuri', isConstructor: true });
    for (const name of ['Walt', 'Tina', 'Sam', 'Rita']) {
      env.as(name);
      await api.joinLeague(lid2, code2, { displayName: name, isConstructor: true });
    }
    env.as('Xena');
    await api.joinLeague(lid2, code2, { displayName: 'Xena', isConstructor: false });
    env.as('Zoe');
    max = await api.addManagedParticipant(lid2, { displayName: 'Max', isConstructor: true });
    ugo = await api.addManagedParticipant(lid2, { displayName: 'Ugo' });
    assert(/^m_[A-Za-z0-9]{20}$/.test(max) && /^m_[A-Za-z0-9]{20}$/.test(ugo), `${max} ${ugo}`);
    await api.updateParticipant(lid2, ugo, { active: false });
    await api.updateParticipant(lid2, ugo, { active: true, joinedGp: 1, displayName: 'Ugo R.' });
    await api.updateParticipant(lid2, xena, { isConstructor: true });
    await api.updateParticipant(lid2, xena, { isConstructor: false });
    const p = await env.raw(P.participant(lid2, yuri));
    assert(p.isConstructor === true && p.joinedGp === 1 && p.managed === false, JSON.stringify(p));
  });
  await step("settings over the previous app's settings: a partial patch stores the new shape (API)", async () => {
    env.as('Zoe');
    await db.updateDoc(P.league(lid2), { settings: prevSettings() });
    await api.updateLeague(lid2, { settings: { maxChanges: 4, matchPoints: [4, 2, 1, 0], roundsPerGp: 2 } });
    const s = (await env.raw(P.league(lid2))).settings;
    assert(keysOf(s) === keysOf(DEFAULT_SETTINGS), keysOf(s));
    assert(s.maxChanges === 4 && s.matchPoints.join() === '4,2,1,0' && s.roundsPerGp === 2 && s.decksPerConstructor === 2, JSON.stringify(s));
  });
  await expectDenied('organizer writes settings with three match points', async () => {
    env.as('Zoe');
    const s = (await env.raw(P.league(lid2))).settings;
    await db.updateDoc(P.league(lid2), { settings: { ...s, matchPoints: [3, 2, 1] } });
  });
  await expectDenied('organizer writes settings with the match points as text', async () => {
    env.as('Zoe');
    const s = (await env.raw(P.league(lid2))).settings;
    await db.updateDoc(P.league(lid2), { settings: { ...s, matchPoints: '3210' } });
  });
  await expectDenied('organizer writes settings with no rounds per GP', async () => {
    env.as('Zoe');
    const s = (await env.raw(P.league(lid2))).settings;
    await db.updateDoc(P.league(lid2), { settings: { ...s, roundsPerGp: 0 } });
  });
  await expectDenied('organizer writes settings with the rounds per GP as text', async () => {
    env.as('Zoe');
    const s = (await env.raw(P.league(lid2))).settings;
    await db.updateDoc(P.league(lid2), { settings: { ...s, roundsPerGp: '2' } });
  });
  // Deck creation before the GP 1 reveal: Walt is a constructor, so only the attacked guard
  // refuses each write.
  const waltDeck = (extra) => deckData(walt, 1, extra);
  await expectDenied('deck created with receipts already filled', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_1`), waltDeck({ submissions: { 1: receipt('f'.repeat(64), walt) } }));
  });
  await expectDenied('deck created withdrawn', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_1`), waltDeck({ active: false }));
  });
  await expectDenied('deck created with a client createdAt', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_1`), waltDeck({ createdAt: env.now() }));
  });
  await expectDenied('deck created under an id that does not match the slot', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_2`), waltDeck({}));
  });
  await expectDenied('deck created in slot 0', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_0`), deckData(walt, 0));
  });
  await expectDenied('deck created in slot 3 (decksPerConstructor 2)', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_3`), deckData(walt, 3));
  });
  await expectDenied('deck created with a Moxfield link on it', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_1`), waltDeck({ moxfieldUrl: 'https://moxfield.com/decks/walt1' }));
  });
  await expectDenied('player creates a deck for another constructor', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${yuri}_2`), deckData(yuri, 2));
  });
  await expectDenied('pilot-only participant creates a deck', async () => {
    env.as('Xena');
    await db.setDoc(P.deck(lid2, `${xena}_1`), deckData(xena, 1));
  });
  await expectDenied('non-participant creates a deck', async () => {
    env.as('Nico');
    await db.setDoc(P.deck(lid2, `${nico}_1`), deckData(nico, 1));
  });
  // League 2 decks: Yuri DECKS[0..1], Walt [2..3], Tina [4..5], Sam [6..7]; Max (managed) reuses [0..1].
  const builders2 = [
    ['Yuri', yuri],
    ['Walt', walt],
    ['Tina', tina],
    ['Sam', sam],
  ];
  const deckOf2 = new Map();
  for (const [i, [, pid]] of builders2.entries()) {
    for (const slot of [1, 2]) deckOf2.set(`${pid}_${slot}`, DECKS[i * 2 + slot - 1]);
  }
  const ownerName2 = (deckId) => builders2.find(([, pid]) => deckId.startsWith(`${pid}_`))[0];
  await step('pre-season decks: owners create theirs (a Moxfield link is ignored), the organizer the managed constructor\'s with a hidden list (API)', async () => {
    for (const [name, pid] of builders2) {
      env.as(name);
      for (const slot of [1, 2]) {
        const args = { ownerId: pid, slot, name: `${name} ${slot}` };
        if (slot === 1) args.moxfieldUrl = 'moxfield.com/decks/x1';
        await api.saveDeckMeta(lid2, args);
      }
    }
    assert(!('moxfieldUrl' in (await env.raw(P.deck(lid2, `${walt}_1`)))), 'link stored on the new deck');
    env.as('Zoe');
    for (const slot of [1, 2]) await api.saveDeckMeta(lid2, { ownerId: max, slot, name: `Max ${slot}` });
    await api.saveDecklist(lid2, { deckId: `${max}_1`, text: DECKS[0].text, moxfieldUrl: 'moxfield.com/decks/max1' });
    env.as('Yuri');
    assert((await api.getDecklist(lid2, `${max}_1`, 1)).hidden === true, 'hidden managed list');
    env.as('Zoe');
    const own = await api.getDecklist(lid2, `${max}_1`, 1);
    assert(Array.isArray(own.main) && own.moxfieldUrl === 'https://moxfield.com/decks/max1', 'organizer sees what she submitted');
  });
  await expectDenied('player renames another constructor deck', async () => {
    env.as('Walt');
    await db.updateDoc(P.deck(lid2, `${yuri}_1`), { name: 'Rubato da Walt' });
  });
  await expectApiError('a deck for a pilot-only participant', 'failed-precondition', async () => {
    env.as('Zoe');
    await api.saveDeckMeta(lid2, { ownerId: xena, slot: 1, name: 'Xena 1' });
  });
  await step('organizer turns Yuri into a pilot before the reveal (API)', async () => {
    env.as('Zoe');
    await api.updateParticipant(lid2, yuri, { isConstructor: false });
  });
  await expectDenied('a former constructor renames his deck', async () => {
    env.as('Yuri');
    await db.updateDoc(P.deck(lid2, `${yuri}_2`), { name: 'Yuri Secondo' });
  });
  await expectApiError('a former constructor renames his deck', 'failed-precondition', async () => {
    env.as('Yuri');
    await api.saveDeckMeta(lid2, { ownerId: yuri, slot: 2, name: 'Yuri Secondo' });
  });
  await step('organizer makes Yuri a constructor again; Yuri renames deck 2 before the reveal (API)', async () => {
    env.as('Zoe');
    await api.updateParticipant(lid2, yuri, { isConstructor: true });
    env.as('Yuri');
    await api.saveDeckMeta(lid2, { ownerId: yuri, slot: 2, name: 'Yuri Secondo' });
  });

  // ---------------------------------------------------------------- league 2: GP 1 lists, draft and race
  // League 2 plays GPs of 2 Swiss rounds with match points 4-2-1-0. `late` gets no GP 1 list: it stays out of the
  // GP 1 draft (and from GP 2 on only an organizer can deliver its first list).
  const late = `${sam}_2`;
  const lateName = 'Sam';
  await step("organizer withdraws Walt's deck 2 and puts it back in before the season (API)", async () => {
    env.as('Zoe');
    await api.setDeckActive(lid2, `${walt}_2`, false);
    assert((await env.raw(P.deck(lid2, `${walt}_2`))).active === false, 'not withdrawn');
    await api.setDeckActive(lid2, `${walt}_2`, true);
  });
  const listed1 = [...deckOf2.keys()].filter((id) => id !== late);
  await step('owners deliver the GP 1 lists of their decks but one, one with a Moxfield link (API)', async () => {
    for (const deckId of listed1) {
      env.as(ownerName2(deckId));
      const moxfieldUrl = deckId === listed1[0] ? 'https://www.moxfield.com/decks/first-1' : '';
      const r = await api.saveDecklist(lid2, { deckId, text: deckOf2.get(deckId).text, moxfieldUrl });
      assert(r.changes === null, `changes ${r.changes}`);
    }
    env.as('Walt');
    assert((await api.getDecklist(lid2, `${tina}_1`, 1)).hidden === true, 'a GP 1 list is visible before the reveal');
  });
  await expectApiError('the GP 1 draft with 9 pilots and 8 decks with a list', 'failed-precondition', async () => {
    env.as('Zoe');
    await api.startDraft(lid2, 1);
  }, (e) => assert(/Mazzi insufficienti/.test(e.message), e.message));
  await step('organizer deactivates Rita and Max: 7 pilots for the 8 decks with a list (API)', async () => {
    env.as('Zoe');
    await api.updateParticipant(lid2, rita, { active: false });
    await api.updateParticipant(lid2, max, { active: false });
  });
  let order1 = [];
  await step('organizer starts the GP 1 draft: dice order of the 7 pilots, the 8 decks with a list, the lists published now (API)', async () => {
    env.as('Zoe');
    const from = db.stats.requests.length;
    const r = await api.startDraft(lid2, 1);
    const reqs = env.requestsSince(from);
    const gp = await env.raw(P.gp(lid2, 1));
    assert(gp.status === 'draft' && gp.orderMethod === 'dice' && gp.draftOrder.length === 7 && canon(gp.draftOrder) === canon(r.order), JSON.stringify(gp));
    assert(Object.keys(gp.dice).length === 7, `dice ${JSON.stringify(gp.dice)}`);
    assert(canon(gp.draftDecks) === canon([...listed1, `${max}_1`].sort()), `draftDecks ${gp.draftDecks}`);
    assert(Object.values(gp.driven || {}).every((ids) => ids.length === 0), 'decks driven before GP 1');
    assert(env.revealAt(lid2, 1) === reqs[reqs.length - 1].time, 'revealAt is not the request time');
    order1 = gp.draftOrder;
  });
  await expectDenied('owner writes the GP 1 list + receipt of a deck left out of the draft', async () => {
    env.as(lateName);
    await writeListAndReceipt(db, lid2, late, sam, 1, sam, deckOf2.get(late), {}, { changes: null });
  });
  await expectApiError('owner delivers the GP 1 list of a deck left out of the draft', 'failed-precondition', async () => {
    env.as(lateName);
    await api.saveDecklist(lid2, { deckId: late, text: deckOf2.get(late).text });
  });
  await step('every pilot picks a deck, the organizer for the managed pilot Ugo (API)', async () => {
    for (const pid of order1) {
      const deckId = allowedDecks(await env.raw(P.gp(lid2, 1)), pid).decks[0];
      if (pid === ugo) {
        env.as('Zoe');
        await api.makePick(lid2, 1, deckId, { pid });
      } else {
        env.as(env.nameOf(pid));
        await api.makePick(lid2, 1, deckId);
      }
    }
    const gp = await env.raw(P.gp(lid2, 1));
    assert(gp.picks.length === 7 && new Set(gp.pickedDeckIds).size === 7, `${gp.picks.length} picks`);
  });
  let first1 = null;
  await step('startRace interrupted before the GP update: round 1 written (3 matches, a bye), GP 1 still in draft (API)', async () => {
    env.as('Zoe');
    const lost = Object.assign(new Error('Connessione persa (simulata).'), { code: 'unavailable' });
    db.failNextCommit((ops) => ops.some((op) => op.path === P.gp(lid2, 1)), lost);
    let error = null;
    try {
      await api.startRace(lid2, 1);
    } catch (e) {
      error = e;
    }
    assert(error === lost, `expected the simulated failure, got ${error && error.message}`);
    assert((await env.raw(P.gp(lid2, 1))).status === 'draft', 'the GP left the draft');
    const written = await gpMatches(lid2, 1);
    assert(written.length === 3, `matches of the interrupted start: ${written.length}`);
    [first1] = written;
  });
  if (!first1) {
    finish(env);
    return;
  }
  await expectApiError('a result while GP 1 is not racing', 'failed-precondition', async () => {
    env.as('Zoe');
    await api.adminSetResult(lid2, first1.id, { g1: 2, g2: 0 });
  });
  await expectApiError('the next round while GP 1 is not racing', 'failed-precondition', async () => {
    env.as('Zoe');
    await api.pairNextRound(lid2, 1);
  });
  await step('ALLOW organizer leftovers written directly: a match of another round, a result on an interrupted match', async () => {
    env.as('Zoe');
    await db.setDoc(P.match(lid2, 'g1-r9-Z'), newMatchData({ ...first1, round: 9, table: 'Z' }));
    const at = env.now();
    await db.updateDoc(P.match(lid2, first1.id), {
      g1: 2,
      g2: 0,
      status: 'confirmed',
      adminResult: { g1: 2, g2: 0, at, by: zoe },
      confirmedAt: at,
      updatedAt: at,
      updatedBy: zoe,
    });
  });
  await step('startRace again: the 4 stale matches deleted first, round 1 written, then the GP (API)', async () => {
    env.as('Zoe');
    const revealed = env.revealAt(lid2, 1);
    const from = db.stats.requests.length;
    const first = await api.startRace(lid2, 1);
    checkRaceRequests(env.requestsSince(from), lid2, 1, 3, 4);
    assert(first.matches.length === 3 && first.bye, JSON.stringify(first));
    await checkRaceState(lid2, 1);
    assert(env.revealAt(lid2, 1) === revealed, 'revealAt rewritten');
  });
  await step('both pilots of a round 1 match marked absent: a double forfeit 0-0 (API, one transaction each)', async () => {
    env.as('Zoe');
    const [between] = await gpMatches(lid2, 1);
    const [a, b] = [between.p1, between.p2];
    let from = db.stats.requests.length;
    const first = await api.markAbsent(lid2, 1, a);
    assert(first.length === 1 && env.requestsSince(from).length === 1 && env.lastRequest().ops.length === 2, `${first.length} forfeits`);
    from = db.stats.requests.length;
    const second = await api.markAbsent(lid2, 1, b);
    assert(second.length === 1 && env.requestsSince(from).length === 1, `${second.length} forfeits`);
    const stored = await env.raw(P.match(lid2, between.id));
    assert(canon([...forfeitOf(stored)].sort()) === canon([a, b].sort()) && stored.g1 === 0 && stored.g2 === 0, JSON.stringify(stored));
    assert(canon([...(await env.raw(P.gp(lid2, 1))).absent].sort()) === canon([a, b].sort()), 'gp.absent');
  });
  await step('league 2 GP 1: the other results, round 2 without the absent pilots, completed after its 2 rounds; GP 2 opens (API)', async () => {
    env.as('Zoe');
    for (const m of await gpMatches(lid2, 1)) if (!settled(m)) await api.adminSetResult(lid2, m.id, { g1: 2, g2: 1 });
    const second = await api.pairNextRound(lid2, 1);
    assert(second.round === 2 && second.matches.length === 2 && second.bye, JSON.stringify(second));
    for (const m of await gpMatches(lid2, 1)) if (!settled(m)) await api.adminSetResult(lid2, m.id, { g1: 2, g2: 1 });
    let refused = null;
    await api.pairNextRound(lid2, 1).catch((e) => (refused = e.code));
    assert(refused === 'failed-precondition', `a third round: ${refused}`);
    const final = await api.completeGp(lid2, 1);
    assert(final.matchPoints.join() === '4,2,1,0', `match points ${final.matchPoints}`);
    assert((await api.getLeague(lid2)).currentGp === 2, 'GP 2 current');
  });

  // ---------------------------------------------------------------- league 2: a late deck at GP 2
  // The deck left out of the GP 1 draft got no GP 1 list: from GP 2 on only an organizer can deliver its first list.
  {
    const lateOwner = env.uid(lateName);
    const lateDeck = deckOf2.get(late);
    await expectDenied('owner writes the GP 2 list + receipt of a deck without earlier lists', async () => {
      env.as(lateName);
      await writeListAndReceipt(db, lid2, late, lateOwner, 2, lateOwner, lateDeck, {}, { changes: null });
    });
    await expectDenied('owner writes only the GP 2 list of a deck without earlier lists', async () => {
      env.as(lateName);
      await db.setDoc(P.decklist(lid2, late, 2), await listData(late, lateOwner, 2, lateOwner, lateDeck));
    });
    await expectApiError('owner delivers a deck without earlier lists at GP 2', 'failed-precondition', async () => {
      env.as(lateName);
      await api.saveDecklist(lid2, { deckId: late, text: lateDeck.text });
    });
    const developed = listed1[0];
    const devName = ownerName2(developed);
    const devOwner = env.uid(devName);
    await step('ALLOW owner writes the GP 2 list + receipt of a deck with a GP 1 list', async () => {
      env.as(devName);
      const deck = deckOf2.get(developed);
      await writeListAndReceipt(db, lid2, developed, devOwner, 2, devOwner, deck, { moxfieldUrl: 'https://moxfield.com/decks/dev-gp2' });
    });
    await step('organizer forces the late deck in at GP 2 (API, first version: changes null)', async () => {
      env.as('Zoe');
      const r = await api.saveDecklist(lid2, { deckId: late, text: lateDeck.text, moxfieldUrl: 'moxfield.com/decks/late2' });
      assert(r.changes === null, `${r.changes}`);
      assert((await env.raw(P.decklist(lid2, late, 2))).moxfieldUrl === 'https://moxfield.com/decks/late2', 'forced link');
    });
    await expectDenied('owner rewrites the GP 2 list of a deck forced in at GP 2', async () => {
      env.as(lateName);
      await writeListAndReceipt(db, lid2, late, lateOwner, 2, lateOwner, lateDeck, {}, { changes: 0 });
    });
    await expectApiError('owner changes a deck forced in at GP 2', 'failed-precondition', async () => {
      env.as(lateName);
      await api.saveDecklist(lid2, { deckId: late, text: lateDeck.text });
    });
    await step('owner develops a deck with its GP 1 list at GP 2 (API)', async () => {
      env.as(devName);
      const text = changedText(deckOf2.get(developed), 2);
      const r = await api.saveDecklist(lid2, { deckId: developed, text, moxfieldUrl: 'https://www.moxfield.com/decks/w1' });
      assert(r.changes === 2 && r.moxfieldUrl === 'https://moxfield.com/decks/w1', JSON.stringify([r.changes, r.moxfieldUrl]));
    });
  }

  // ============================================================================ league 3: the previous app's championship
  // A championship created with the first version of the app (observed on the live site): settings with
  // pointsByPilots and no matchPoints, GP 1 in its shape (no decks in the draft, no byes, no absences),
  // constructors with their decks and GP 1 receipts, registrations open. The first version keeps registering
  // players and lists on the new rules (its writes are the same), its GP documents are refused; the championship
  // drafts and plays GP 1 with the new app.
  let lid3 = null;
  let code3 = null;
  const gino = env.as('Gino');
  await step("league 3 as the previous app left it: settings with pointsByPilots, GP 1 with the draft fields (its organizer's writes are allowed)", async () => {
    env.as('Gino');
    lid3 = await api.createLeague({ name: 'Campionato in corso', displayName: 'Gino' });
    code3 = await api.getInviteCode(lid3);
    await db.updateDoc(P.league(lid3), { settings: prevSettings() });
    await db.setDoc(P.gp(lid3, 1), prevGpDoc(1));
    const league = await env.raw(P.league(lid3));
    assert(
      keysOf(league.settings) === 'decksPerConstructor,gpCount,maxChanges,maxCopies,maxSide,minMain,pointsByPilots,sets',
      keysOf(league.settings)
    );
    const gp1 = await env.raw(P.gp(lid3, 1));
    assert(
      keysOf(gp1) ===
        'completedAt,date,deckByPilot,dice,draftOrder,final,number,orderMethod,penalties,pickedDeckIds,picks,pilots,revealAt,startedAt,status,tiebreaks',
      keysOf(gp1)
    );
    assert(gp1.revealAt === null && gp1.status === 'development' && league.registrationOpen === true, 'GP 1 / registrations');
    assert((await api.getLeague(lid3)).settings.matchPoints.join() === '3,2,1,0', 'normalized match points');
  });
  if (!lid3) {
    finish(env);
    return;
  }
  const ivo = env.as('Ivo');
  const luca = env.as('Luca');
  const hana = env.as('Hana');
  const kai = env.as('Kai');
  // League 3 decks: Gino DECKS[0..1], Ivo [2..3], Kai [4..5], Luca [6..7] (Luca's added late by the organizer).
  await step('three constructors, one without decks yet; decks with GP 1 receipts (changes null) (API)', async () => {
    for (const name of ['Ivo', 'Luca']) {
      env.as(name);
      await api.joinLeague(lid3, code3, { displayName: name, isConstructor: true });
    }
    for (const [i, [name, pid]] of [['Gino', gino], ['Ivo', ivo]].entries()) {
      env.as(name);
      for (const slot of [1, 2]) {
        const deckId = await api.saveDeckMeta(lid3, { ownerId: pid, slot, name: `${name} ${slot}` });
        await api.saveDecklist(lid3, { deckId, text: DECKS[i * 2 + slot - 1].text });
      }
    }
    const deck = await env.raw(P.deck(lid3, `${ivo}_1`));
    assert(keysOf(deck) === 'active,createdAt,name,ownerId,slot,submissions', keysOf(deck));
    assert(deck.submissions[1].changes === null, 'first receipt');
  });
  await step("ALLOW the previous app's registrations and lists: a pilot joins, a constructor joins and delivers a deck (same documents)", async () => {
    env.as('Hana');
    await joinBatch({ who: hana, name: 'Hana', l: lid3, c: code3, joinedGp: 1, withUser: true });
    env.as('Kai');
    await joinBatch({ who: kai, name: 'Kai', l: lid3, c: code3, joinedGp: 1, isConstructor: true, withUser: true });
    assert((await env.raw(P.user(kai))).leagues.includes(lid3), 'users/kai');
    await db.setDoc(P.deck(lid3, `${kai}_1`), deckData(kai, 1, { name: 'Kai 1' }));
    await writeListAndReceipt(db, lid3, `${kai}_1`, kai, 1, kai, DECKS[4], {}, { changes: null });
  });
  await step("ALLOW the previous app's settings save and GP schedule (settings with pointsByPilots)", async () => {
    env.as('Gino');
    await db.updateDoc(P.league(lid3), { name: 'Campionato in corso 2026', registrationOpen: true, settings: prevSettings() });
    await db.updateDoc(P.gp(lid3, 1), { date: '2026-02-01T21:00' });
  });
  await step('the new app closes and reopens the registrations, Kai delivers his second deck: the old settings stay (API)', async () => {
    env.as('Gino');
    await api.updateLeague(lid3, { registrationOpen: false });
    await api.updateLeague(lid3, { registrationOpen: true });
    env.as('Kai');
    const deckId = await api.saveDeckMeta(lid3, { ownerId: kai, slot: 2, name: 'Kai 2' });
    await api.saveDecklist(lid3, { deckId, text: DECKS[5].text });
    const settings = (await env.raw(P.league(lid3))).settings;
    assert('pointsByPilots' in settings && !('matchPoints' in settings), keysOf(settings));
  });
  await step('GP 1 lists revealed; Vera joins after the reveal: pilot only (API)', async () => {
    env.as('Gino');
    await api.setGpSchedule(lid3, 1, { revealAt: env.now() + MINUTE });
    env.tick(2 * MINUTE);
    const vera = env.as('Vera');
    await api.joinLeague(lid3, code3, { displayName: 'Vera', isConstructor: true });
    const p = await env.raw(P.participant(lid3, vera));
    assert(p.joinedGp === 1 && p.isConstructor === false, JSON.stringify(p));
  });
  await expectDenied('self-join as constructor after the GP 1 reveal', async () => {
    env.as('Nico');
    await joinBatch({ l: lid3, c: code3, isConstructor: true, joinedGp: 1 });
  });
  await expectDenied('owner renames a deck after the GP 1 reveal', async () => {
    env.as('Ivo');
    await db.updateDoc(P.deck(lid3, `${ivo}_2`), { name: 'Ivo Nuovo' });
  });
  await expectDenied('constructor creates a new deck after the GP 1 reveal', async () => {
    env.as('Luca');
    await db.setDoc(P.deck(lid3, `${luca}_1`), deckData(luca, 1));
  });
  await expectApiError('constructor creates a new deck after the GP 1 reveal', 'failed-precondition', async () => {
    env.as('Luca');
    await api.saveDeckMeta(lid3, { ownerId: luca, slot: 1, name: 'Luca 1' });
  });
  await step("organizer adds Luca's late decks after the GP 1 reveal and forces their GP 1 lists (API)", async () => {
    env.as('Gino');
    for (const slot of [1, 2]) {
      const deckId = await api.saveDeckMeta(lid3, { ownerId: luca, slot, name: `Luca ${slot}` });
      const r = await api.saveDecklist(lid3, { deckId, text: DECKS[5 + slot].text });
      assert(r.changes === null, `${r.changes}`);
    }
  });
  const prevCreateLeague = (l, uid, gp1) => [
    {
      type: 'set',
      path: P.league(l),
      data: {
        name: 'Lega della versione precedente',
        ownerUid: uid,
        adminUids: [uid],
        createdAt: SERVER_TIME,
        status: 'active',
        registrationOpen: true,
        currentGp: 1,
        settings: prevSettings(),
      },
    },
    { type: 'set', path: P.invite(l), data: { code: 'ABCDEFGHJK' } },
    { type: 'set', path: P.gp(l, 1), data: gp1 },
    {
      type: 'set',
      path: P.participant(l, uid),
      data: { uid, displayName: 'Gino', isConstructor: true, active: true, managed: false, joinedAt: SERVER_TIME, joinedGp: 1 },
    },
    { type: 'set', path: P.user(uid), data: { displayName: 'Gino', leagues: arrayUnion(l) }, merge: true },
  ];
  await expectDenied("the previous app's createLeague (GP 1 in its shape)", async () => {
    env.as('Gino');
    await db.batch(prevCreateLeague('prevAppLeague1', gino, prevGpDoc(1)));
  });
  await step("ALLOW the same batch with the new GP 1: the previous app's settings are accepted", async () => {
    env.as('Gino');
    await db.batch(prevCreateLeague('prevAppLeague2', gino, newGpDoc(1)));
  });
  await expectDenied("the previous app's makePick while GP 1 is in development", async () => {
    env.as('Ivo');
    await db.updateDoc(P.gp(lid3, 1), {
      picks: [{ pid: ivo, deckId: `${ivo}_1`, at: env.now(), by: ivo }],
      pickedDeckIds: [`${ivo}_1`],
    });
  });
  await step('league 3: the GP 1 draft over the GP fields of the first version: dice order, every pilot picks (API)', async () => {
    env.as('Gino');
    await api.startDraft(lid3, 1);
    const gp = await env.raw(P.gp(lid3, 1));
    assert(gp.status === 'draft' && gp.draftOrder.length === 6 && gp.draftDecks.length === 8, JSON.stringify(gp));
    for (const pid of gp.draftOrder) {
      env.as(env.nameOf(pid));
      await api.makePick(lid3, 1, allowedDecks(await env.raw(P.gp(lid3, 1)), pid).decks[0]);
    }
  });
  let matches3 = [];
  await step('league 3: startRace of GP 1 adds the fields of the Swiss rounds, the lists already public stay so (API)', async () => {
    env.as('Gino');
    const revealed = env.revealAt(lid3, 1);
    const from = db.stats.requests.length;
    matches3 = (await api.startRace(lid3, 1)).matches;
    checkRaceRequests(env.requestsSince(from), lid3, 1, matches3.length);
    await checkRaceState(lid3, 1);
    const gp = await env.raw(P.gp(lid3, 1));
    assert(Object.keys(newGpDoc(1)).every((k) => k in gp), keysOf(gp));
    assert(env.revealAt(lid3, 1) === revealed, 'revealAt rewritten');
  });
  await expectDenied("the previous app's match (no decks, no forfeit) created by the organizer", async () => {
    env.as('Gino');
    const { d1, d2, forfeit, ...old } = newMatchData({ gp: 1, round: 9, table: 'A', p1: ivo, p2: kai, d1: 'x', d2: 'y' });
    await db.setDoc(P.match(lid3, 'g1-r9-A'), old);
  });
  await step('league 3 GP 1: Hana leaves (a forfeit), reports by two players, the rest by the organizer over 3 rounds, completed; GP 2 opens (API)', async () => {
    env.as('Gino');
    assert((await api.markAbsent(lid3, 1, hana)).length === 1, 'forfeit of Hana');
    const reported = matches3.find((m) => [m.p1, m.p2].every((p) => [ivo, kai, luca, gino].includes(p)));
    if (reported) {
      for (const pid of [reported.p1, reported.p2]) {
        env.as(env.nameOf(pid));
        await api.reportResult(lid3, reported.id, { g1: 2, g2: 1 });
      }
    }
    env.as('Gino');
    for (let round = 1; round <= 3; round++) {
      if (round > 1) await api.pairNextRound(lid3, 1);
      for (const m of await gpMatches(lid3, 1)) if (!settled(m)) await api.adminSetResult(lid3, m.id, { g1: 0, g2: 2 });
    }
    const final = await api.completeGp(lid3, 1);
    assert(final.matchPoints.join() === '3,2,1,0', `match points ${final.matchPoints}`);
    assert(keysOf(await env.raw(P.gp(lid3, 2))) === keysOf(newGpDoc(2)), 'GP 2 shape');
    const league = await env.raw(P.league(lid3));
    assert(league.currentGp === 2 && 'pointsByPilots' in league.settings && !('matchPoints' in league.settings), JSON.stringify(league));
  });
  await step('league 3 GP 2: Kai develops his deck (1 change, API)', async () => {
    env.as('Kai');
    const r = await api.saveDecklist(lid3, { deckId: `${kai}_1`, text: changedText(DECKS[4], 1) });
    assert(r.changes === 1, `changes ${r.changes}`);
  });

  // ============================================================================ deletion
  let strayList = null;
  await step('ALLOW organizer writes a list version without its receipt, outside the app (deleteLeague must remove it too)', async () => {
    env.as('Anna');
    const deckPaths = db.paths().filter((p) => p.startsWith(`leagues/${lid}/decks/`));
    for (const path of deckPaths) {
      const deck = await env.raw(path);
      const deckId = path.slice(path.lastIndexOf('/') + 1);
      const gp = [1, 2, 3, 4].find((n) => !(String(n) in deck.submissions) && !db.paths().includes(P.decklist(lid, deckId, n)));
      if (gp) {
        strayList = P.decklist(lid, deckId, gp);
        await db.setDoc(strayList, await listData(deckId, deck.ownerId, gp, anna, brunoDeck));
        break;
      }
    }
    assert(strayList && db.paths().includes(strayList), 'no deck without a list version to write');
  });
  await step('owner deletes league 1: batches of at most 19 deletes, then the league on its own (API)', async () => {
    env.as('Anna');
    const existing = new Set(db.paths().filter((p) => p.startsWith(`leagues/${lid}/`)));
    const from = db.stats.requests.length;
    await api.deleteLeague(lid);
    const reqs = env.requestsSince(from);
    const left = db.paths().filter((p) => p === `leagues/${lid}` || p.startsWith(`leagues/${lid}/`));
    assert(left.length === 0, `left: ${left.join(', ')}`);
    assert(!(await env.raw(P.user(anna))).leagues.includes(lid), 'users/anna still lists it');
    const leagueAt = reqs.findIndex((r) => r.ops.some((op) => op.path === P.league(lid)));
    assert(leagueAt >= 0 && reqs[leagueAt].ops.length === 1, 'the league is not deleted on its own');
    const chunks = reqs.slice(0, leagueAt);
    assert(chunks.every((r) => r.ops.length <= DELETE_BATCH && r.ops.every((op) => op.method === 'delete')), 'batches');
    // Every document is deleted once; the other deletes are list versions that may not exist (one per deck and GP).
    const deleted = chunks.flatMap((r) => r.ops.map((op) => op.path));
    const missing = deleted.filter((p) => !existing.has(p));
    assert(new Set(deleted).size === deleted.length, 'a document deleted twice');
    assert(
      deleted.length - missing.length === existing.size && missing.every((p) => p.includes('/decklists/')) && chunks.length > 1,
      `${existing.size} documents, ${deleted.length} deleted (${missing.length} missing) in ${chunks.length} batches`
    );
    assert(reqs.slice(leagueAt + 1).every((r) => r.ops.every((op) => op.path === P.user(anna))), 'writes after the league');
  });
  for (const [l, owner] of [
    [lid2, 'Zoe'],
    [lid3, 'Gino'],
    ['prevAppLeague2', 'Gino'],
  ]) {
    await step(`owner deletes ${l === lid2 ? 'league 2' : l === lid3 ? 'league 3' : "the previous app's league"} (API)`, async () => {
      env.as(owner);
      await api.deleteLeague(l);
      const left = db.paths().filter((p) => p === `leagues/${l}` || p.startsWith(`leagues/${l}/`));
      assert(left.length === 0, `left: ${left.join(', ')}`);
    });
  }

  await checkBudgetsAndCoverage(env);
  finish(env);
}

function describeRequest(r) {
  const kinds = [...new Set(r.ops.map((op) => writeKind(op.method, op.path)))].join(' + ');
  return `${r.label}, ${r.ops.length} write${r.ops.length === 1 ? '' : 's'}: ${kinds}`;
}

async function checkBudgetsAndCoverage(env) {
  const s = env.db.stats;
  await step(`budget: every operation makes at most ${LIMITS.opAccess} document accesses`, async () => {
    assert(s.maxOpAccess <= LIMITS.opAccess, `${s.maxOpAccess} (${s.maxOpAccessAt})`);
    assert(s.maxReadAccess <= LIMITS.opAccess, `read: ${s.maxReadAccess}`);
  });
  await step(`budget: every committed request makes at most ${LIMITS.requestAccess} document accesses (per write)`, async () => {
    const over = s.requests.filter((r) => r.accessSum > LIMITS.requestAccess);
    assert(over.length === 0, over.map((r) => `${r.accessSum} (${describeRequest(r)})`).join('\n'));
  });
  await step(
    `budget: every committed request evaluates at most ${LIMITS.exprBudget} expressions in all (Firestore: ${LIMITS.requestExprs})`,
    async () => {
      const over = s.requests.filter((r) => r.exprs > LIMITS.exprBudget);
      assert(over.length === 0, over.map((r) => `${r.exprs} (${describeRequest(r)})`).join('\n'));
    }
  );
  await step(`budget: function call depth at most ${LIMITS.depth}`, async () => {
    assert(s.maxDepth <= LIMITS.depth, String(s.maxDepth));
  });
  await step('coverage: every allow statement grants at least one request', async () => {
    const used = new Set(s.log.filter((e) => e.allowed).map((e) => e.line));
    const unused = env.rules.allows.filter((a) => !used.has(a.line));
    assert(unused.length === 0, unused.map((a) => `line ${a.line}: allow ${a.methods.join(', ')}`).join('\n'));
  });
  await step('the typed mirror of the rules matches the demo store after every commit', async () => {
    assert(s.mismatches.length === 0, s.mismatches.slice(0, 10).join('\n'));
  });
}

/** Prints the report: the checks, then the statistics of the requests (none when `env` is null). */
function finish(env) {
  if (env) printStats(env.db.stats);
  if (MUTATION !== -1) {
    lines.push(`MUTATION ${MUTATION_PARAM}: ${MUTATIONS[MUTATION] ? MUTATIONS[MUTATION][0] : '(none)'}`);
  }
  lines.push(`MUTATIONS: ${MUTATIONS.length}`);
  const report = ['=== RULES CHECK ===', ...lines, `SUMMARY: ${passed} passed, ${failed} failed`, '=== END ==='];
  document.getElementById('results').textContent = report.join('\n');
  document.title = failed ? `FAIL (${failed})` : `PASS (${passed})`;
}

function printStats(s) {
  const reqs = s.requests;
  const maxBy = (key) => reqs.reduce((best, r) => (!best || r[key] > best[key] ? r : best), null);
  lines.push('');
  lines.push(`STATS: ${s.reads} read evaluations, ${s.writes} write evaluations, ${s.commits} committed requests`);
  lines.push(`STATS: max document accesses in one operation: ${s.maxOpAccess} of ${LIMITS.opAccess} (${s.maxOpAccessAt})`);
  lines.push(`STATS: max document accesses in one read: ${s.maxReadAccess} of ${LIMITS.opAccess}`);
  if (reqs.length > 0) {
    const sum = maxBy('accessSum');
    const distinct = maxBy('distinct');
    const exprs = maxBy('exprs');
    lines.push(
      `STATS: max document accesses in one request, counted per write: ${sum.accessSum} of ${LIMITS.requestAccess} ` +
        `(${describeRequest(sum)})`
    );
    lines.push(`STATS: max distinct document accesses in one request: ${distinct.distinct} (${describeRequest(distinct)})`);
    lines.push(`STATS: max expressions in one operation: ${s.maxOpExprs} (${s.maxOpExprsAt})`);
    lines.push(
      `STATS: max expressions summed over one request: ${exprs.exprs} of ${LIMITS.requestExprs} (${describeRequest(exprs)})`
    );
  }
  lines.push(`STATS: max function call depth: ${s.maxDepth} of ${LIMITS.depth}`);
  const byKind = new Map();
  for (const r of reqs) {
    const kind = [...new Set(r.ops.map((op) => writeKind(op.method, op.path)))].join(' + ');
    const k = byKind.get(kind) || { requests: 0, writes: 0, accessSum: 0, distinct: 0, exprs: 0 };
    k.requests += 1;
    k.writes = Math.max(k.writes, r.ops.length);
    k.accessSum = Math.max(k.accessSum, r.accessSum);
    k.distinct = Math.max(k.distinct, r.distinct);
    k.exprs = Math.max(k.exprs, r.exprs);
    byKind.set(kind, k);
  }
  lines.push(
    'STATS: committed requests by kind, max per column: ' +
      'expressions / writes / accesses counted per write / distinct accesses (requests)'
  );
  for (const [kind, k] of [...byKind].sort((a, b) => b[1].exprs - a[1].exprs || a[0].localeCompare(b[0]))) {
    const columns = [String(k.exprs).padStart(4), String(k.writes).padStart(2), String(k.accessSum).padStart(2), k.distinct];
    lines.push(`    ${columns.join(' / ')}  ${kind} (${k.requests})`);
  }
  const allowedLines = new Map();
  for (const entry of s.log) if (entry.allowed) allowedLines.set(entry.line, (allowedLines.get(entry.line) || 0) + 1);
  const counts = [...allowedLines].sort((a, b) => a[0] - b[0]).map(([l, c]) => `${l}:${c}`);
  lines.push(`STATS: allow statements that granted access (line: count): ${counts.join(' ')}`);
}

main().catch((e) => {
  // A crash outside any step (some state an earlier failure left behind): the report still ends normally.
  record(false, 'harness crashed', e && (e.stack || e.message));
  finish(null);
});
