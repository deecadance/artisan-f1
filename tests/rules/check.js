// Security rules checker: `bash scripts/test-rules.sh` runs tests/rules/check.html in headless Edge.
// The real js/store/api.js flows run through a DocStore that enforces firestore.rules (engine.js evaluates the
// rules, store.js applies the writes the way Firestore would), plus:
// - DENY: direct reads and writes the rules must refuse (attacks, malformed documents);
// - API refuses: refusals api.js must make before the rules are reached;
// - budget: Firestore's limits per operation and per request (document accesses, expressions, call depth);
// - coverage: every allow statement grants at least one request.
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
import { previousDeckOf } from '../../js/logic/draft.js';
import { normalizeSettings } from '../../js/logic/settings.js';
import { newGpDoc } from '../../js/logic/phases.js';
import { buildMatches } from '../../js/logic/schedule.js';
import { createApi } from '../../js/store/api.js';
import { createDemoAuth, createLocalDocStore, createMemoryStorage } from '../../js/store/docstore-local.js';
import { buildDemoDecklists, seedDemoLeague } from '../../js/store/demo-seed.js';
import { SERVER_TIME, timestamp } from '../../js/store/sentinels.js';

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
  ['self-join: invite code', ['&& joinRequestAfter(lid, uid).code == inviteNow(lid).code', '']],
  [
    'lists closed at the reveal',
    ["return gp.status == 'development' && !isRevealed(gp);", "return gp.status == 'development';"],
  ],
  ['pick only in turn', ['&& before.draftOrder[turn] == request.auth.uid', '']],
  ['report state machine', ['&& isReportOutcome(before, after, mine, after.reports.get(opponent, null))', '']],
  ['lists hidden before the reveal', ['|| isRevealed(gpNow(lid, string(resource.data.gp)));', '|| true;']],
  ['deck already picked', ['&& !(pick.deckId in before.pickedDeckIds)', '']],
  ['deck of the previous GP', ["&& (n == '1' || !playedBy(gpNow(lid, string(int(n) - 1)), pick.deckId))", '']],
  ['only own report key', ['&& after.reports.diff(before.reports).affectedKeys().hasOnly([me])', '']],
  [
    'receipt matches the list of the same request',
    ["&& isWrittenNow(decklistAfter(lid, deckId + '_' + gp), entry.fingerprint)", ''],
  ],
  [
    'receipt of the current GP only',
    ['&& after.submissions.diff(before.submissions).affectedKeys().hasOnly([gp])', ''],
  ],
  [
    'adminUids changed by the owner only',
    ['(isUser(before.ownerUid) && after.adminUids is list && before.ownerUid in after.adminUids)', 'true'],
  ],
  ['league updates by organizers', ['return isAdminIn(before)', 'return true']],
  ['self update: name only', ["&& changesOnly(['displayName'])", '']],
  ['reports only while racing', ["&& gpNow(lid, string(before.gp)).status == 'racing'", '']],
  [
    'invite read by organizers',
    ["allow get: if docId == 'invite' && isAdminNow(lid);", "allow get: if docId == 'invite';"],
  ],
  ['decks only for constructors', ['&& participantNow(lid, d.ownerId).isConstructor == true;', ';']],
  ['lists only by the deck owner', ['|| (isUser(deck.ownerId)', '|| (true']],
  [
    'participant rule: registrations open (also guarded by joinRequests)',
    ['&& league.registrationOpen == true\n        && joinRequestAfter', '&& joinRequestAfter'],
  ],
  ['constructor self-join only before the reveal', ['&& (!d.isConstructor || !isRevealed(current))', '']],
  ['picks prefix (also guarded by pickedDeckIds)', ['&& after.picks == before.picks.concat([pick])', '']],
  ['deck slot bound', ['&& d.slot <= league.settings.decksPerConstructor', '']],
  ['user document read', ['allow get: if isUser(uid);', 'allow get: if true;']],
  ['join requests listing', ['allow list: if isAdminNow(lid);', 'allow list: if true;']],
  ['deck name frozen at the GP 1 reveal', ["&& (after.name == before.name || !isRevealed(gpNow(lid, '1')))", '']],
  [
    'league created with the creator only',
    ['&& d.adminUids is list && d.adminUids.size() == 1 && d.adminUids[0] == request.auth.uid', ''],
  ],
  ['list submittedBy', ['&& d.submittedBy == request.auth.uid', '']],
  ['pick by', ['&& pick.by == request.auth.uid', '']],
  ['pick pid', ['&& pick.pid == request.auth.uid', '']],
  [
    'matches created by organizers',
    [
      'allow create: if isAdminAfter(lid) && isNewMatch(mid, request.resource.data);',
      'allow create: if isNewMatch(mid, request.resource.data);',
    ],
  ],
  [
    'self-join joinedGp',
    ["&& d.joinedGp == (current.status == 'development' ? league.currentGp : league.currentGp + 1)", ''],
  ],
  ['picked deck active and with a list', ['&& isDraftable(deckNow(lid, pick.deckId))', '']],
  ['report by', ['&& mine.by == me', '']],
  ['report updatedBy', ['&& after.updatedBy == me', '']],
  ['league deleted by the owner', ['allow delete: if isUser(resource.data.ownerUid);', 'allow delete: if signedIn();']],
  ['list ownerId of the deck', ['&& d.ownerId == deck.ownerId', '']],
  ['owner lists for the current GP only', ['&& d.gp == league.currentGp', '']],
  // Public deck documents hold nothing that reveals a hidden list (no Moxfield link).
  [
    'new deck: exactly the saveDeckMeta fields',
    [
      "hasExactly(d, ['ownerId', 'slot', 'name', 'active', 'submissions', 'createdAt'])",
      "d.keys().hasAll(['ownerId', 'slot', 'name', 'active', 'submissions', 'createdAt'])",
    ],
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
  // Late decks: after the GP 1 reveal a deck enters only by organizer decision.
  [
    'new deck by its owner only before the GP 1 reveal',
    [
      "(isAdminIn(league) || (isUser(d.ownerId) && !isRevealed(gpNow(lid, '1'))))",
      '(isAdminIn(league) || isUser(d.ownerId))',
    ],
  ],
  [
    'new deck by its owner only (or an organizer)',
    ["(isUser(d.ownerId) && !isRevealed(gpNow(lid, '1')))", "(!isRevealed(gpNow(lid, '1')))"],
  ],
  ['owner list from GP 2 on only for a deck with an earlier list', ['&& hasEarlierVersion(deck, string(d.gp))', '']],
  [
    // The receipt guard alone is redundant (the receipt needs the list written by the same request, which has
    // the same guard on the same deck), so no check can catch its removal alone: it is mutated with its twin.
    'the same guard on list and receipt together',
    ['&& hasEarlierVersion(deck, string(d.gp))', ''],
    ['&& hasEarlierVersion(before, gp)', ''],
  ],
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
  ['GP revealAt: a Timestamp or null', ["&& (after.get('revealAt', null) == null || after.revealAt is timestamp)", '']],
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

async function expectApiError(name, code, fn) {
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
      if (v === null) return null;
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

/**
 * The requests of a startRace: deletes of the stale matches of GP n (batches of at most 19), then the matches
 * (batches of at most 5, `count` of them), then the GP update on its own, last.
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

  // ============================================================================ league 1: seeded season
  let lid = null;
  await step('seedDemoLeague midseason (create, invite, 3 joins, 8 decks + lists, schedule, draft, race, reports, completeGp)', async () => {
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
  const allDecks = [anna, bruno, carla, dario].flatMap((p) => [`${p}_1`, `${p}_2`]);
  const mallory = env.as('Mallory');
  const nico = env.as('Nico');

  // ---------------------------------------------------------------- public reads
  await step('signed-out: getLeague, watchLeague (league, participants, decks, gps, matches)', async () => {
    await env.signOut();
    const league = await api.getLeague(lid);
    assert(league && league.currentGp === 2, 'league');
    const data = await new Promise((resolve, reject) => {
      const stop = api.watchLeague(lid, (d, e) => {
        stop();
        if (e) reject(e);
        else resolve(d);
      });
    });
    assert(data && data.gps.length === 2 && data.matches.length === 6 && data.decks.length === 8, 'watch data');
    assert(data.decks.every((d) => !('moxfieldUrl' in d)), 'a public deck carries a Moxfield link');
  });
  await step('listMyLeagues (Bruno) and proposeDraftOrder (signed out)', async () => {
    env.as('Bruno');
    const list = await api.listMyLeagues();
    assert(list.some((x) => x.id === lid && !x.isAdmin), 'Bruno list');
    await env.signOut();
    const proposal = await api.proposeDraftOrder(lid, 2);
    assert(proposal.order.length === 4, 'proposal');
  });
  await expectDenied('signed-out lists every league', () => db.getCollection('leagues'));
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
  await step('ALLOW create a league with exactly the createLeague shape', async () => {
    env.as('Mallory');
    await db.setDoc('leagues/malloryLeague1', newLeague(mallory));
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
    assert((await db.getCollection(P.joinRequests(lid))).length === 3, 'list');
  });
  await expectDenied('join request written for another user', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, carla), { code, at: SERVER_TIME });
  });
  /** A self-join written directly (join request + participant), as joinLeague does; each field can be forged. */
  const joinBatch = (options) => {
    const { who = nico, c = code, joinedGp = 2, isConstructor = false, managed = false } = options;
    const { pid = who, uidField = pid, withRequest = true, l = lid } = options;
    const ops = [];
    if (withRequest) ops.push({ type: 'set', path: P.joinRequest(l, who), data: { code: c, at: SERVER_TIME } });
    ops.push({
      type: 'set',
      path: P.participant(l, pid),
      data: { uid: uidField, displayName: 'Nico', isConstructor, active: true, managed, joinedAt: SERVER_TIME, joinedGp },
    });
    return db.batch(ops);
  };
  await expectDenied('self-join with a wrong code', async () => {
    env.as('Nico');
    await joinBatch({ c: 'WRONGCODE2' });
  });
  await expectDenied('self-join without writing the join request', async () => {
    env.as('Nico');
    await joinBatch({ withRequest: false });
  });
  await expectDenied('self-join from GP 1 while GP 2 is being prepared', async () => {
    env.as('Nico');
    await joinBatch({ joinedGp: 1 });
  });
  await expectDenied('self-join from GP 3 while GP 2 is in development', async () => {
    env.as('Nico');
    await joinBatch({ joinedGp: 3 });
  });
  await expectDenied('self-join as constructor mid-season', async () => {
    env.as('Nico');
    await joinBatch({ isConstructor: true });
  });
  await expectDenied('self-join as a managed participant', async () => {
    env.as('Nico');
    await joinBatch({ managed: true });
  });
  await expectDenied('self-join creating someone else', async () => {
    env.as('Nico');
    await joinBatch({ pid: 'someoneElse' });
  });
  await expectDenied('self-join with uid of another user', async () => {
    env.as('Nico');
    await joinBatch({ uidField: carla });
  });
  await step('Elena joins through the API: pilot only, joinedGp 2 (code checked by the rules)', async () => {
    const elena = env.as('Elena');
    await api.joinLeague(lid, code.toLowerCase(), { displayName: 'Elena', isConstructor: true });
    const p = await env.raw(P.participant(lid, elena));
    assert(p && p.joinedGp === 2 && p.isConstructor === false && p.managed === false, JSON.stringify(p));
  });
  await step('Fabio with a wrong code: the batch is denied and mapped to the invite message', async () => {
    const fabio = env.as('Fabio');
    let error = null;
    try {
      await api.joinLeague(lid, 'ABCDEFGHJK', { displayName: 'Fabio' });
    } catch (e) {
      error = e;
    }
    assert(error && error.code === 'permission-denied' && /invito/.test(error.message), error && error.message);
    assert(!(await env.raw(P.participant(lid, fabio))), 'no participant');
    assert(!(await env.raw(P.joinRequest(lid, fabio))), 'no join request');
  });
  await step('Elena joins again: refused, league re-added to users/{uid}', async () => {
    const elena = env.as('Elena');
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
    const elena = env.as('Elena');
    await db.batch([
      { type: 'set', path: P.joinRequest(lid, elena), data: { code, at: SERVER_TIME } },
      {
        type: 'set',
        path: P.participant(lid, elena),
        data: {
          uid: elena,
          displayName: 'Elena',
          isConstructor: false,
          active: true,
          managed: false,
          joinedAt: SERVER_TIME,
          joinedGp: 2,
        },
      },
    ]);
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
  let ugo = null;
  await step('organizer adds a managed pilot and toggles active / joinedGp (API)', async () => {
    env.as('Anna');
    ugo = await api.addManagedParticipant(lid, { displayName: 'Ugo' });
    assert(/^m_[A-Za-z0-9]{20}$/.test(ugo), ugo);
    await api.updateParticipant(lid, ugo, { active: false });
    await api.updateParticipant(lid, ugo, { active: true, joinedGp: 2, displayName: 'Ugo R.' });
  });
  await expectApiError('a managed constructor mid-season', 'failed-precondition', async () => {
    env.as('Anna');
    await api.addManagedParticipant(lid, { displayName: 'Vito', isConstructor: true, joinedGp: 1 });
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

  // ---------------------------------------------------------------- league management (organizers)
  await step('a user writes only his join request (right code) while registrations are open', async () => {
    env.as('Nico');
    await db.setDoc(P.joinRequest(lid, nico), { code, at: SERVER_TIME });
  });
  await step('organizer renames the league, closes and reopens registrations (API)', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { name: 'Campionato rinominato', registrationOpen: false });
  });
  await expectDenied('self-join while registrations are closed (right code)', async () => {
    env.as('Nico');
    await joinBatch({});
  });
  await expectDenied('participant written alone after registrations closed (join request already there)', async () => {
    env.as('Nico');
    await joinBatch({ withRequest: false });
  });
  await step('organizer reopens registrations (API)', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { registrationOpen: true });
  });
  await expectApiError('settings after the season started', 'failed-precondition', async () => {
    env.as('Anna');
    await api.updateLeague(lid, { settings: { maxChanges: 6 } });
  });
  await step('organizer withdraws and reinstates a deck; GP 2 schedule with reveal in 1 hour (API)', async () => {
    env.as('Anna');
    await api.setDeckActive(lid, `${dario}_2`, false);
    assert((await env.raw(P.deck(lid, `${dario}_2`))).active === false, 'withdrawn');
    await api.setDeckActive(lid, `${dario}_2`, true);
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
  await expectDenied('player starts the draft', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { status: 'draft', draftOrder: [carla, bruno], picks: [], pickedDeckIds: [] });
  });
  await expectDenied('player creates a GP', async () => {
    env.as('Carla');
    await db.setDoc(P.gp(lid, 3), { number: 3 });
  });
  await expectDenied('player deletes a GP', async () => {
    env.as('Carla');
    await db.deleteDoc(P.gp(lid, 1));
  });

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
  let order = [];
  await step('organizer starts the GP 2 draft in standings order (6 pilots)', async () => {
    env.as('Anna');
    const revealed = env.revealAt(lid, 2);
    const r = await api.startDraft(lid, 2);
    order = r.order;
    assert(order.length === 6 && r.method === 'standings', JSON.stringify(r));
    assert(env.revealAt(lid, 2) === revealed, 'a past reveal time was rewritten');
  });
  const gp1 = await env.raw(P.gp(lid, 1));
  const pickUpdate = (gp, entry) => ({
    picks: [...gp.picks, { at: env.now(), ...entry }],
    pickedDeckIds: [...gp.pickedDeckIds, entry.deckId],
  });
  const humanPlayers = new Set([bruno, carla, dario, env.uid('Elena')]);
  let attacksDone = false;
  let takenDone = false;
  let previousDone = false;
  let undoDone = false;
  await step('the whole GP 2 draft (pilots pick themselves, organizer picks for the managed pilot)', async () => {
    for (let turn = 0; turn < order.length; turn += 1) {
      const pid = order[turn];
      let gp = await env.raw(P.gp(lid, 2));
      const prev = previousDeckOf(gp1, pid);
      const available = allDecks.filter((id) => !gp.pickedDeckIds.includes(id) && id !== prev);
      if (!attacksDone && humanPlayers.has(pid) && turn + 1 < order.length) {
        attacksDone = true;
        const name = env.nameOf(pid);
        const other = order[turn + 1];
        const attacker = [...humanPlayers].find((p) => p !== pid);
        await expectDenied('pick out of turn', async () => {
          env.as(env.nameOf(attacker));
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid: attacker, deckId: available[0], by: attacker }));
        });
        await expectDenied('pilot on turn picks with another pid', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid: other, deckId: available[0], by: pid }));
        });
        await expectDenied('pilot on turn picks with another "by"', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: available[0], by: anna }));
        });
        if (gp.pickedDeckIds.length > 0) {
          await expectDenied('pilot picks a deck already taken', async () => {
            env.as(name);
            await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: gp.pickedDeckIds[0], by: pid }));
          });
          await expectDenied('pilot rewrites an earlier pick', async () => {
            env.as(name);
            const picks = gp.picks.map((p, i) => (i === 0 ? { ...p, deckId: available[1] } : p));
            await db.updateDoc(P.gp(lid, 2), {
              picks: [...picks, { pid, deckId: available[0], at: env.now(), by: pid }],
              pickedDeckIds: [...picks.map((p) => p.deckId), available[0]],
            });
          });
        }
        await expectDenied('pilot appends two picks', async () => {
          env.as(name);
          const once = pickUpdate(gp, { pid, deckId: available[0], by: pid });
          await db.updateDoc(P.gp(lid, 2), {
            picks: [...once.picks, { pid, deckId: available[1], at: env.now(), by: pid }],
            pickedDeckIds: [...once.pickedDeckIds, available[1]],
          });
        });
        await expectDenied('pilot picks a deck of another league', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: 'noSuchDeck_1', by: pid }));
        });
        await expectDenied('pilot picks and also changes the draft order', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), {
            ...pickUpdate(gp, { pid, deckId: available[0], by: pid }),
            draftOrder: [...gp.draftOrder].reverse(),
          });
        });
        await expectDenied('pilot picks with mismatched pickedDeckIds', async () => {
          env.as(name);
          const u = pickUpdate(gp, { pid, deckId: available[0], by: pid });
          u.pickedDeckIds[u.pickedDeckIds.length - 1] = available[1];
          await db.updateDoc(P.gp(lid, 2), u);
        });
        await step('organizer withdraws a deck; the pilot cannot pick it', async () => {
          env.as('Anna');
          await api.setDeckActive(lid, available[0], false);
        });
        await expectDenied('pilot picks a withdrawn deck', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: available[0], by: pid }));
        });
        env.as('Anna');
        await api.setDeckActive(lid, available[0], true);
        gp = await env.raw(P.gp(lid, 2));
      }
      if (!takenDone && humanPlayers.has(pid) && gp.picks.length > 0) {
        takenDone = true;
        const name = env.nameOf(pid);
        await expectDenied('pilot picks a deck already taken', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: gp.pickedDeckIds[0], by: pid }));
        });
        await expectDenied('pilot picks and rewrites who made an earlier pick (decks unchanged)', async () => {
          env.as(name);
          const u = pickUpdate(gp, { pid, deckId: available[0], by: pid });
          u.picks[0] = { ...u.picks[0], by: pid };
          await db.updateDoc(P.gp(lid, 2), u);
        });
        await expectDenied('pilot appends two picks but one pickedDeckId', async () => {
          env.as(name);
          const u = pickUpdate(gp, { pid, deckId: available[0], by: pid });
          u.picks.push({ pid, deckId: available[1], at: env.now(), by: pid });
          await db.updateDoc(P.gp(lid, 2), u);
        });
      }
      if (!previousDone && humanPlayers.has(pid) && prev && !gp.pickedDeckIds.includes(prev)) {
        previousDone = true;
        const name = env.nameOf(pid);
        await expectDenied('pilot picks the deck he played in GP 1', async () => {
          env.as(name);
          await db.updateDoc(P.gp(lid, 2), pickUpdate(gp, { pid, deckId: prev, by: pid }));
        });
        await expectApiError('the deck played in GP 1', 'failed-precondition', async () => {
          env.as(name);
          await api.makePick(lid, 2, prev);
        });
      }
      const pick = async () => {
        if (pid === ugo) {
          env.as('Anna');
          await api.makePick(lid, 2, available[0], { pid });
        } else {
          env.as(env.nameOf(pid));
          await api.makePick(lid, 2, available[0]);
        }
      };
      await pick();
      if (!undoDone && turn === 1) {
        undoDone = true;
        const picked = await env.raw(P.gp(lid, 2));
        const last = picked.picks[picked.picks.length - 1];
        const shown = { count: picked.picks.length, pid: last.pid, deckId: last.deckId };
        await expectApiError('undo when the pick shown is not the last one any more (expect)', 'failed-precondition', async () => {
          env.as('Anna');
          const first = picked.picks[0];
          await api.undoLastPick(lid, 2, { expect: { count: picked.picks.length - 1, pid: first.pid, deckId: first.deckId } });
        });
        await expectApiError('a pilot undoes the last pick', 'permission-denied', async () => {
          env.as(env.nameOf(humanPlayers.has(pid) ? pid : bruno));
          await api.undoLastPick(lid, 2, { expect: shown });
        });
        await expectDenied('a pilot removes the last pick', async () => {
          env.as(env.nameOf(humanPlayers.has(pid) ? pid : bruno));
          await db.updateDoc(P.gp(lid, 2), { picks: picked.picks.slice(0, -1), pickedDeckIds: picked.pickedDeckIds.slice(0, -1) });
        });
        await step('organizer undoes the pick shown (expect matches), the pilot picks again (API)', async () => {
          env.as('Anna');
          const undone = await api.undoLastPick(lid, 2, { expect: shown });
          assert(undone.pid === last.pid && undone.deckId === last.deckId, JSON.stringify(undone));
          assert((await env.raw(P.gp(lid, 2))).picks.length === picked.picks.length - 1, 'not undone');
          await pick();
        });
      }
    }
    assert(attacksDone, 'draft attacks did not run');
    assert(takenDone, 'taken-deck attacks did not run');
    assert(previousDone, 'previous-deck attack did not run');
    assert(undoDone, 'undo did not run');
  });

  // ---------------------------------------------------------------- GP 2 race
  let matches = [];
  await step('organizer starts the GP 2 race: 15 matches in batches of 4, then the GP (API)', async () => {
    env.as('Anna');
    const from = db.stats.requests.length;
    matches = await api.startRace(lid, 2);
    assert(matches.length === 15, `${matches.length} matches`);
    checkRaceRequests(env.requestsSince(from), lid, 2, 15);
  });
  const humanMatches = matches.filter((m) => humanPlayers.has(m.p1) && humanPlayers.has(m.p2));
  const [mA, mB] = humanMatches;
  const outsider = [bruno, carla, dario, env.uid('Elena')].find((p) => mA && p !== mA.p1 && p !== mA.p2);
  const reportPatch = (match, pid, score, extra = {}) => {
    const at = env.now();
    const reports = { ...match.reports, [pid]: { g1: score.g1, g2: score.g2, at, by: pid } };
    return { reports, g1: score.g1, g2: score.g2, status: 'reported', confirmedAt: null, updatedAt: at, updatedBy: pid, ...extra };
  };
  await step('the GP 2 race has two matches between players with an account', async () => {
    assert(mA && mB, `${humanMatches.length} matches between players with an account`);
  });
  if (mA) {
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
  }
  if (mB) {
    await step('organizer override: adminSetResult, a later report keeps it, clearResult, reports again (API)', async () => {
      env.as('Anna');
      let m = await api.adminSetResult(lid, mB.id, { g1: 2, g2: 1 });
      assert(m.status === 'confirmed' && m.adminResult, 'admin result');
      env.as(env.nameOf(mB.p1));
      m = await api.reportResult(lid, mB.id, { g1: 0, g2: 2 });
      assert(m.status === 'confirmed' && m.g1 === 2 && m.g2 === 1, JSON.stringify(m));
      env.as('Anna');
      m = await api.clearResult(lid, mB.id);
      assert(m.status === 'pending', m.status);
      env.as(env.nameOf(mB.p1));
      await api.reportResult(lid, mB.id, { g1: 1, g2: 2 });
      env.as(env.nameOf(mB.p2));
      m = await api.reportResult(lid, mB.id, { g1: 1, g2: 2 });
      assert(m.status === 'confirmed', m.status);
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
        confirmedAt: null,
        updatedAt: at,
        updatedBy: mB.p1,
      });
    });
  }
  await step('Olga joins during the GP 2 race: pilot from GP 3; organizer withdraws her (API)', async () => {
    const olga = env.as('Olga');
    await api.joinLeague(lid, code, { displayName: 'Olga', isConstructor: true });
    const p = await env.raw(P.participant(lid, olga));
    assert(p.joinedGp === 3 && p.isConstructor === false, JSON.stringify(p));
    env.as('Anna');
    await api.updateParticipant(lid, olga, { active: false });
  });
  await expectDenied('self-join during the race claiming the current GP', async () => {
    env.as('Nico');
    await joinBatch({ joinedGp: 2 });
  });
  await step('organizer renames a player deck after the reveal (API)', async () => {
    env.as('Anna');
    await api.saveDeckMeta(lid, { ownerId: bruno, slot: 2, name: 'Rinominato da Anna' });
  });
  await expectDenied('a player creates a match', async () => {
    env.as('Carla');
    await db.setDoc(P.match(lid, 'g2-r9-A'), {
      gp: 2, round: 9, table: 'A', p1: carla, p2: bruno, g1: null, g2: null, status: 'pending', reports: {},
      adminResult: null, confirmedAt: null, updatedAt: null, updatedBy: null,
    });
  });
  await expectDenied('a player deletes a match', async () => {
    env.as('Carla');
    await db.deleteDoc(P.match(lid, matches[0].id));
  });
  await expectDenied('a player picks during the race', async () => {
    env.as('Carla');
    const gp = await env.raw(P.gp(lid, 2));
    await db.updateDoc(P.gp(lid, 2), {
      picks: [...gp.picks, { pid: carla, deckId: allDecks[0], at: env.now(), by: carla }],
      pickedDeckIds: [...gp.pickedDeckIds, allDecks[0]],
    });
  });
  await expectDenied('a player adds a tiebreak', async () => {
    env.as('Carla');
    const tiebreak = { pids: [bruno, carla].sort(), order: [carla, bruno], note: '', by: carla, at: env.now() };
    await db.updateDoc(P.gp(lid, 2), { tiebreaks: [tiebreak] });
  });
  await expectDenied('a player removes a penalty / adds one', async () => {
    env.as('Carla');
    await db.updateDoc(P.gp(lid, 2), { penalties: [{ pid: bruno, reason: 'x', by: carla, at: env.now() }] });
  });
  await step('every remaining GP 2 result reported by both players (organizer for the managed pilot)', async () => {
    for (const [i, m] of matches.entries()) {
      const current = await env.raw(P.match(lid, m.id));
      if (current.status === 'confirmed') continue;
      const score = i % 2 === 0 ? { g1: 2, g2: 0 } : { g1: 1, g2: 2 };
      for (const pid of [m.p1, m.p2]) {
        if (pid === ugo) {
          env.as('Anna');
          await api.reportResult(lid, m.id, score, { asPid: ugo });
        } else {
          env.as(env.nameOf(pid));
          await api.reportResult(lid, m.id, score);
        }
      }
    }
  });
  await step('tiebreak set and removed, penalty added, removed and added again (API)', async () => {
    env.as('Anna');
    await api.setTiebreak(lid, 2, { pids: [bruno, carla], order: [carla, bruno], note: 'prova' });
    await api.setTiebreak(lid, 2, { pids: [bruno, carla], order: null });
    await api.addPenalty(lid, 2, { pid: dario, reason: 'Accordo sul risultato' });
    await api.removePenalty(lid, 2, dario);
    await api.addPenalty(lid, 2, { pid: dario, reason: 'Accordo sul risultato' });
  });

  async function completeWithTiebreaks(l, n, force) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        return await api.completeGp(l, n, { force });
      } catch (e) {
        if (e.code !== 'failed-precondition' || !e.standings || e.standings.pendingTiebreaks.length === 0) throw e;
        for (const t of e.standings.pendingTiebreaks) {
          await api.setTiebreak(l, n, { pids: t.pids, order: [...t.pids], note: 'game secco' });
        }
      }
    }
    throw new Error('could not complete the GP');
  }

  await step('completeGp 2 (tiebreaks as needed), then reopenGp 2 (API)', async () => {
    env.as('Anna');
    await completeWithTiebreaks(lid, 2, false);
    assert((await env.raw(P.league(lid))).currentGp === 3, 'currentGp 3');
    await api.reopenGp(lid, 2);
    assert((await env.raw(P.league(lid))).currentGp === 2, 'reopened');
  });
  await expectDenied('owner writes a GP 3 list while GP 2 is reopened (GP 3 in development)', async () => {
    env.as('Dario');
    await db.setDoc(P.decklist(lid, `${dario}_2`, 3), await listData(`${dario}_2`, dario, 3, dario, DECKS[7]));
  });
  await step('completeGp 2 again, forced (API)', async () => {
    env.as('Anna');
    await completeWithTiebreaks(lid, 2, true);
    assert((await env.raw(P.gp(lid, 3))).status === 'development', 'GP 3 open');
  });
  await expectDenied('a player reports after the GP is completed', async () => {
    assert(mA, 'no match between two human players');
    const m = await env.raw(P.match(lid, mA.id));
    env.as(env.nameOf(mA.p1));
    const patch = reportPatch(m, mA.p1, { g1: 2, g2: 1 }, { status: 'confirmed', confirmedAt: m.confirmedAt });
    await db.updateDoc(P.match(lid, mA.id), patch);
  });

  // ---------------------------------------------------------------- GP 3 and GP 4
  /** The draft of GP n is open: pilots pick (organizer for the managed pilot), race, organizer results, completion. */
  async function playOpenDraft(n) {
    const gp = await env.raw(P.gp(lid, n));
    const prevGp = await env.raw(P.gp(lid, n - 1));
    for (const pid of gp.draftOrder) {
      const current = await env.raw(P.gp(lid, n));
      const prev = previousDeckOf(prevGp, pid);
      const deckId = allDecks.find((id) => !current.pickedDeckIds.includes(id) && id !== prev);
      if (humanPlayers.has(pid)) {
        env.as(env.nameOf(pid));
        await api.makePick(lid, n, deckId);
      } else {
        env.as('Anna');
        await api.makePick(lid, n, deckId, { pid });
      }
    }
    env.as('Anna');
    const from = db.stats.requests.length;
    const ms = await api.startRace(lid, n);
    checkRaceRequests(env.requestsSince(from), lid, n, ms.length);
    for (const m of ms) await api.adminSetResult(lid, m.id, { g1: 2, g2: 1 });
    await completeWithTiebreaks(lid, n, false);
  }
  await step('GP 3: reveal planned for tomorrow; startDraft publishes the lists now (revealAt = server time, API)', async () => {
    env.as('Carla');
    await api.saveDecklist(lid, { deckId: `${carla}_2`, text: changedText(DECKS[5], 3) });
    env.as('Anna');
    const planned = env.now() + DAY;
    await api.setGpSchedule(lid, 3, { revealAt: planned });
    assert(env.revealAt(lid, 3) === planned, 'planned reveal');
    await api.startDraft(lid, 3);
    const req = env.lastRequest();
    assert(req.ops.length === 1 && req.ops[0].path === P.gp(lid, 3), 'startDraft writes the GP');
    assert(env.revealAt(lid, 3) === req.time, `revealAt ${env.revealAt(lid, 3)}, request time ${req.time}`);
  });
  await step('GP 3 played (draft by the pilots, race in batches of 4, organizer results)', () => playOpenDraft(3));
  await step('GP 4: startDraft with no reveal time publishes the lists now; GP 4 played, the league is finished (API)', async () => {
    env.as('Anna');
    assert(env.revealAt(lid, 4) === null, 'GP 4 reveal already set');
    await api.startDraft(lid, 4);
    assert(env.revealAt(lid, 4) === env.lastRequest().time, 'revealAt is not the request time');
    await playOpenDraft(4);
    const league = await env.raw(P.league(lid));
    assert(league.status === 'finished' && league.currentGp === 4, JSON.stringify(league));
  });
  await step('reopen the last GP of a finished season and complete it again; penalty on a completed GP (API)', async () => {
    env.as('Anna');
    await api.reopenGp(lid, 4);
    assert((await env.raw(P.league(lid))).status === 'active', 'active again');
    await completeWithTiebreaks(lid, 4, false);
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

  // ============================================================================ league 2: pre-season paths
  let lid2 = null;
  let code2 = null;
  const zoe = env.as('Zoe');
  await step('Zoe creates a league without playing, then joins it herself (organizer self path)', async () => {
    env.as('Zoe');
    lid2 = await api.createLeague({ name: 'Lega di Zoe', organizerPlays: false });
    code2 = await api.getInviteCode(lid2);
    await api.joinLeague(lid2, code2, { displayName: 'Zoe', isConstructor: true });
    const p = await env.raw(P.participant(lid2, zoe));
    assert(p && p.isConstructor && p.joinedGp === 1, JSON.stringify(p));
  });
  const yuri = env.as('Yuri');
  const xena = env.as('Xena');
  const walt = env.as('Walt');
  let max = null;
  await step('pre-season: settings, managed constructor, joins, role changes (API)', async () => {
    env.as('Zoe');
    await api.updateLeague(lid2, { settings: { decksPerConstructor: 3 } });
    max = await api.addManagedParticipant(lid2, { displayName: 'Max', isConstructor: true });
    env.as('Yuri');
    await api.joinLeague(lid2, code2, { displayName: 'Yuri', isConstructor: true });
    env.as('Xena');
    await api.joinLeague(lid2, code2, { displayName: 'Xena', isConstructor: false });
    env.as('Walt');
    await api.joinLeague(lid2, code2, { displayName: 'Walt', isConstructor: true });
    env.as('Zoe');
    await api.updateParticipant(lid2, xena, { isConstructor: true });
    await api.updateParticipant(lid2, xena, { isConstructor: false });
  });
  // Deck creation before the GP 1 reveal: Walt is a constructor, so only the attacked guard refuses each write.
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
  await expectDenied('deck created in slot 4 (decksPerConstructor 3)', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_4`), deckData(walt, 4));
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
  await step('pre-season decks and lists: owners, organizer for the managed constructor (API)', async () => {
    env.as('Walt');
    await api.saveDeckMeta(lid2, { ownerId: walt, slot: 1, name: 'Walt Uno', moxfieldUrl: 'moxfield.com/decks/walt1' });
    assert(!('moxfieldUrl' in (await env.raw(P.deck(lid2, `${walt}_1`)))), 'link stored on the new deck');
    await api.saveDecklist(lid2, { deckId: `${walt}_1`, text: DECKS[0].text, moxfieldUrl: 'moxfield.com/decks/walt1' });
    env.as('Yuri');
    for (const slot of [1, 2, 3]) await api.saveDeckMeta(lid2, { ownerId: yuri, slot, name: `Yuri ${slot}` });
    await api.saveDeckMeta(lid2, { ownerId: yuri, slot: 1, name: 'Yuri Primo' });
    await api.saveDecklist(lid2, { deckId: `${yuri}_1`, text: DECKS[1].text });
    await api.saveDecklist(lid2, { deckId: `${yuri}_2`, text: DECKS[2].text });
    env.as('Zoe');
    await api.saveDeckMeta(lid2, { ownerId: max, slot: 1, name: 'Max Uno' });
    await api.saveDecklist(lid2, { deckId: `${max}_1`, text: DECKS[3].text });
    await api.saveDeckMeta(lid2, { ownerId: zoe, slot: 1, name: 'Zoe Uno' });
    await api.saveDecklist(lid2, { deckId: `${zoe}_1`, text: DECKS[4].text });
    env.as('Yuri');
    assert((await api.getDecklist(lid2, `${max}_1`, 1)).hidden === true, 'hidden managed list');
    assert((await api.getDecklist(lid2, `${walt}_1`, 1)).hidden === true, 'hidden list with its link');
    env.as('Zoe');
    assert(Array.isArray((await api.getDecklist(lid2, `${max}_1`, 1)).main), 'organizer sees what she submitted');
  });
  await expectDenied('player renames another constructor deck', async () => {
    env.as('Walt');
    await db.updateDoc(P.deck(lid2, `${yuri}_1`), { name: 'Rubato da Walt' });
  });
  await expectApiError('a deck for a pilot-only participant', 'failed-precondition', async () => {
    env.as('Zoe');
    await api.saveDeckMeta(lid2, { ownerId: xena, slot: 1, name: 'Xena Uno' });
  });
  await step('organizer turns Yuri into a pilot before the reveal (API)', async () => {
    env.as('Zoe');
    await api.updateParticipant(lid2, yuri, { isConstructor: false });
  });
  await expectDenied('a former constructor renames his deck', async () => {
    env.as('Yuri');
    await db.updateDoc(P.deck(lid2, `${yuri}_3`), { name: 'Yuri Terzo' });
  });
  await expectApiError('a former constructor renames his deck', 'failed-precondition', async () => {
    env.as('Yuri');
    await api.saveDeckMeta(lid2, { ownerId: yuri, slot: 3, name: 'Yuri Terzo' });
  });
  await step('organizer makes Yuri a constructor again; Yuri renames deck 3 before the reveal (API)', async () => {
    env.as('Zoe');
    await api.updateParticipant(lid2, yuri, { isConstructor: true });
    env.as('Yuri');
    await api.saveDeckMeta(lid2, { ownerId: yuri, slot: 3, name: 'Yuri Terzo' });
  });
  await step('GP 1 reveal; a late joiner after the reveal becomes a pilot from GP 1 (API)', async () => {
    env.as('Zoe');
    await api.setGpSchedule(lid2, 1, { revealAt: env.now() + MINUTE });
    env.tick(2 * MINUTE);
    const vera = env.as('Vera');
    await api.joinLeague(lid2, code2, { displayName: 'Vera', isConstructor: true });
    const p = await env.raw(P.participant(lid2, vera));
    assert(p.joinedGp === 1 && p.isConstructor === false, JSON.stringify(p));
  });
  await expectDenied('self-join as constructor after the GP 1 reveal', async () => {
    env.as('Nico');
    await joinBatch({ l: lid2, c: code2, isConstructor: true, joinedGp: 1 });
  });
  await expectDenied('owner renames a deck after the GP 1 reveal', async () => {
    env.as('Yuri');
    await db.updateDoc(P.deck(lid2, `${yuri}_2`), { name: 'Yuri Nuovo' });
  });
  await expectDenied('constructor creates a new deck after the GP 1 reveal', async () => {
    env.as('Walt');
    await db.setDoc(P.deck(lid2, `${walt}_2`), deckData(walt, 2));
  });
  await expectApiError('constructor creates a new deck after the GP 1 reveal', 'failed-precondition', async () => {
    env.as('Walt');
    await api.saveDeckMeta(lid2, { ownerId: walt, slot: 2, name: 'Walt Due' });
  });
  await step('organizer adds a late deck after the GP 1 reveal (API)', async () => {
    env.as('Zoe');
    await api.saveDeckMeta(lid2, { ownerId: walt, slot: 2, name: 'Walt Due' });
    assert((await env.raw(P.deck(lid2, `${walt}_2`))).name === 'Walt Due', 'late deck');
  });
  await step('GP 1 draft of league 2 with an explicit order (5 pilots)', async () => {
    env.as('Zoe');
    await api.startDraft(lid2, 1, { order: [yuri, zoe, max, xena, walt] });
  });
  await expectDenied('pilot picks a deck without a list', async () => {
    env.as('Yuri');
    const gp = await env.raw(P.gp(lid2, 1));
    await db.updateDoc(P.gp(lid2, 1), pickUpdate(gp, { pid: yuri, deckId: `${yuri}_3`, by: yuri }));
  });
  await step('league 2 draft completed: own deck allowed, organizer picks for the managed pilot', async () => {
    env.as('Yuri');
    await api.makePick(lid2, 1, `${yuri}_1`);
    env.as('Zoe');
    await api.makePick(lid2, 1, `${zoe}_1`);
    await api.makePick(lid2, 1, `${max}_1`, { pid: max });
    env.as('Xena');
    await api.makePick(lid2, 1, `${yuri}_2`);
    env.as('Walt');
    await api.makePick(lid2, 1, `${walt}_1`);
  });
  const gpMatches = async (l, n) =>
    (await db.getCollection(P.matches(l))).filter((m) => Number(m.gp) === n).sort((a, b) => (a.id < b.id ? -1 : 1));
  await step('startRace interrupted before the GP update: 10 matches written, the GP still in draft (API)', async () => {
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
    assert((await gpMatches(lid2, 1)).length === 10, 'matches of the interrupted start');
  });
  const order2 = [walt, max, zoe, yuri];
  await step('organizer undoes every pick (expect) and restarts the draft with 4 pilots in another order (API)', async () => {
    env.as('Zoe');
    for (let gp = await env.raw(P.gp(lid2, 1)); gp.picks.length > 0; gp = await env.raw(P.gp(lid2, 1))) {
      const last = gp.picks[gp.picks.length - 1];
      await api.undoLastPick(lid2, 1, { expect: { count: gp.picks.length, pid: last.pid, deckId: last.deckId } });
    }
    await api.startDraft(lid2, 1, { order: order2 });
    env.as('Walt');
    await api.makePick(lid2, 1, `${walt}_1`);
    env.as('Zoe');
    await api.makePick(lid2, 1, `${max}_1`, { pid: max });
    await api.makePick(lid2, 1, `${zoe}_1`);
    env.as('Yuri');
    await api.makePick(lid2, 1, `${yuri}_1`);
  });
  await step('startRace again: the stale matches are deleted first, then 6 matches in batches of 4, then the GP (API)', async () => {
    env.as('Zoe');
    const expected = buildMatches(1, order2);
    const before = await gpMatches(lid2, 1);
    const fresh = new Map(expected.map((m) => [m.id, m]));
    const stale = before.filter((m) => {
      const want = fresh.get(m.id);
      return !want || want.p1 !== m.p1 || want.p2 !== m.p2;
    });
    assert(stale.length > 4, `only ${stale.length} stale matches: the scenario does not change any pairing`);
    const from = db.stats.requests.length;
    const ms = await api.startRace(lid2, 1);
    assert(ms.length === 6, `${ms.length} matches`);
    checkRaceRequests(env.requestsSince(from), lid2, 1, 6, stale.length);
    const after = await gpMatches(lid2, 1);
    const shape = (list) => JSON.stringify(list.map((m) => [m.id, m.p1, m.p2, m.status]));
    const wanted = [...expected].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert(shape(after) === shape(wanted), `matches after the restart: ${shape(after)}`);
    assert((await env.raw(P.gp(lid2, 1))).status === 'racing', 'not racing');
  });
  await step('league 2 GP 1: organizer sets every result (strict ranking) and completes it (API)', async () => {
    env.as('Zoe');
    const rank = [yuri, zoe, max, walt];
    const matches2 = await gpMatches(lid2, 1);
    assert(matches2.length === 6, `matches ${matches2.length}`);
    for (const m of matches2) {
      const p1Wins = rank.indexOf(m.p1) < rank.indexOf(m.p2);
      await api.adminSetResult(lid2, m.id, p1Wins ? { g1: 2, g2: 0 } : { g1: 0, g2: 2 });
    }
    await api.completeGp(lid2, 1);
    assert((await api.getLeague(lid2)).currentGp === 2, 'GP 2 current');
  });
  const lateDeck = { main: DECKS[5].main, side: DECKS[5].side, text: DECKS[5].text };
  await expectDenied('owner writes the GP 2 list + receipt of a deck without earlier lists', async () => {
    env.as('Yuri');
    await writeListAndReceipt(db, lid2, `${yuri}_3`, yuri, 2, yuri, lateDeck, {}, { changes: null });
  });
  await expectDenied('owner writes only the GP 2 list of a deck without earlier lists', async () => {
    env.as('Yuri');
    await db.setDoc(P.decklist(lid2, `${yuri}_3`, 2), await listData(`${yuri}_3`, yuri, 2, yuri, lateDeck));
  });
  await expectApiError('owner delivers a deck without earlier lists at GP 2', 'failed-precondition', async () => {
    env.as('Yuri');
    await api.saveDecklist(lid2, { deckId: `${yuri}_3`, text: DECKS[5].text });
  });
  await step('ALLOW owner writes the GP 2 list + receipt of a deck with a GP 1 list', async () => {
    env.as('Walt');
    const deck = { main: DECKS[0].main, side: DECKS[0].side, text: DECKS[0].text };
    await writeListAndReceipt(db, lid2, `${walt}_1`, walt, 2, walt, deck, { moxfieldUrl: 'https://moxfield.com/decks/walt-gp2' });
  });
  await step('organizer forces the late decks in at GP 2 (API, first version: changes null)', async () => {
    env.as('Zoe');
    const a = await api.saveDecklist(lid2, { deckId: `${yuri}_3`, text: DECKS[5].text, moxfieldUrl: 'moxfield.com/decks/yuri3' });
    const b = await api.saveDecklist(lid2, { deckId: `${walt}_2`, text: DECKS[6].text });
    assert(a.changes === null && b.changes === null, `${a.changes} ${b.changes}`);
    assert((await env.raw(P.decklist(lid2, `${yuri}_3`, 2))).moxfieldUrl === 'https://moxfield.com/decks/yuri3', 'forced link');
  });
  await expectDenied('owner rewrites the GP 2 list of a deck forced in at GP 2', async () => {
    env.as('Yuri');
    await writeListAndReceipt(db, lid2, `${yuri}_3`, yuri, 2, yuri, lateDeck, {}, { changes: 0 });
  });
  await expectApiError('owner changes a deck forced in at GP 2', 'failed-precondition', async () => {
    env.as('Yuri');
    await api.saveDecklist(lid2, { deckId: `${yuri}_3`, text: DECKS[5].text });
  });
  await step('owner develops a deck with its GP 1 list at GP 2 (API)', async () => {
    env.as('Walt');
    const text = changedText(DECKS[0], 2);
    const r = await api.saveDecklist(lid2, { deckId: `${walt}_1`, text, moxfieldUrl: 'https://www.moxfield.com/decks/w1' });
    assert(r.changes === 2 && r.moxfieldUrl === 'https://moxfield.com/decks/w1', JSON.stringify([r.changes, r.moxfieldUrl]));
  });

  // ============================================================================ deletion
  await step('owner deletes league 1: batches of at most 19 deletes, then the league on its own (API)', async () => {
    env.as('Anna');
    const docs = db.paths().filter((p) => p.startsWith(`leagues/${lid}/`)).length;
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
    const deleted = chunks.flatMap((r) => r.ops).length;
    assert(deleted === docs && chunks.length > 1, `${docs} documents, ${deleted} deleted in ${chunks.length} batches`);
    assert(reqs.slice(leagueAt + 1).every((r) => r.ops.every((op) => op.path === P.user(anna))), 'writes after the league');
  });
  await step('owner deletes league 2 (API)', async () => {
    env.as('Zoe');
    await api.deleteLeague(lid2);
    const left2 = db.paths().filter((p) => p === `leagues/${lid2}` || p.startsWith(`leagues/${lid2}/`));
    assert(left2.length === 0, `left: ${left2.join(', ')}`);
  });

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
  record(false, 'harness crashed', e && (e.stack || e.message));
  document.getElementById('results').textContent = [
    '=== RULES CHECK ===',
    ...lines,
    `MUTATIONS: ${MUTATIONS.length}`,
    `SUMMARY: ${passed} passed, ${failed} failed`,
    '=== END ===',
  ].join('\n');
});
