// Domain API: every league operation of docs/ARCHITECTURE.md §6 on top of any DocStore (demo or Firestore).
//
// Each method checks the signed-in user, their role and the rules of the logic modules BEFORE writing, and
// throws an Error with an Italian message and `err.code`:
//   'unauthenticated'      nobody is signed in;
//   'permission-denied'    the user lacks the role (organizer, owner, deck owner, player of the match...);
//   'invalid-argument'     malformed input (names, URLs, scores, illegal lists...);
//   'failed-precondition'  the league/GP is not in the right state (phase, turn, results missing...);
//   'not-found'            league, GP, deck, match or participant missing.
// Store errors ('aborted', 'unavailable', ...) are passed through unchanged.
//
// Writes touch exactly the documents and fields listed in the §6 table, because firestore.rules only allows
// those. Documents never store an `id` field: the id always comes from the path (both adapters add it on read).
// Sentinels never go inside arrays: penalties[].at is a number from now().
//
// Season format (REGOLAMENTO.md): at every GP the pilots draft the decks (draft.js: the last in the standings picks
// first, never a deck they drove in an earlier GP while they have others), then race Swiss rounds (swiss.js), each
// paired by an organizer once the previous one is over; results are match points (scoring.js), a bye is a 2-0 win
// and a pilot who leaves the evening loses by forfeit and is paired no more.

import { loadPool } from '../logic/cards.js';
import { cardEntries, parseDecklist, resolveDecklist } from '../logic/decklist.js';
import { validateDeck } from '../logic/validate.js';
import { checkChanges, diffDecklists } from '../logic/changes.js';
import { fingerprintDecklist } from '../logic/hash.js';
import { canSubmitLists, effectiveVersion, isRevealed, newGpDoc, withdrawnListsReason } from '../logic/phases.js';
import {
  adminSetResult as applyAdminResult,
  applyForfeit,
  applyReport,
  clearResult as applyClearResult,
  forfeitOf,
  isValidScore,
} from '../logic/results.js';
import {
  applyPick,
  currentPicker,
  deckByPilotFromPicks,
  drivenByPilot,
  eligiblePilots,
  isDraftComplete,
  rollDiceOrder,
  standingsDraftOrder,
  undoLastPick as applyUndoLastPick,
  validatePick,
} from '../logic/draft.js';
import { pairRound, roundsPaired } from '../logic/swiss.js';
import { computeGpResults, computeSeasonStandings } from '../logic/scoring.js';
import { normalizeSettings } from '../logic/settings.js';
import { SERVER_TIME, arrayUnion, deleteField, timestamp } from './sentinels.js';

/** Characters of invite codes: no ambiguous I, O, 0, 1. */
export const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_LENGTH = 10;

// Ids that end up in document paths: Firestore auto-ids, Firebase uids, 'demo_...', 'm_...', '<owner>_<slot>',
// 'g1-r1-A'. Anything else (slashes above all) could address another document.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MIN_LEAGUE_NAME = 3;
const MAX_LEAGUE_NAME = 60;
const MAX_PERSON_NAME = 40;
const MAX_DECK_NAME = 60;
const MAX_LIST_TEXT = 20000;
const MAX_REASON = 300;
// Firestore allows 500 writes per batch, but the security rules may make at most 20 document reads per batch
// (counted per write). Every delete and every match create reads the league document once, so batches of
// such writes stay at 19.
const RULE_CHECKED_BATCH = 19;
// Match creates are the heaviest writes for the rules (about 140 expressions each; Firestore allows 1,000 per request).
const MATCH_BATCH = 4;
const MOXFIELD_URL = /^(?:https?:\/\/)?(?:www\.)?moxfield\.com\/decks\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i;
const GP_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/;
// Salt of a list fingerprint: 16 random bytes as lower-case hex (firestore.rules checks the same pattern).
const SALT_BYTES = 16;
const SALT_PATTERN = /^[0-9a-f]{32}$/;
// How the pick order of a draft was made: d20 rolls, the reverse standings, or by hand (organizer).
const ORDER_METHODS = ['dice', 'standings', 'manual'];
const FORFEITED = 'Questa partita è stata decisa a tavolino: solo un organizzatore può cambiarne il risultato.';

/**
 * Error with an Italian message and a Firestore-style code.
 * @param {string} code
 * @param {string} message
 * @param {object} [extra] extra properties copied on the error (e.g. `validation`)
 * @returns {Error & { code: string }}
 */
function apiError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

/**
 * Uniform float in [0, 1) from `crypto.getRandomValues` (the default rng of invite codes).
 * @returns {number}
 */
function defaultRng() {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] / 4294967296;
}

/**
 * Checks an id that becomes a path segment.
 * @param {unknown} value
 * @param {string} message Italian message when invalid
 * @returns {string}
 */
function checkId(value, message) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw apiError('invalid-argument', message);
  return value;
}

/**
 * Trims and collapses whitespace; non-strings become ''.
 * @param {unknown} value
 * @returns {string}
 */
function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * A person's name in a league: 1..40 characters after trimming.
 * @param {unknown} value
 * @returns {string}
 */
function checkPersonName(value) {
  const name = cleanText(value);
  if (!name) throw apiError('invalid-argument', 'Scrivi il nome con cui ti vedranno gli altri partecipanti.');
  if (name.length > MAX_PERSON_NAME) {
    throw apiError('invalid-argument', `Il nome può avere al massimo ${MAX_PERSON_NAME} caratteri.`);
  }
  return name;
}

/**
 * A league name: 3..60 characters after trimming.
 * @param {unknown} value
 * @returns {string}
 */
function checkLeagueName(value) {
  const name = cleanText(value);
  if (name.length < MIN_LEAGUE_NAME || name.length > MAX_LEAGUE_NAME) {
    throw apiError(
      'invalid-argument',
      `Il nome del campionato deve avere da ${MIN_LEAGUE_NAME} a ${MAX_LEAGUE_NAME} caratteri.`
    );
  }
  return name;
}

/**
 * Integer GP number within the season.
 * @param {unknown} value
 * @param {{ gpCount: number }} settings normalized settings
 * @returns {number}
 */
function checkGpNumber(value, settings) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > settings.gpCount) {
    throw apiError('invalid-argument', `Numero del GP non valido: la stagione ha ${settings.gpCount} GP.`);
  }
  return n;
}

/**
 * Comparison key of a deck name: case, accents and spacing do not make two names different.
 * @param {string} name
 * @returns {string}
 */
function deckNameKey(name) {
  return cleanText(name).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

/**
 * Merges entries with the same name and sorts them by name with plain `<` (the stored Decklist format).
 * @param {{ name: string, qty: number }[]} entries
 * @returns {{ name: string, qty: number }[]}
 */
function mergeEntries(entries) {
  const totals = new Map();
  for (const { name, qty } of entries) totals.set(name, (totals.get(name) || 0) + qty);
  return [...totals]
    .map(([name, qty]) => ({ name, qty }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * A stored decklist whose `main` and `side` keep only the well-formed entries (isCardEntry), as `{ name, qty }`
 * (`[]` when not a list); the other fields are kept. Lists saved by the app come back unchanged. When a list written outside the
 * app loses entries that counted in its fingerprint (canonicalText), the fingerprint recomputed from what is
 * returned no longer matches the receipt.
 * @param {object} list
 * @returns {object}
 */
function withCardEntries(list) {
  const clean = (entries) => cardEntries(entries).map(({ name, qty }) => ({ name, qty }));
  return { ...list, main: clean(list.main), side: clean(list.side) };
}

/**
 * Copy of a document without its `id` (ids live in the path).
 * @param {object} doc
 * @returns {object}
 */
function withoutId(doc) {
  const { id, ...rest } = doc;
  return rest;
}

/**
 * True when two plain documents have the same fields with the same (JSON) values.
 * @param {object | undefined} a
 * @param {object | undefined} b
 * @returns {boolean}
 */
function sameFields(a, b) {
  if (!a || !b) return false;
  const keys = Object.keys(b);
  return Object.keys(a).length === keys.length && keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

/**
 * "A, B e C" for Italian messages.
 * @param {string[]} names
 * @returns {string}
 */
function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
}

/**
 * True when the season has not really started: GP 1 is the current GP, still in development and its lists are
 * not public. Settings, roles and constructor sign-ups are only possible in this window.
 * @param {object} league
 * @param {object | null} gp1
 * @param {number} now
 * @returns {boolean}
 */
function beforeSeasonStart(league, gp1, now) {
  return league.currentGp === 1 && !!gp1 && gp1.status === 'development' && !isRevealed(gp1, now);
}

/**
 * True when the match has its final result: a forfeit, or confirmed with a valid score.
 * @param {object} match
 * @returns {boolean}
 */
function isSettled(match) {
  return forfeitOf(match).length > 0 || (match.status === 'confirmed' && isValidScore(match.g1, match.g2));
}

/**
 * Matches by round, then table.
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
function byRoundAndTable(a, b) {
  const ta = String(a.table);
  const tb = String(b.table);
  return Number(a.round) - Number(b.round) || (ta < tb ? -1 : ta > tb ? 1 : 0);
}

/**
 * Italian explanation of why a GP cannot be completed yet: the matches without a result, with a result still to
 * confirm and with a disputed result (singular/plural forms, each match as "Anna–Bruno al turno 2").
 * @param {number} number
 * @param {{ pending: object[], reported: object[], disputed: object[] }} open
 * @param {(pid: string) => string} nameOf
 * @returns {string}
 */
function unfinishedMessage(head, { pending, reported, disputed }, nameOf) {
  const label = (m) => `${nameOf(m.p1)}–${nameOf(m.p2)} al turno ${m.round}`;
  const labels = (list) => joinNames(list.map(label));
  const parts = [];
  if (pending.length === 1) parts.push(`manca il risultato di ${label(pending[0])}`);
  else if (pending.length > 1) parts.push(`mancano i risultati di ${pending.length} partite (${labels(pending)})`);
  if (reported.length === 1) parts.push(`il risultato di ${label(reported[0])} è ancora da confermare`);
  else if (reported.length > 1) {
    parts.push(`${reported.length} risultati sono ancora da confermare (${labels(reported)})`);
  }
  if (disputed.length === 1) parts.push(`il risultato di ${label(disputed[0])} è contestato`);
  else if (disputed.length > 1) parts.push(`${disputed.length} risultati sono contestati (${labels(disputed)})`);
  return `${head}: ${parts.join('; ')}. Ogni partita deve avere un risultato confermato o una sconfitta a tavolino.`;
}

/**
 * Checks the d20 rolls of a draft order: null, or `{ [pid]: number[] }` with only pilots of the order and every
 * roll an integer 1..20. Returns a copy.
 * @param {unknown} dice
 * @param {string[]} order
 * @returns {Object<string, number[]> | null}
 */
function checkDice(dice, order) {
  if (dice === undefined || dice === null) return null;
  if (typeof dice !== 'object' || Array.isArray(dice)) throw apiError('invalid-argument', 'Tiri di dado non validi.');
  const out = {};
  for (const [pid, rolls] of Object.entries(dice)) {
    const valid =
      order.includes(pid) &&
      Array.isArray(rolls) &&
      rolls.length > 0 &&
      rolls.every((r) => Number.isInteger(r) && r >= 1 && r <= 20);
    if (!valid) throw apiError('invalid-argument', 'Tiri di dado non validi: ogni tiro è un d20 di un pilota del draft.');
    out[pid] = [...rolls];
  }
  return out;
}

/**
 * A random invite code: 10 characters from INVITE_ALPHABET (no I, O, 0, 1).
 * @param {() => number} [rng] float in [0, 1); defaults to the crypto-backed generator
 * @returns {string}
 */
export function generateInviteCode(rng = defaultRng) {
  let code = '';
  for (let i = 0; i < INVITE_LENGTH; i += 1) {
    const r = Number(rng());
    const index = Number.isFinite(r) ? Math.floor(r * INVITE_ALPHABET.length) : 0;
    code += INVITE_ALPHABET[Math.min(INVITE_ALPHABET.length - 1, Math.max(0, index))];
  }
  return code;
}

/**
 * A fresh salt for the fingerprint of one list version: 16 bytes from crypto.getRandomValues as 32 lower-case
 * hex characters. It is stored only in the hidden decklist document, so the public receipt cannot be matched
 * against guessed lists before the reveal.
 * @returns {string}
 * @throws {Error} code 'unavailable' (Italian) when the browser has no crypto.getRandomValues
 */
export function generateSalt() {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw apiError('unavailable', 'Impossibile proteggere l’impronta della lista: il browser non genera numeri casuali sicuri.');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(SALT_BYTES));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Normalizes a Moxfield deck link to `https://moxfield.com/decks/<id>`; '' stays ''.
 * Accepts the www. host, http or no scheme, a trailing slash and a query/fragment (dropped).
 * @param {unknown} value
 * @returns {string}
 * @throws {Error} code 'invalid-argument' (Italian) when it is not a Moxfield deck link
 */
export function normalizeMoxfieldUrl(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw apiError('invalid-argument', 'Link Moxfield non valido.');
  const text = value.trim();
  if (!text) return '';
  const match = MOXFIELD_URL.exec(text);
  if (!match) {
    throw apiError(
      'invalid-argument',
      'Link Moxfield non valido: deve essere del tipo https://moxfield.com/decks/... (oppure lascia il campo vuoto).'
    );
  }
  return `https://moxfield.com/decks/${match[1]}`;
}

/** Document paths of the Firestore layout (§6). */
const P = {
  user: (uid) => `users/${uid}`,
  league: (lid) => `leagues/${lid}`,
  invite: (lid) => `leagues/${lid}/private/invite`,
  joinRequests: (lid) => `leagues/${lid}/joinRequests`,
  joinRequest: (lid, uid) => `leagues/${lid}/joinRequests/${uid}`,
  participants: (lid) => `leagues/${lid}/participants`,
  participant: (lid, pid) => `leagues/${lid}/participants/${pid}`,
  decks: (lid) => `leagues/${lid}/decks`,
  deck: (lid, deckId) => `leagues/${lid}/decks/${deckId}`,
  decklist: (lid, deckId, gp) => `leagues/${lid}/decklists/${deckId}_${gp}`,
  gps: (lid) => `leagues/${lid}/gps`,
  gp: (lid, n) => `leagues/${lid}/gps/${n}`,
  matches: (lid) => `leagues/${lid}/matches`,
  match: (lid, matchId) => `leagues/${lid}/matches/${matchId}`,
};

/**
 * Creates the domain API (docs/ARCHITECTURE.md §6) on top of a DocStore and an Auth adapter.
 * Every method is async (except watchLeague) and validates role and rules before writing; errors carry an
 * Italian message and `err.code`.
 *
 * Methods (see the JSDoc of each one below): listMyLeagues, createLeague, getLeague, getInviteCode,
 * regenerateInviteCode, joinLeague, updateLeague, addManagedParticipant, updateParticipant, saveDeckMeta,
 * setDeckActive, saveDecklist, getDecklist, getEffectiveDecklist, setGpSchedule, proposeDraftOrder, startDraft,
 * makePick, undoLastPick, startRace, pairNextRound, reportResult, adminSetResult, setForfeit, markAbsent,
 * markPresent, clearResult, addPenalty, removePenalty, completeGp, reopenGp, deleteLeague, watchLeague; plus `mode`
 * and `now()` (the injected clock).
 *
 * @param {object} deps
 * @param {import('./docstore-local.js').DocStore} deps.db
 * @param {{ current(): ({ uid: string, displayName: string } | null) }} deps.auth
 * @param {'firebase'|'demo'} [deps.mode]
 * @param {(sets: string[]) => Promise<import('../logic/cards.js').Pool>} [deps.getPool] card pool loader
 * @param {() => number} [deps.now] clock (ms since epoch)
 * @param {() => number} [deps.rng] float in [0, 1) for invite codes, draft dice and Swiss pairings (crypto-backed
 *   by default)
 * @param {() => string} [deps.randomSalt] salt of each saved list version, 32 lower-case hex characters
 *   (generateSalt, i.e. crypto.getRandomValues, by default)
 * @returns {object} the API
 */
export function createApi({
  db,
  auth,
  mode = 'demo',
  getPool = loadPool,
  now = () => Date.now(),
  rng = defaultRng,
  randomSalt = generateSalt,
} = {}) {
  if (!db || !auth || typeof auth.current !== 'function') {
    throw new TypeError('createApi richiede un archivio (db) e un servizio di accesso (auth).');
  }

  // ---------------------------------------------------------------------------------------------- context

  function currentUser() {
    const user = auth.current();
    return user && typeof user.uid === 'string' && user.uid !== '' ? user : null;
  }

  function requireUser() {
    const user = currentUser();
    if (!user) throw apiError('unauthenticated', 'Devi accedere per eseguire questa operazione.');
    return user;
  }

  function isAdminOf(league, uid) {
    return !!uid && Array.isArray(league.adminUids) && league.adminUids.includes(uid);
  }

  function requireAdmin(league, user) {
    if (!isAdminOf(league, user.uid)) {
      throw apiError('permission-denied', 'Solo gli organizzatori del campionato possono farlo.');
    }
  }

  function requireOwner(league, user) {
    if (league.ownerUid !== user.uid) {
      throw apiError('permission-denied', 'Solo il creatore del campionato può farlo.');
    }
  }

  /** The league with normalized settings; 'not-found' when missing. */
  async function loadLeague(lid) {
    checkId(lid, 'Campionato non valido.');
    const league = await db.getDoc(P.league(lid));
    if (!league) throw apiError('not-found', 'Campionato non trovato.');
    return { ...league, settings: normalizeSettings(league.settings) };
  }

  /** Signed-in organizer of the league. */
  async function adminContext(lid) {
    const user = requireUser();
    const league = await loadLeague(lid);
    requireAdmin(league, user);
    return { user, league };
  }

  async function loadGp(lid, n) {
    const gp = await db.getDoc(P.gp(lid, n));
    if (!gp) throw apiError('not-found', `Il GP ${n} non è ancora stato aperto.`);
    return gp;
  }

  const loadParticipants = (lid) => db.getCollection(P.participants(lid));
  const loadDecks = (lid) => db.getCollection(P.decks(lid));
  const loadGps = (lid) => db.getCollection(P.gps(lid));

  function namer(participants) {
    const names = new Map(participants.map((p) => [p.id, p.displayName]));
    return (pid) => names.get(pid) || pid;
  }

  /** Optional name argument: falls back to the account name when missing or blank. */
  function nameOrAccount(value, user) {
    return value === undefined || value === null || cleanText(value) === '' ? user.displayName : value;
  }

  async function commitInChunks(ops, size = RULE_CHECKED_BATCH) {
    for (let i = 0; i < ops.length; i += size) {
      await db.batch(ops.slice(i, i + size));
    }
  }

  // ---------------------------------------------------------------------------------------------- leagues

  /**
   * Leagues of the signed-in user (from users/{uid}.leagues, newest first; deleted leagues are skipped).
   * @returns {Promise<{ id, name, status, currentGp, isAdmin, isOwner }[]>}
   */
  async function listMyLeagues() {
    const user = requireUser();
    const userDoc = await db.getDoc(P.user(user.uid));
    const ids = userDoc && Array.isArray(userDoc.leagues) ? userDoc.leagues : [];
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && ID_PATTERN.test(id)))].reverse();
    const leagues = await Promise.all(unique.map((lid) => db.getDoc(P.league(lid))));
    return leagues.filter(Boolean).map((league) => ({
      id: league.id,
      name: league.name,
      status: league.status,
      currentGp: league.currentGp,
      isAdmin: isAdminOf(league, user.uid),
      isOwner: league.ownerUid === user.uid,
    }));
  }

  /**
   * Creates a league owned by the signed-in user, with its invite code and GP 1; the organizer also joins as
   * a participant unless `organizerPlays` is false. Settings are normalized (settings.js: match points included,
   * unknown fields such as the GP points tables of the previous format dropped).
   * @param {{ name: string, settings?: object, organizerPlays?: boolean, isConstructor?: boolean,
   *   displayName?: string }} args
   * @returns {Promise<string>} the league id
   */
  async function createLeague({ name, settings, organizerPlays = true, isConstructor = true, displayName } = {}) {
    const user = requireUser();
    checkId(user.uid, 'Utente non valido.');
    const leagueName = checkLeagueName(name);
    const cfg = normalizeSettings(settings);
    const playerName = organizerPlays ? checkPersonName(nameOrAccount(displayName, user)) : null;
    const lid = db.newId();
    const ops = [
      {
        type: 'set',
        path: P.league(lid),
        data: {
          name: leagueName,
          ownerUid: user.uid,
          adminUids: [user.uid],
          createdAt: SERVER_TIME,
          status: 'active',
          registrationOpen: true,
          currentGp: 1,
          settings: cfg,
        },
      },
      { type: 'set', path: P.invite(lid), data: { code: generateInviteCode(rng) } },
      { type: 'set', path: P.gp(lid, 1), data: newGpDoc(1) },
    ];
    if (organizerPlays) {
      ops.push({
        type: 'set',
        path: P.participant(lid, user.uid),
        data: {
          uid: user.uid,
          displayName: playerName,
          isConstructor: !!isConstructor,
          active: true,
          managed: false,
          joinedAt: SERVER_TIME,
          joinedGp: 1,
        },
      });
    }
    ops.push({
      type: 'set',
      path: P.user(user.uid),
      data: { displayName: cleanText(user.displayName) || playerName || '', leagues: arrayUnion(lid) },
      merge: true,
    });
    await db.batch(ops);
    return lid;
  }

  /**
   * The league document (settings normalized), or null.
   * @param {string} lid
   * @returns {Promise<object | null>}
   */
  async function getLeague(lid) {
    checkId(lid, 'Campionato non valido.');
    const league = await db.getDoc(P.league(lid));
    return league ? { ...league, settings: normalizeSettings(league.settings) } : null;
  }

  /**
   * The invite code (organizers only); a missing code is generated and saved.
   * @param {string} lid
   * @returns {Promise<string>}
   */
  async function getInviteCode(lid) {
    await adminContext(lid);
    const invite = await db.getDoc(P.invite(lid));
    if (invite && typeof invite.code === 'string' && invite.code !== '') return invite.code;
    const code = generateInviteCode(rng);
    await db.setDoc(P.invite(lid), { code });
    return code;
  }

  /**
   * Replaces the invite code (organizers only): the old link stops working.
   * @param {string} lid
   * @returns {Promise<string>} the new code
   */
  async function regenerateInviteCode(lid) {
    await adminContext(lid);
    const code = generateInviteCode(rng);
    await db.setDoc(P.invite(lid), { code });
    return code;
  }

  /**
   * The signed-in user joins the league with the invite code, also with the season under way. `joinedGp` is the
   * current GP while it is in development, else the next one; only people joining before the GP 1 lists are public
   * can be constructors (otherwise they join as pilot only). An existing participant is refused (but the league is
   * added back to their list of leagues).
   * @param {string} lid
   * @param {string} code
   * @param {{ displayName?: string, isConstructor?: boolean }} [options]
   * @returns {Promise<string>} the participant id (= uid)
   */
  async function joinLeague(lid, code, { displayName, isConstructor = true } = {}) {
    const user = requireUser();
    const pid = checkId(user.uid, 'Utente non valido.');
    const league = await loadLeague(lid);
    const existing = await db.getDoc(P.participant(lid, pid));
    if (existing) {
      await db.setDoc(P.user(pid), { leagues: arrayUnion(lid) }, { merge: true });
      throw apiError('failed-precondition', 'Fai già parte di questo campionato.');
    }
    if (league.status !== 'active') {
      throw apiError('failed-precondition', 'Il campionato è concluso: non ci si può più iscrivere.');
    }
    if (league.registrationOpen !== true) {
      throw apiError('failed-precondition', 'Le iscrizioni sono chiuse: chiedi all’organizzatore di riaprirle.');
    }
    const typed = typeof code === 'string' ? code.replace(/\s+/g, '').toUpperCase() : '';
    const invalidInvite = 'Codice d’invito non valido o scaduto: chiedi un nuovo link all’organizzatore.';
    if (!typed) throw apiError('invalid-argument', invalidInvite);
    // Only organizers may read the code in Firestore: when it is readable (demo mode, or an organizer joining)
    // compare it here; otherwise the security rules compare joinRequests/{uid}.code with it inside the batch.
    let readable = false;
    let expected = null;
    try {
      const invite = await db.getDoc(P.invite(lid));
      readable = true;
      expected = invite && typeof invite.code === 'string' ? invite.code : null;
    } catch (err) {
      if (!err || err.code !== 'permission-denied') throw err;
    }
    if (readable && typed !== expected) throw apiError('permission-denied', invalidInvite);
    const name = checkPersonName(nameOrAccount(displayName, user));
    const gp = await db.getDoc(P.gp(lid, league.currentGp));
    const joinedGp = gp && gp.status === 'development' ? league.currentGp : league.currentGp + 1;
    if (joinedGp > league.settings.gpCount) {
      throw apiError('failed-precondition', 'La stagione è all’ultimo GP: non ci sono più gare a cui partecipare.');
    }
    const constructor = !!isConstructor && joinedGp === 1 && !isRevealed(gp, now());
    const ops = [
      { type: 'set', path: P.joinRequest(lid, pid), data: { code: typed, at: SERVER_TIME } },
      {
        type: 'set',
        path: P.participant(lid, pid),
        data: {
          uid: pid,
          displayName: name,
          isConstructor: constructor,
          active: true,
          managed: false,
          joinedAt: SERVER_TIME,
          joinedGp,
        },
      },
      {
        type: 'set',
        path: P.user(pid),
        data: { displayName: cleanText(user.displayName) || name, leagues: arrayUnion(lid) },
        merge: true,
      },
    ];
    try {
      await db.batch(ops);
    } catch (err) {
      if (err && err.code === 'permission-denied') throw apiError('permission-denied', invalidInvite);
      throw err;
    }
    return pid;
  }

  /**
   * Updates league fields (organizers): `name`, `registrationOpen`, `settings` and `adminUids` (owner only; must
   * keep the owner). `settings` may be partial: it is merged over the current settings and normalized, so the new
   * shape is stored (match points included, the GP points tables of the previous format dropped); it can change
   * only before the GP 1 lists are public.
   * @param {string} lid
   * @param {{ name?: string, registrationOpen?: boolean, settings?: object, adminUids?: string[] }} patch
   * @returns {Promise<void>}
   */
  async function updateLeague(lid, patch) {
    const { user, league } = await adminContext(lid);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw apiError('invalid-argument', 'Modifica del campionato non valida.');
    }
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    const allowed = ['name', 'registrationOpen', 'settings', 'adminUids'];
    const unknown = keys.filter((k) => !allowed.includes(k));
    if (unknown.length > 0) {
      throw apiError('invalid-argument', `Questi campi del campionato non si possono modificare: ${unknown.join(', ')}.`);
    }
    const update = {};
    if (keys.includes('name')) update.name = checkLeagueName(patch.name);
    if (keys.includes('registrationOpen')) {
      if (typeof patch.registrationOpen !== 'boolean') {
        throw apiError('invalid-argument', 'Indica se le iscrizioni sono aperte (sì o no).');
      }
      update.registrationOpen = patch.registrationOpen;
    }
    if (keys.includes('settings')) {
      if (!patch.settings || typeof patch.settings !== 'object' || Array.isArray(patch.settings)) {
        throw apiError('invalid-argument', 'Impostazioni del campionato non valide.');
      }
      const gp1 = await db.getDoc(P.gp(lid, 1));
      if (!beforeSeasonStart(league, gp1, now())) {
        throw apiError(
          'failed-precondition',
          'Le regole non si possono più cambiare: la stagione è iniziata (liste del GP 1 pubblicate).'
        );
      }
      update.settings = normalizeSettings({ ...league.settings, ...patch.settings });
    }
    if (keys.includes('adminUids')) {
      requireOwner(league, user);
      const list = patch.adminUids;
      if (!Array.isArray(list) || list.some((uid) => typeof uid !== 'string' || !ID_PATTERN.test(uid))) {
        throw apiError('invalid-argument', 'Elenco degli organizzatori non valido.');
      }
      const unique = [...new Set(list)];
      if (!unique.includes(league.ownerUid)) {
        throw apiError('invalid-argument', 'Il creatore del campionato deve restare tra gli organizzatori.');
      }
      update.adminUids = unique;
    }
    if (Object.keys(update).length === 0) return;
    await db.updateDoc(P.league(lid), update);
  }

  // ---------------------------------------------------------------------------------------------- participants

  /**
   * Adds a participant without an account (organizers act on their behalf): pid 'm_' + random id. `joinedGp`
   * defaults to the current GP while in development, else the next one. Constructors only before the GP 1 lists
   * are public, and from GP 1.
   * @param {string} lid
   * @param {{ displayName: string, isConstructor?: boolean, joinedGp?: number }} args
   * @returns {Promise<string>} the new pid
   */
  async function addManagedParticipant(lid, { displayName, isConstructor = false, joinedGp } = {}) {
    const { league } = await adminContext(lid);
    const name = checkPersonName(displayName);
    const gp = await db.getDoc(P.gp(lid, league.currentGp));
    const defaultGp = gp && gp.status === 'development' ? league.currentGp : league.currentGp + 1;
    const from = joinedGp === undefined || joinedGp === null || joinedGp === '' ? defaultGp : Number(joinedGp);
    if (!Number.isInteger(from) || from < 1 || from > league.settings.gpCount) {
      throw apiError('invalid-argument', `GP di ingresso non valido: scegli un numero da 1 a ${league.settings.gpCount}.`);
    }
    if (isConstructor) {
      const gp1 = league.currentGp === 1 ? gp : await db.getDoc(P.gp(lid, 1));
      if (from !== 1 || !beforeSeasonStart(league, gp1, now())) {
        throw apiError(
          'failed-precondition',
          'Dopo la pubblicazione delle liste del GP 1 si possono aggiungere solo piloti (un costruttore parte dal GP 1).'
        );
      }
    }
    const pid = `m_${db.newId()}`;
    await db.setDoc(P.participant(lid, pid), {
      uid: null,
      displayName: name,
      isConstructor: !!isConstructor,
      active: true,
      managed: true,
      joinedAt: SERVER_TIME,
      joinedGp: from,
    });
    return pid;
  }

  /**
   * Updates a participant: the participant themselves may change only `displayName`; organizers may also
   * change `active` (a pilot made inactive takes part in no more drafts; their decks stay in the draft), `joinedGp`
   * and `isConstructor` (becoming a constructor only before the GP 1 lists are public, becoming pilot-only also
   * after: their decks leave the race).
   * @param {string} lid
   * @param {string} pid
   * @param {{ displayName?: string, isConstructor?: boolean, active?: boolean, joinedGp?: number }} patch
   * @returns {Promise<void>}
   */
  async function updateParticipant(lid, pid, patch) {
    const user = requireUser();
    const league = await loadLeague(lid);
    checkId(pid, 'Partecipante non valido.');
    const admin = isAdminOf(league, user.uid);
    if (!admin && pid !== user.uid) throw apiError('permission-denied', 'Puoi modificare solo il tuo nome.');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw apiError('invalid-argument', 'Modifica del partecipante non valida.');
    }
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    const allowed = admin ? ['displayName', 'isConstructor', 'active', 'joinedGp'] : ['displayName'];
    const bad = keys.filter((k) => !allowed.includes(k));
    if (bad.length > 0) {
      if (!admin) throw apiError('permission-denied', 'Puoi modificare solo il tuo nome.');
      throw apiError('invalid-argument', `Questi campi del partecipante non si possono modificare: ${bad.join(', ')}.`);
    }
    const participant = await db.getDoc(P.participant(lid, pid));
    if (!participant) throw apiError('not-found', 'Partecipante non trovato.');
    const update = {};
    if (keys.includes('displayName')) update.displayName = checkPersonName(patch.displayName);
    if (keys.includes('active')) {
      if (typeof patch.active !== 'boolean') throw apiError('invalid-argument', 'Stato del partecipante non valido.');
      update.active = patch.active;
    }
    if (keys.includes('joinedGp')) {
      const n = Number(patch.joinedGp);
      if (!Number.isInteger(n) || n < 1 || n > league.settings.gpCount) {
        throw apiError('invalid-argument', `GP di ingresso non valido: scegli un numero da 1 a ${league.settings.gpCount}.`);
      }
      update.joinedGp = n;
    }
    if (keys.includes('isConstructor')) {
      if (typeof patch.isConstructor !== 'boolean') throw apiError('invalid-argument', 'Ruolo non valido.');
      if (patch.isConstructor !== participant.isConstructor) {
        // Becoming a constructor after the GP 1 lists are public would mean building decks after seeing the
        // others'. The other way (a constructor without decks, or who gives up) stays possible.
        const gp1 = patch.isConstructor ? await db.getDoc(P.gp(lid, 1)) : null;
        if (patch.isConstructor && !beforeSeasonStart(league, gp1, now())) {
          throw apiError(
            'failed-precondition',
            'Dopo la pubblicazione delle liste del GP 1 un pilota non può più diventare costruttore: può restare solo pilota.'
          );
        }
        const from = update.joinedGp ?? participant.joinedGp ?? 1;
        if (patch.isConstructor && from !== 1) {
          throw apiError('failed-precondition', 'Un costruttore deve partecipare dal GP 1.');
        }
      }
      update.isConstructor = patch.isConstructor;
    }
    if (Object.keys(update).length === 0) return;
    await db.updateDoc(P.participant(lid, pid), update);
  }

  // ---------------------------------------------------------------------------------------------- decks

  /**
   * Creates a deck or renames it (deck owner or organizer). The deck id is `${ownerId}_${slot}`; only
   * constructors own decks. Names: 1..60 characters, unique in the league (case, accents and spacing ignored),
   * frozen once the GP 1 lists are public (organizers exempt). Once the GP 1 lists are public only an organizer
   * can create a deck (a late deck enters by organizer decision). On update, an omitted name keeps the current
   * one. The Moxfield link belongs to each list version
   * (saveDecklist): a `moxfieldUrl` passed here is ignored.
   * @param {string} lid
   * @param {{ ownerId: string, slot: number, name?: string }} args
   * @returns {Promise<string>} the deck id
   */
  async function saveDeckMeta(lid, { ownerId, slot, name } = {}) {
    const user = requireUser();
    const league = await loadLeague(lid);
    const admin = isAdminOf(league, user.uid);
    checkId(ownerId, 'Costruttore non valido.');
    if (!admin && ownerId !== user.uid) throw apiError('permission-denied', 'Puoi modificare solo i tuoi mazzi.');
    const max = league.settings.decksPerConstructor;
    const s = Number(slot);
    if (!Number.isInteger(s) || s < 1 || s > max) {
      throw apiError('invalid-argument', `Ogni costruttore consegna ${max} mazzi: scegli il mazzo da 1 a ${max}.`);
    }
    const owner = await db.getDoc(P.participant(lid, ownerId));
    if (!owner) throw apiError('not-found', 'Costruttore non trovato.');
    if (owner.isConstructor !== true) {
      throw apiError('failed-precondition', 'Solo i costruttori consegnano mazzi: questo partecipante è solo pilota.');
    }
    const deckId = `${ownerId}_${s}`;
    const decks = await loadDecks(lid);
    const existing = decks.find((d) => d.id === deckId) || null;
    // The GP 1 lists of everybody are public from the GP 1 reveal: a deck created after that would be built
    // knowing them (rules: isNewDeck).
    const gp1 = admin ? null : await db.getDoc(P.gp(lid, 1));
    if (!existing) {
      if (!admin && isRevealed(gp1, now())) {
        throw apiError(
          'failed-precondition',
          'Le liste del GP 1 sono già state pubblicate: un nuovo mazzo lo può aggiungere solo un organizzatore.'
        );
      }
    }

    const deckName = existing && name === undefined ? existing.name : cleanText(name);
    if (!deckName) throw apiError('invalid-argument', 'Dai un nome al mazzo.');
    if (deckName.length > MAX_DECK_NAME) {
      throw apiError('invalid-argument', `Il nome del mazzo può avere al massimo ${MAX_DECK_NAME} caratteri.`);
    }
    const key = deckNameKey(deckName);
    const clash = decks.find((d) => d.id !== deckId && typeof d.name === 'string' && deckNameKey(d.name) === key);
    if (clash) {
      throw apiError('invalid-argument', `Esiste già un mazzo chiamato «${clash.name}»: scegli un altro nome.`);
    }

    if (existing) {
      if (deckName === existing.name) return deckId;
      if (!admin && isRevealed(gp1, now())) {
        throw apiError(
          'failed-precondition',
          'Il nome del mazzo non si può più cambiare: le liste del GP 1 sono già state pubblicate.'
        );
      }
      await db.updateDoc(P.deck(lid, deckId), { name: deckName });
    } else {
      await db.setDoc(P.deck(lid, deckId), {
        ownerId,
        slot: s,
        name: deckName,
        active: true,
        submissions: {},
        createdAt: SERVER_TIME,
      });
    }
    return deckId;
  }

  /**
   * Withdraws (active false) or reinstates a deck (organizers): withdrawn decks cannot be picked in the drafts that
   * start afterwards.
   * @param {string} lid
   * @param {string} deckId
   * @param {boolean} active
   * @returns {Promise<void>}
   */
  async function setDeckActive(lid, deckId, active) {
    await adminContext(lid);
    checkId(deckId, 'Mazzo non valido.');
    if (typeof active !== 'boolean') throw apiError('invalid-argument', 'Stato del mazzo non valido.');
    const deck = await db.getDoc(P.deck(lid, deckId));
    if (!deck) throw apiError('not-found', 'Mazzo non trovato.');
    if (active && deck.active === false) {
      // A «Solo pilota» does not build: their decks stay withdrawn until they are a constructor again.
      const owner = await db.getDoc(P.participant(lid, deck.ownerId));
      if (!owner || owner.isConstructor !== true) {
        throw apiError(
          'failed-precondition',
          'Il proprietario di questo mazzo è solo pilota: cambia il suo ruolo in costruttore da Gestione prima di rimettere in gara il mazzo.'
        );
      }
    }
    await db.updateDoc(P.deck(lid, deckId), { active });
  }

  // ---------------------------------------------------------------------------------------------- decklists

  /**
   * A decklist document as stored (no visibility emulation), with only its well-formed entries (withCardEntries);
   * null when missing or not readable.
   */
  async function readDecklist(lid, deckId, gp) {
    let list;
    try {
      list = await db.getDoc(P.decklist(lid, deckId, gp));
    } catch (err) {
      if (err && err.code === 'permission-denied') return null;
      throw err;
    }
    return list ? withCardEntries(list) : null;
  }

  /**
   * Submits the list of a deck for the current GP (deck owner or organizer), while `canSubmitLists` allows it.
   * An owner withdrawn from the league (participant `active: false`) is refused: their decks keep racing with the
   * last list they delivered and only an organizer can change it (REGOLAMENTO, Ritiri).
   * The text is parsed, resolved against the league's card pool and validated; for non-organizers unreadable
   * lines, an illegal list or more than `maxChanges` changes (on the 75, against the deck's list effective in
   * the previous GP, well-formed entries only) are errors (`err.validation`, `err.parseErrors`, `err.changes`,
   * `err.diff` carry the details). Organizers may force any list: unknown cards are then kept under their typed
   * name.
   * From GP 2 on, a deck without a list of an earlier GP gets one only from an organizer (a late deck enters
   * by organizer decision). `moxfieldUrl` ('' or a Moxfield deck link, normalized) is stored with this version
   * and hidden like the list. Every version gets a new random salt, stored in the hidden list only; the public
   * receipt holds fingerprintDecklist(list, salt).
   * @param {string} lid
   * @param {{ deckId: string, text: string, moxfieldUrl?: string }} args
   * @returns {Promise<{ gp: number, fingerprint: string, changes: number | null, maxChanges: number,
   *   changesMessage: string, validation: object, diff: object | null, parseErrors: object[], ignored: object[],
   *   moxfieldUrl: string }>}
   */
  async function saveDecklist(lid, { deckId, text, moxfieldUrl = '' } = {}) {
    const user = requireUser();
    const league = await loadLeague(lid);
    const admin = isAdminOf(league, user.uid);
    checkId(deckId, 'Mazzo non valido.');
    const deck = await db.getDoc(P.deck(lid, deckId));
    if (!deck) throw apiError('not-found', 'Mazzo non trovato.');
    if (!admin && deck.ownerId !== user.uid) {
      throw apiError('permission-denied', 'Puoi consegnare solo le liste dei tuoi mazzi.');
    }
    if (!admin) {
      // A constructor who withdrew delivers no more lists: their decks stay in the draft with the last one
      // (REGOLAMENTO, Ritiri). Organizers still can (rules: isDecklistWrite, isOwnSubmission read the participant).
      const owner = await db.getDoc(P.participant(lid, deck.ownerId));
      if (!owner) throw apiError('not-found', 'Costruttore non trovato.');
      if (owner.active === false) throw apiError('failed-precondition', withdrawnListsReason());
    }
    const n = league.currentGp;
    const gp = await db.getDoc(P.gp(lid, n));
    const window = canSubmitLists({ league, gp, now: now(), isAdmin: admin });
    if (!window.ok) throw apiError('failed-precondition', window.reason);
    // The previous version is the baseline of the changes; without one, from GP 2 on the list would be a whole
    // new deck built after seeing the published lists (rules: isOwnSubmission, isDecklistWrite).
    const prevVersion = effectiveVersion(deck, n - 1);
    if (!admin && n > 1 && prevVersion === null) {
      throw apiError(
        'failed-precondition',
        'Questo mazzo non ha liste dei GP precedenti: dopo la pubblicazione delle liste del GP 1 solo un organizzatore può consegnare un mazzo nuovo.'
      );
    }
    if (typeof text !== 'string' || text.trim() === '') {
      throw apiError('invalid-argument', 'Incolla la lista del mazzo (main deck e sideboard).');
    }
    if (text.length > MAX_LIST_TEXT) {
      throw apiError('invalid-argument', 'La lista è troppo lunga: incolla solo il main deck e la sideboard.');
    }
    const link = normalizeMoxfieldUrl(moxfieldUrl);

    const parsed = parseDecklist(text);
    if (parsed.errors.length > 0 && !admin) {
      const lines = parsed.errors.map((e) => `Riga ${e.line}: ${e.message}`).join(' ');
      throw apiError('invalid-argument', `Alcune righe della lista non sono leggibili. ${lines}`, {
        parseErrors: parsed.errors,
      });
    }
    const pool = await getPool(league.settings.sets);
    const resolved = resolveDecklist(parsed, pool);
    const validation = validateDeck(resolved, pool, league.settings);
    if (!validation.ok && !admin) {
      const reasons = validation.errors.map((e) => e.message).join(' ');
      throw apiError('invalid-argument', `La lista non è valida. ${reasons}`, {
        validation,
        parseErrors: parsed.errors,
      });
    }
    const unknownIn = (zone) =>
      resolved.unknown.filter((u) => (u.zone === 'side') === (zone === 'side')).map((u) => ({ name: u.name, qty: u.qty }));
    const list = {
      main: mergeEntries([...resolved.main, ...unknownIn('main')]),
      side: mergeEntries([...resolved.side, ...unknownIn('side')]),
    };
    if (list.main.length === 0 && list.side.length === 0) {
      throw apiError('invalid-argument', 'La lista è vuota: incolla il main deck e la sideboard.');
    }

    let prev = null;
    if (prevVersion !== null) {
      prev = await readDecklist(lid, deckId, prevVersion);
      if (!prev && !admin) {
        throw apiError(
          'failed-precondition',
          `Impossibile leggere la lista del GP ${prevVersion} di questo mazzo: i cambi non si possono contare.`
        );
      }
    }
    const check = checkChanges(prev, list, league.settings);
    const diff = prev ? diffDecklists(prev, list) : null;
    if (!check.ok && !admin) {
      throw apiError('invalid-argument', `Troppi cambi rispetto alla lista del GP ${prevVersion}: ${check.message}`, {
        validation,
        changes: check.changes,
        diff,
      });
    }

    const salt = randomSalt();
    if (typeof salt !== 'string' || !SALT_PATTERN.test(salt)) {
      throw apiError('internal', 'Impossibile proteggere l’impronta della lista: riprova.');
    }
    const fingerprint = await fingerprintDecklist(list, salt);
    await db.batch([
      {
        type: 'set',
        path: P.decklist(lid, deckId, n),
        data: {
          deckId,
          ownerId: deck.ownerId,
          gp: n,
          main: list.main,
          side: list.side,
          raw: text,
          moxfieldUrl: link,
          salt,
          fingerprint,
          submittedBy: user.uid,
          submittedAt: SERVER_TIME,
        },
      },
      {
        type: 'update',
        path: P.deck(lid, deckId),
        data: {
          [`submissions.${n}`]: {
            fingerprint,
            at: SERVER_TIME,
            changes: check.changes,
            mainCount: validation.mainCount,
            sideCount: validation.sideCount,
            by: user.uid,
          },
        },
      },
    ]);
    return {
      gp: n,
      fingerprint,
      changes: check.changes,
      maxChanges: check.max,
      changesMessage: check.message,
      validation,
      diff,
      parseErrors: parsed.errors,
      ignored: parsed.ignored,
      moxfieldUrl: link,
    };
  }

  /**
   * One version of a deck's list. Lists stay hidden until their GP is revealed, except to the deck owner and to
   * whoever submitted the list: `{ hidden: true }` in that case (the Firestore rule, emulated in every mode).
   * `main` and `side` hold only the well-formed entries (`{ name, qty }`, see withCardEntries): the rules cannot
   * check the entries, and the pages must never render anything else. A list with malformed entries that counted
   * in its fingerprint then fails the check against its receipt (the deck page shows «non coincide»).
   * @param {string} lid
   * @param {string} deckId
   * @param {number} gp list version (GP number)
   * @returns {Promise<object | { hidden: true } | null>} the Decklist, hidden, or null when there is none
   */
  async function getDecklist(lid, deckId, gp) {
    checkId(lid, 'Campionato non valido.');
    checkId(deckId, 'Mazzo non valido.');
    const n = Number(gp);
    if (!Number.isInteger(n) || n < 1) throw apiError('invalid-argument', 'Numero del GP non valido.');
    const user = currentUser();
    const gpDoc = await db.getDoc(P.gp(lid, n));
    let list;
    try {
      list = await db.getDoc(P.decklist(lid, deckId, n));
    } catch (err) {
      if (err && err.code === 'permission-denied') return { hidden: true };
      throw err;
    }
    if (!list) return null;
    const mine = !!user && (list.ownerId === user.uid || list.submittedBy === user.uid);
    if (!mine && !isRevealed(gpDoc, now())) return { hidden: true };
    return withCardEntries(list);
  }

  /**
   * The list a deck uses in GP `gp` (its latest version up to that GP), with the same visibility as getDecklist.
   * @param {string} lid
   * @param {object | string} deck the deck document (or its id)
   * @param {number} gp
   * @returns {Promise<{ version: number, list: object } | { hidden: true } | null>}
   */
  async function getEffectiveDecklist(lid, deck, gp) {
    let deckDoc = deck;
    if (typeof deck === 'string') {
      checkId(lid, 'Campionato non valido.');
      deckDoc = await db.getDoc(P.deck(lid, checkId(deck, 'Mazzo non valido.')));
      if (!deckDoc) return null;
    }
    if (!deckDoc || typeof deckDoc.id !== 'string') throw apiError('invalid-argument', 'Mazzo non valido.');
    const version = effectiveVersion(deckDoc, gp);
    if (version === null) return null;
    const list = await getDecklist(lid, deckDoc.id, version);
    if (!list) return null;
    if (list.hidden) return { hidden: true };
    return { version, list };
  }

  // ---------------------------------------------------------------------------------------------- GP schedule

  /**
   * Sets the planned date of a GP and/or the time its lists become public (organizers). `date`: 'YYYY-MM-DD'
   * or 'YYYY-MM-DDTHH:mm', '' or null to clear. `revealAt`: ms (or Date), 'now' (server time), null to clear; it can change only
   * while the GP is in development. Omitted fields are left unchanged.
   * @param {string} lid
   * @param {number} n
   * @param {{ date?: string | null, revealAt?: number | Date | null }} args
   * @returns {Promise<void>}
   */
  async function setGpSchedule(lid, n, { date, revealAt } = {}) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    const gp = await loadGp(lid, number);
    const update = {};
    if (date !== undefined) {
      if (date === null || (typeof date === 'string' && date.trim() === '')) {
        update.date = null;
      } else {
        const text = typeof date === 'string' ? date.trim() : '';
        if (!GP_DATE.test(text) || Number.isNaN(Date.parse(text.length === 10 ? `${text}T00:00` : text))) {
          throw apiError('invalid-argument', 'Data del GP non valida: usa il formato AAAA-MM-GG oppure AAAA-MM-GGTHH:MM.');
        }
        update.date = text;
      }
    }
    if (revealAt !== undefined) {
      if (gp.status !== 'development') {
        throw apiError('failed-precondition', 'La gara di questo GP è già partita: le liste sono pubbliche.');
      }
      if (revealAt === null || revealAt === '') {
        update.revealAt = null;
      } else if (revealAt === 'now') {
        // Server time: the security rules compare revealAt with the server clock, not this device's.
        update.revealAt = SERVER_TIME;
      } else {
        const ms = revealAt instanceof Date ? revealAt.getTime() : Number(revealAt);
        if (!Number.isFinite(ms) || ms <= 0) {
          throw apiError('invalid-argument', 'Orario di pubblicazione delle liste non valido.');
        }
        update.revealAt = timestamp(Math.round(ms));
      }
    }
    if (Object.keys(update).length === 0) return;
    await db.updateDoc(P.gp(lid, number), update);
  }

  // ---------------------------------------------------------------------------------------------- draft

  /**
   * The rulebook pick order of GP n (nothing is written): GP 1 by dice, from GP 2 the reverse drivers' standings
   * with dice among the pilots sharing a position (draft.js), for the participants who can race GP n.
   * @param {string} lid
   * @param {number} n
   * @returns {Promise<{ order: string[], dice: Object<string, number[]> | null, method: 'dice' | 'standings' }>}
   */
  async function proposeDraftOrder(lid, n) {
    const league = await loadLeague(lid);
    const number = checkGpNumber(n, league.settings);
    const participants = await loadParticipants(lid);
    const pids = eligiblePilots({ participants, gpNumber: number });
    if (number === 1) {
      const { order, dice } = rollDiceOrder(pids, rng);
      return { order, dice, method: 'dice' };
    }
    const [decks, gps] = await Promise.all([loadDecks(lid), loadGps(lid)]);
    const season = computeSeasonStandings({ settings: league.settings, participants, decks, gps });
    const { order, dice } = standingsDraftOrder({ pids, season, rng });
    return { order, dice, method: 'standings' };
  }

  /**
   * Opens the draft of the current GP (organizers): the GP must be in development (or in draft with no pick yet,
   * to restart it, e.g. without a pilot who is absent), every pid can race GP n, at least 2 pilots and at least as
   * many decks in the draft as pilots. Without `order` the rulebook order of proposeDraftOrder is used; the
   * organizer may pass any order of present pilots (method 'manual'). Writes the order and, for the security rules
   * of the picks, the decks in the draft (`draftDecks`: not withdrawn, with a list for the GP) and the decks every
   * pilot drove in the earlier GPs (`driven`). The lists of the GP become public now if they were not already.
   * @param {string} lid
   * @param {number} n
   * @param {{ order?: string[], dice?: Object<string, number[]> | null, method?: 'dice'|'standings'|'manual' }} [args]
   * @returns {Promise<{ order: string[], dice: Object<string, number[]> | null, method: string }>}
   */
  async function startDraft(lid, n, { order, dice = null, method } = {}) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    if (league.status !== 'active') throw apiError('failed-precondition', 'Il campionato è concluso.');
    if (number !== league.currentGp) {
      throw apiError('failed-precondition', `Il draft si fa solo per il GP in preparazione (GP ${league.currentGp}).`);
    }
    if (number > 1) {
      const previous = await db.getDoc(P.gp(lid, number - 1));
      if (!previous || previous.status !== 'completed') {
        throw apiError('failed-precondition', `Il GP ${number - 1} non è ancora concluso.`);
      }
    }
    const gp = await loadGp(lid, number);
    const restart = gp.status === 'draft' && (!Array.isArray(gp.picks) || gp.picks.length === 0);
    if (gp.status !== 'development' && !restart) {
      throw apiError(
        'failed-precondition',
        gp.status === 'draft'
          ? 'Il draft è già iniziato: per ricominciarlo annulla prima tutte le scelte.'
          : 'La gara di questo GP è già partita.'
      );
    }
    const plan =
      order === undefined || order === null
        ? await proposeDraftOrder(lid, number)
        : { order, dice, method: method === undefined || method === null ? 'manual' : method };
    if (!Array.isArray(plan.order) || plan.order.some((pid) => typeof pid !== 'string' || !ID_PATTERN.test(pid))) {
      throw apiError('invalid-argument', 'Ordine del draft non valido.');
    }
    if (new Set(plan.order).size !== plan.order.length) {
      throw apiError('invalid-argument', 'Un pilota compare due volte nell’ordine del draft.');
    }
    if (!ORDER_METHODS.includes(plan.method)) {
      throw apiError('invalid-argument', 'Metodo dell’ordine del draft non valido (dado, classifica o manuale).');
    }
    const diceMap = checkDice(plan.dice, plan.order);
    const [participants, decks, gps] = await Promise.all([loadParticipants(lid), loadDecks(lid), loadGps(lid)]);
    const nameOf = namer(participants);
    const eligible = new Set(eligiblePilots({ participants, gpNumber: number }));
    const excluded = plan.order.filter((pid) => !eligible.has(pid));
    if (excluded.length > 0) {
      const verb = excluded.length === 1 ? 'Non può' : 'Non possono';
      throw apiError('invalid-argument', `${verb} correre il GP ${number}: ${joinNames(excluded.map(nameOf))}.`);
    }
    if (plan.order.length < 2) {
      throw apiError('failed-precondition', 'Servono almeno 2 piloti per correre un GP.');
    }
    const draftDecks = decks
      .filter((d) => d.active !== false && effectiveVersion(d, number) !== null)
      .map((d) => d.id)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (draftDecks.length < plan.order.length) {
      throw apiError(
        'failed-precondition',
        `Mazzi insufficienti: ${draftDecks.length} con la lista per il GP ${number}, ` +
          `ne servono almeno ${plan.order.length} (uno per pilota).`
      );
    }
    const update = {
      status: 'draft',
      draftOrder: [...plan.order],
      dice: diceMap,
      orderMethod: plan.method,
      draftDecks,
      driven: drivenByPilot({ gps, pids: plan.order, gpNumber: number }),
      picks: [],
      pickedDeckIds: [],
    };
    // The lists become public now, unless they already were. Server time: the security rules compare revealAt
    // with the server clock, not this device's.
    if (!isRevealed(gp, now())) update.revealAt = SERVER_TIME;
    await db.updateDoc(P.gp(lid, number), update);
    return { order: [...plan.order], dice: diceMap, method: plan.method };
  }

  /**
   * Picks a deck in the draft: the pilot on turn for themselves, or an organizer for the pilot on turn (`pid`).
   * The deck must be in the draft, not picked yet and not one the pilot drove in an earlier GP, unless they drove
   * every deck still free (validatePick in draft.js). Transaction on the GP; only `picks` and `pickedDeckIds`
   * change.
   * @param {string} lid
   * @param {number} n
   * @param {string} deckId
   * @param {{ pid?: string }} [options] defaults to the signed-in user
   * @returns {Promise<{ pid: string, deckId: string, at: number, by: string }>} the pick
   */
  async function makePick(lid, n, deckId, { pid } = {}) {
    const user = requireUser();
    const league = await loadLeague(lid);
    const number = checkGpNumber(n, league.settings);
    checkId(deckId, 'Mazzo non valido.');
    const admin = isAdminOf(league, user.uid);
    const picker = pid === undefined || pid === null ? user.uid : checkId(pid, 'Pilota non valido.');
    if (picker !== user.uid && !admin) {
      throw apiError('permission-denied', 'Solo un organizzatore può scegliere al posto di un altro pilota.');
    }
    const deck = await db.getDoc(P.deck(lid, deckId));
    if (!deck) throw apiError('not-found', 'Mazzo non trovato.');
    const at = now();
    return db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      if (gp.status === 'draft' && !isDraftComplete(gp) && currentPicker(gp) !== picker) {
        throw apiError('failed-precondition', picker === user.uid ? 'Non è il tuo turno.' : 'Non è il turno di questo pilota.');
      }
      const check = validatePick({ gp, pid: picker, deckId, deck: { ...deck, id: deckId } });
      if (!check.ok) {
        const reason = picker === user.uid ? check.reason : check.reason.replace('Hai già guidato', 'Ha già guidato');
        throw apiError('failed-precondition', reason);
      }
      const next = applyPick(gp, { pid: picker, deckId, at, by: user.uid });
      tx.update(P.gp(lid, number), { picks: next.picks, pickedDeckIds: next.pickedDeckIds });
      return { ...next.picks[next.picks.length - 1] };
    });
  }

  /**
   * Removes the last pick of a running draft (organizers). With `expect` (the pick the organizer is looking at:
   * number of picks, and pilot and deck of the last one) nothing is undone when the stored picks differ, e.g.
   * because the pilot on turn picked meanwhile.
   * @param {string} lid
   * @param {number} n
   * @param {{ expect?: { count: number, pid: string, deckId: string } | null }} [options]
   * @returns {Promise<object>} the removed pick
   */
  async function undoLastPick(lid, n, { expect = null } = {}) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    if (
      expect !== null &&
      expect !== undefined &&
      (typeof expect !== 'object' ||
        !Number.isInteger(expect.count) ||
        expect.count < 1 ||
        typeof expect.pid !== 'string' ||
        typeof expect.deckId !== 'string')
    ) {
      throw apiError('invalid-argument', 'Scelta da annullare non valida.');
    }
    return db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      if (gp.status !== 'draft') {
        throw apiError('failed-precondition', 'Il draft non è in corso: le scelte non si possono più annullare.');
      }
      const picks = Array.isArray(gp.picks) ? gp.picks : [];
      if (picks.length === 0) throw apiError('failed-precondition', 'Non ci sono scelte da annullare.');
      const last = picks[picks.length - 1] || {};
      if (expect && (picks.length !== expect.count || last.pid !== expect.pid || last.deckId !== expect.deckId)) {
        throw apiError('failed-precondition', 'La scelta da annullare è cambiata: ricontrolla e riprova.');
      }
      const next = applyUndoLastPick(gp);
      tx.update(P.gp(lid, number), { picks: next.picks, pickedDeckIds: next.pickedDeckIds });
      return { ...picks[picks.length - 1] };
    });
  }

  // ---------------------------------------------------------------------------------------------- race

  /**
   * Writes the matches of round `round` of `gp` (pairRound in swiss.js over `matches`, the matches of the GP so
   * far), in batches of MATCH_BATCH (the security rules check every match create), then returns the round: the
   * caller writes the GP (the bye). Matches carry no timestamps.
   */
  async function writeRound(lid, league, gp, matches, round) {
    const number = Number(gp.number);
    const { pairs, bye, rematches } = pairRound({ gp, matches, settings: league.settings, round, rng });
    const created = pairs.map((p) => ({
      id: `g${number}-r${round}-${p.table}`,
      gp: number,
      round,
      table: p.table,
      p1: p.p1,
      p2: p.p2,
      d1: gp.deckByPilot[p.p1],
      d2: gp.deckByPilot[p.p2],
      g1: null,
      g2: null,
      status: 'pending',
      reports: {},
      adminResult: null,
      forfeit: null,
      confirmedAt: null,
      updatedAt: null,
      updatedBy: null,
    }));
    await commitInChunks(
      created.map((m) => ({ type: 'set', path: P.match(lid, m.id), data: withoutId(m) })),
      MATCH_BATCH
    );
    return { round, matches: created, bye, rematches };
  }

  /** The `byes` of a GP with the bye of `round` set to `pid` (or removed when null). */
  function byesWith(gp, round, pid) {
    const byes = { ...(gp.byes && typeof gp.byes === 'object' ? gp.byes : {}) };
    delete byes[String(round)];
    if (pid) byes[String(round)] = pid;
    return byes;
  }

  /**
   * Starts the race once every pilot has picked (organizers): freezes `pilots` (= draft order) and `deckByPilot`
   * (from the picks) and pairs round 1 at random (swiss.js). Matches of the GP left by an interrupted earlier start
   * are deleted first; then the matches of round 1, then the GP (status racing, the bye of round 1 if any).
   * @param {string} lid
   * @param {number} n
   * @returns {Promise<{ round: number, matches: object[], bye: string | null, rematches: number }>} round 1
   */
  async function startRace(lid, n) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    const gp = await loadGp(lid, number);
    if (gp.status !== 'draft') {
      throw apiError(
        'failed-precondition',
        gp.status === 'development' ? 'Il draft di questo GP non è ancora iniziato.' : 'La gara di questo GP è già partita.'
      );
    }
    const pilots = Array.isArray(gp.draftOrder) ? [...gp.draftOrder] : [];
    const deckByPilot = deckByPilotFromPicks(gp.picks);
    if (!isDraftComplete(gp) || pilots.some((pid) => !deckByPilot[pid])) {
      throw apiError('failed-precondition', 'Il draft non è concluso: tutti i piloti devono scegliere il mazzo.');
    }
    const stale = (await db.getCollection(P.matches(lid))).filter((m) => Number(m.gp) === number);
    await commitInChunks(stale.map((m) => ({ type: 'delete', path: P.match(lid, m.id) })));
    const racing = { ...gp, pilots, deckByPilot, byes: {}, absent: [] };
    const first = await writeRound(lid, league, racing, [], 1);
    await db.updateDoc(P.gp(lid, number), {
      status: 'racing',
      pilots,
      deckByPilot,
      byes: byesWith(racing, 1, first.bye),
      absent: [],
      startedAt: SERVER_TIME,
    });
    return first;
  }

  /**
   * Pairs the next Swiss round of the racing GP n (organizers): fewer rounds than settings.roundsPerGp so far,
   * every match of the GP with its final result (else failed-precondition with `err.unfinished`, as completeGp)
   * and at least 2 pilots not absent. With `redo` it pairs again the last round instead, while none of its matches
   * has a result, a report or a forfeit (an interrupted pairing, a pilot who left right after it): its matches
   * and bye are removed first. Writes the matches of the round, then the bye (`gp.byes`).
   * @param {string} lid
   * @param {number} n
   * @param {{ redo?: boolean }} [options]
   * @returns {Promise<{ round: number, matches: object[], bye: string | null, rematches: number }>}
   */
  async function pairNextRound(lid, n, { redo = false } = {}) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    const gp = await loadGp(lid, number);
    if (gp.status !== 'racing') {
      throw apiError(
        'failed-precondition',
        gp.status === 'completed' ? 'Questo GP è già concluso.' : 'La gara di questo GP non è ancora partita.'
      );
    }
    const [allMatches, participants] = await Promise.all([db.getCollection(P.matches(lid)), loadParticipants(lid)]);
    let matches = allMatches.filter((m) => Number(m.gp) === number).sort(byRoundAndTable);
    let paired = roundsPaired(gp, matches);
    let base = gp;
    if (redo) {
      const last = matches.filter((m) => Number(m.round) === paired);
      const touched = last.some(
        (m) => m.status !== 'pending' || forfeitOf(m).length > 0 || (m.reports && Object.keys(m.reports).length > 0)
      );
      if (paired === 0 || touched) {
        throw apiError(
          'failed-precondition',
          'Gli accoppiamenti si possono rifare solo finché nessuna partita del turno ha un risultato.'
        );
      }
      await commitInChunks(last.map((m) => ({ type: 'delete', path: P.match(lid, m.id) })));
      base = { ...gp, byes: byesWith(gp, paired, null) };
      matches = matches.filter((m) => Number(m.round) !== paired);
      paired -= 1;
    } else {
      const total = league.settings.roundsPerGp;
      if (paired >= total) {
        throw apiError('failed-precondition', `Il GP ${number} ha già tutti i turni previsti (${total}).`);
      }
      const open = matches.filter((m) => !isSettled(m));
      if (open.length > 0) {
        const groups = {
          pending: open.filter((m) => m.status !== 'reported' && m.status !== 'disputed'),
          reported: open.filter((m) => m.status === 'reported'),
          disputed: open.filter((m) => m.status === 'disputed'),
        };
        const head = `Il turno ${paired + 1} del GP ${number} non si può ancora generare`;
        throw apiError('failed-precondition', unfinishedMessage(head, groups, namer(participants)), {
          unfinished: {
            pending: groups.pending.map((m) => m.id),
            reported: groups.reported.map((m) => m.id),
            disputed: groups.disputed.map((m) => m.id),
          },
        });
      }
    }
    const absent = new Set(Array.isArray(gp.absent) ? gp.absent : []);
    const present = (Array.isArray(gp.pilots) ? gp.pilots : []).filter((pid) => !absent.has(pid));
    if (present.length < 2) {
      throw apiError('failed-precondition', 'Servono almeno 2 piloti presenti per giocare un altro turno.');
    }
    const next = await writeRound(lid, league, base, matches, paired + 1);
    await db.updateDoc(P.gp(lid, number), { byes: byesWith(base, next.round, next.bye) });
    return next;
  }

  // ---------------------------------------------------------------------------------------------- results

  /** Reads a match and its GP inside a transaction; the GP must be racing. */
  async function racingMatch(tx, lid, matchId, closedMessage) {
    const match = await tx.get(P.match(lid, matchId));
    if (!match) throw apiError('not-found', 'Partita non trovata.');
    const gpNumber = Number(match.gp);
    const gp = Number.isInteger(gpNumber) && gpNumber >= 1 ? await tx.get(P.gp(lid, gpNumber)) : null;
    if (!gp || gp.status !== 'racing') throw apiError('failed-precondition', closedMessage);
    return match;
  }

  /** The result fields an organizer writes on a match (adminSetResult, setForfeit, markAbsent, clearResult). */
  function resultFields(next) {
    return {
      g1: next.g1,
      g2: next.g2,
      status: next.status,
      adminResult: next.adminResult,
      forfeit: next.forfeit,
      confirmedAt: next.confirmedAt,
      updatedAt: next.updatedAt,
      updatedBy: next.updatedBy,
    };
  }

  /**
   * A player reports the result of their match (g1/g2 = games won by p1/p2), or an organizer reports on behalf
   * of one of the two players (`asPid`). Both reports equal → confirmed; different → disputed. Refused on a
   * match decided by forfeit (only organizers change it). Transaction on the match and its GP (which must be
   * racing); only reports, g1, g2, status, confirmedAt, updatedAt and updatedBy change.
   * @param {string} lid
   * @param {string} matchId
   * @param {{ g1: number, g2: number }} score
   * @param {{ asPid?: string }} [options]
   * @returns {Promise<object>} the updated match
   */
  async function reportResult(lid, matchId, score, { asPid } = {}) {
    const user = requireUser();
    const league = await loadLeague(lid);
    checkId(matchId, 'Partita non valida.');
    const admin = isAdminOf(league, user.uid);
    const own = 'Puoi segnare solo i risultati delle tue partite.';
    const at = now();
    return db.transaction(async (tx) => {
      const match = await racingMatch(tx, lid, matchId, 'I risultati si segnano solo mentre il GP è in gara.');
      const plays = (pid) => pid === match.p1 || pid === match.p2;
      let pid = asPid;
      if (pid === undefined || pid === null) {
        if (plays(user.uid)) pid = user.uid;
        else if (admin) throw apiError('invalid-argument', 'Indica per quale pilota segni il risultato.');
        else throw apiError('permission-denied', own);
      }
      if (pid !== user.uid && !admin) throw apiError('permission-denied', own);
      if (!plays(pid)) {
        throw admin
          ? apiError('invalid-argument', 'Questo pilota non gioca questa partita.')
          : apiError('permission-denied', own);
      }
      if (forfeitOf(match).length > 0) throw apiError('failed-precondition', FORFEITED);
      let next;
      try {
        next = applyReport(match, pid, score, { now: at, by: user.uid });
      } catch (err) {
        throw apiError('invalid-argument', err.message);
      }
      tx.update(P.match(lid, matchId), {
        reports: next.reports,
        g1: next.g1,
        g2: next.g2,
        status: next.status,
        confirmedAt: next.confirmedAt,
        updatedAt: next.updatedAt,
        updatedBy: next.updatedBy,
      });
      return next;
    });
  }

  /**
   * The organizer sets (or overrides) the result of a match of a racing GP: status confirmed, `adminResult`
   * recorded, a forfeit removed, players' reports kept.
   * @param {string} lid
   * @param {string} matchId
   * @param {{ g1: number, g2: number }} score
   * @returns {Promise<object>} the updated match
   */
  async function adminSetResult(lid, matchId, score) {
    const { user } = await adminContext(lid);
    checkId(matchId, 'Partita non valida.');
    const at = now();
    return db.transaction(async (tx) => {
      const match = await racingMatch(
        tx,
        lid,
        matchId,
        'I risultati si correggono solo mentre il GP è in gara: riapri il GP per modificarli.'
      );
      let next;
      try {
        next = applyAdminResult(match, score, { now: at, by: user.uid });
      } catch (err) {
        throw apiError('invalid-argument', err.message);
      }
      tx.update(P.match(lid, matchId), resultFields(next));
      return next;
    });
  }

  /**
   * The organizer records a forfeit ("sconfitta a tavolino") on a match of a racing GP: `pids` = the absent
   * players (p1 and/or p2, as an array or a single pid). One absent: 0-2 for them, 2-0 for the opponent; both
   * absent: a 0-2 loss for both. Status confirmed, `forfeit` and `adminResult` recorded, players' reports kept.
   * @param {string} lid
   * @param {string} matchId
   * @param {string | string[]} pids
   * @returns {Promise<object>} the updated match
   */
  async function setForfeit(lid, matchId, pids) {
    const { user } = await adminContext(lid);
    checkId(matchId, 'Partita non valida.');
    const list = typeof pids === 'string' ? [pids] : pids;
    if (
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length > 2 ||
      list.some((pid) => typeof pid !== 'string' || !ID_PATTERN.test(pid))
    ) {
      throw apiError('invalid-argument', 'Indica quale pilota era assente (uno o entrambi i giocatori della partita).');
    }
    const at = now();
    return db.transaction(async (tx) => {
      const match = await racingMatch(
        tx,
        lid,
        matchId,
        'Le sconfitte a tavolino si segnano solo mentre il GP è in gara: riapri il GP per modificarle.'
      );
      let next;
      try {
        next = applyForfeit(match, list, { now: at, by: user.uid });
      } catch (err) {
        throw apiError('invalid-argument', err.message);
      }
      tx.update(P.match(lid, matchId), resultFields(next));
      return next;
    });
  }

  /**
   * Marks a pilot absent for the rest of the evening of racing GP n (organizers): every match of theirs in GP n
   * still to be played (pending: no result, no report) becomes a forfeit; a match already lost by forfeit by the
   * opponent becomes a double forfeit. Matches already played stay as they are (rulebook «Assenze»): confirmed
   * results, and reported or disputed ones, which the opponent confirms or the organizer settles. The pilot joins
   * `gp.absent`: the next rounds do not pair them (markPresent takes it back). Transaction on the GP and the pilot's
   * matches.
   * @param {string} lid
   * @param {number} n
   * @param {string} pid
   * @returns {Promise<object[]>} the updated matches ([] when nothing changed)
   */
  async function markAbsent(lid, n, pid) {
    const { user, league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    checkId(pid, 'Pilota non valido.');
    const ids = (await db.getCollection(P.matches(lid)))
      .filter((m) => Number(m.gp) === number && (m.p1 === pid || m.p2 === pid))
      .map((m) => m.id);
    const at = now();
    return db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      if (gp.status !== 'racing') {
        throw apiError(
          'failed-precondition',
          gp.status === 'completed'
            ? 'Il GP è concluso: riaprilo per segnare un’assenza.'
            : 'Le assenze si segnano quando la gara del GP è partita.'
        );
      }
      if (!Array.isArray(gp.pilots) || !gp.pilots.includes(pid)) {
        throw apiError('invalid-argument', 'Questo pilota non corre questo GP.');
      }
      const matches = [];
      for (const id of ids) {
        const match = await tx.get(P.match(lid, id));
        if (match) matches.push(match);
      }
      const updated = [];
      for (const match of matches) {
        const absent = forfeitOf(match);
        if (absent.includes(pid)) continue;
        let who = null;
        if (absent.length > 0) who = [...absent, pid];
        else if (match.status === 'pending') who = [pid];
        if (!who) continue;
        const next = applyForfeit(match, who, { now: at, by: user.uid });
        tx.update(P.match(lid, match.id), resultFields(next));
        updated.push(next);
      }
      const absent = Array.isArray(gp.absent) ? gp.absent : [];
      if (!absent.includes(pid)) tx.update(P.gp(lid, number), { absent: [...absent, pid] });
      return updated;
    });
  }

  /**
   * Takes back the absence of a pilot in racing GP n (organizers): the next rounds pair them again. The forfeits
   * already given stay (clearResult removes one).
   * @param {string} lid
   * @param {number} n
   * @param {string} pid
   * @returns {Promise<void>}
   */
  async function markPresent(lid, n, pid) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    checkId(pid, 'Pilota non valido.');
    await db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      if (gp.status !== 'racing') {
        throw apiError('failed-precondition', 'Le assenze si cambiano solo durante la gara del GP.');
      }
      const absent = Array.isArray(gp.absent) ? gp.absent : [];
      if (absent.includes(pid)) tx.update(P.gp(lid, number), { absent: absent.filter((id) => id !== pid) });
    });
  }

  /**
   * Clears the result of a match of a racing GP (organizers): back to pending, reports, organizer's result and
   * forfeit removed.
   * @param {string} lid
   * @param {string} matchId
   * @returns {Promise<object>} the updated match
   */
  async function clearResult(lid, matchId) {
    const { user } = await adminContext(lid);
    checkId(matchId, 'Partita non valida.');
    const at = now();
    return db.transaction(async (tx) => {
      const match = await racingMatch(
        tx,
        lid,
        matchId,
        'I risultati si correggono solo mentre il GP è in gara: riapri il GP per modificarli.'
      );
      const next = applyClearResult(match, { now: at, by: user.uid });
      tx.update(P.match(lid, matchId), { ...resultFields(next), reports: next.reports });
      return next;
    });
  }

  // ---------------------------------------------------------------------------------------------- penalties

  /**
   * Fair-play penalty (organizers): the participant gets 0 points in GP n in both championships. Allowed in
   * any phase, also after the GP is completed. One penalty per participant per GP.
   * @param {string} lid
   * @param {number} n
   * @param {{ pid: string, reason: string }} args
   * @returns {Promise<object[]>} the new penalties
   */
  async function addPenalty(lid, n, { pid, reason } = {}) {
    const { user, league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    checkId(pid, 'Partecipante non valido.');
    const text = cleanText(reason);
    if (!text) throw apiError('invalid-argument', 'Scrivi il motivo della penalità.');
    if (text.length > MAX_REASON) {
      throw apiError('invalid-argument', `Il motivo può avere al massimo ${MAX_REASON} caratteri.`);
    }
    const participant = await db.getDoc(P.participant(lid, pid));
    if (!participant) throw apiError('not-found', 'Partecipante non trovato.');
    const at = now();
    return db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      const penalties = Array.isArray(gp.penalties) ? gp.penalties.filter(Boolean) : [];
      if (penalties.some((p) => p.pid === pid)) {
        throw apiError('failed-precondition', 'Questo partecipante ha già una penalità in questo GP.');
      }
      penalties.push({ pid, reason: text, by: user.uid, at });
      tx.update(P.gp(lid, number), { penalties });
      return penalties;
    });
  }

  /**
   * Removes the penalty of a participant in GP n (organizers).
   * @param {string} lid
   * @param {number} n
   * @param {string} pid
   * @returns {Promise<object[]>} the remaining penalties
   */
  async function removePenalty(lid, n, pid) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    checkId(pid, 'Partecipante non valido.');
    return db.transaction(async (tx) => {
      const gp = await tx.get(P.gp(lid, number));
      if (!gp) throw apiError('not-found', `Il GP ${number} non è ancora stato aperto.`);
      const current = Array.isArray(gp.penalties) ? gp.penalties.filter(Boolean) : [];
      const penalties = current.filter((p) => p.pid !== pid);
      if (penalties.length === current.length) {
        throw apiError('not-found', 'Questo partecipante non ha penalità in questo GP.');
      }
      tx.update(P.gp(lid, number), { penalties });
      return penalties;
    });
  }

  // ---------------------------------------------------------------------------------------------- completion

  /**
   * Completes the current GP (organizers): every match of the GP must have its final result (confirmed, or a
   * forfeit), else failed-precondition listing the matches still without a result, to confirm or disputed
   * (`err.unfinished = { pending, reported, disputed }`: match ids). Freezes `final` = computeGpResults with
   * only confirmed results (pilots, decks and teams rows, winners, matchPoints), then opens the next GP (created
   * unless it exists) or finishes the season after the last.
   * @param {string} lid
   * @param {number} n
   * @returns {Promise<object>} the frozen final
   */
  async function completeGp(lid, n) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    const gp = await loadGp(lid, number);
    if (gp.status !== 'racing') {
      throw apiError(
        'failed-precondition',
        gp.status === 'completed' ? 'Questo GP è già concluso.' : 'La gara di questo GP non è ancora partita.'
      );
    }
    if (number !== league.currentGp) {
      throw apiError('failed-precondition', `Si può concludere solo il GP in corso (GP ${league.currentGp}).`);
    }
    const [allMatches, participants, decks] = await Promise.all([
      db.getCollection(P.matches(lid)),
      loadParticipants(lid),
      loadDecks(lid),
    ]);
    const listed = new Set(Array.isArray(gp.pilots) ? gp.pilots : []);
    const matches = allMatches
      .filter((m) => Number(m.gp) === number && listed.has(m.p1) && listed.has(m.p2))
      .sort(byRoundAndTable);
    if (matches.length === 0) {
      throw apiError('failed-precondition', `Il GP ${number} non ha partite: avvia di nuovo la gara.`);
    }
    const open = matches.filter((m) => !isSettled(m));
    if (open.length > 0) {
      const groups = {
        pending: open.filter((m) => m.status !== 'reported' && m.status !== 'disputed'),
        reported: open.filter((m) => m.status === 'reported'),
        disputed: open.filter((m) => m.status === 'disputed'),
      };
      const head = `Il GP ${number} non si può ancora concludere`;
      throw apiError('failed-precondition', unfinishedMessage(head, groups, namer(participants)), {
        unfinished: {
          pending: groups.pending.map((m) => m.id),
          reported: groups.reported.map((m) => m.id),
          disputed: groups.disputed.map((m) => m.id),
        },
      });
    }
    const results = computeGpResults({ gp, matches, settings: league.settings, onlyConfirmed: true, decks });
    const { complete, counted, total, ...final } = results;
    const ops = [{ type: 'update', path: P.gp(lid, number), data: { status: 'completed', final, completedAt: SERVER_TIME } }];
    if (number < league.settings.gpCount) {
      const next = await db.getDoc(P.gp(lid, number + 1));
      if (!next) ops.push({ type: 'set', path: P.gp(lid, number + 1), data: newGpDoc(number + 1) });
      ops.push({ type: 'update', path: P.league(lid), data: { currentGp: number + 1 } });
    } else {
      ops.push({ type: 'update', path: P.league(lid), data: { status: 'finished' } });
    }
    await db.batch(ops);
    return final;
  }

  /**
   * Reopens the last completed GP so results can be corrected (organizers): allowed while the next GP is still
   * in development, or for the last GP of a finished season. The GP goes back to racing and becomes current.
   * @param {string} lid
   * @param {number} n
   * @returns {Promise<void>}
   */
  async function reopenGp(lid, n) {
    const { league } = await adminContext(lid);
    const number = checkGpNumber(n, league.settings);
    const gp = await loadGp(lid, number);
    if (gp.status !== 'completed') throw apiError('failed-precondition', 'Si può riaprire solo un GP concluso.');
    const notLast =
      'Si può riaprire solo l’ultimo GP concluso, finché il GP successivo è ancora in fase di sviluppo.';
    if (number === league.settings.gpCount) {
      if (league.status !== 'finished' || league.currentGp !== number) throw apiError('failed-precondition', notLast);
    } else {
      const next = await db.getDoc(P.gp(lid, number + 1));
      if (league.currentGp !== number + 1 || (next && next.status !== 'development')) {
        throw apiError('failed-precondition', notLast);
      }
    }
    await db.batch([
      { type: 'update', path: P.gp(lid, number), data: { status: 'racing', final: null, completedAt: null } },
      { type: 'update', path: P.league(lid), data: { currentGp: number, status: 'active' } },
    ]);
  }

  /**
   * Deletes the league and everything in it (owner only): matches, decklists (ids from the decks'
   * submissions), GPs, decks, participants, join requests, the invite, then the league
   * itself; finally removes it from the owner's list of leagues.
   * @param {string} lid
   * @returns {Promise<void>}
   */
  async function deleteLeague(lid) {
    const user = requireUser();
    const league = await loadLeague(lid);
    requireOwner(league, user);
    const [matches, gps, decks, participants, joinRequests] = await Promise.all([
      db.getCollection(P.matches(lid)),
      db.getCollection(P.gps(lid)),
      loadDecks(lid),
      loadParticipants(lid),
      db.getCollection(P.joinRequests(lid)),
    ]);
    const ops = [];
    const del = (path) => ops.push({ type: 'delete', path });
    for (const m of matches) del(P.match(lid, m.id));
    // Every list version a deck can have: the ones of its receipts, plus one per GP of the season (a list written
    // without its receipt, outside the app, would otherwise survive the league). Deleting a missing one is a no-op.
    for (const d of decks) {
      const versions = new Set(d.submissions && typeof d.submissions === 'object' ? Object.keys(d.submissions) : []);
      for (let n = 1; n <= league.settings.gpCount; n += 1) versions.add(String(n));
      for (const version of versions) if (/^[1-9]\d*$/.test(version)) del(P.decklist(lid, d.id, version));
    }
    for (const g of gps) del(P.gp(lid, g.id));
    for (const d of decks) del(P.deck(lid, d.id));
    for (const p of participants) del(P.participant(lid, p.id));
    for (const r of joinRequests) del(P.joinRequest(lid, r.id));
    del(P.invite(lid));
    // The league goes last, on its own: the rules check the organizer through it for every other delete.
    await commitInChunks(ops);
    await db.deleteDoc(P.league(lid));
    const userDoc = await db.getDoc(P.user(user.uid));
    if (userDoc && Array.isArray(userDoc.leagues) && userDoc.leagues.includes(lid)) {
      await db.updateDoc(P.user(user.uid), { leagues: userDoc.leagues.filter((id) => id !== lid) });
    }
  }

  // ---------------------------------------------------------------------------------------------- live data

  /**
   * Watches a league: merges the listeners on the league document, participants, decks, GPs and matches into one
   * callback per microtask, `cb({ league, participants, decks, gps, matches })` (gps sorted by number, league
   * settings normalized), delivered only once all five have reported. A missing league gives `cb(null)`; the first
   * error stops every listener and gives
   * `cb(null, error)` once.
   * @param {string} lid
   * @param {(data: object | null, error?: Error) => void} cb
   * @returns {() => void} unsubscribe
   */
  function watchLeague(lid, cb) {
    if (typeof cb !== 'function') throw apiError('invalid-argument', 'watchLeague richiede una funzione.');
    checkId(lid, 'Campionato non valido.');
    const keys = ['league', 'participants', 'decks', 'gps', 'matches'];
    const state = {};
    const unsubscribers = [];
    let active = true;
    let scheduled = false;

    const stop = () => {
      active = false;
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch {
          // a listener that cannot be detached is already dead
        }
      }
    };
    const ready = () => keys.every((k) => state[k] !== undefined);
    const flush = () => {
      scheduled = false;
      if (!active || !ready()) return;
      if (state.league === null) {
        cb(null);
        return;
      }
      cb({
        league: { ...state.league, settings: normalizeSettings(state.league.settings) },
        participants: state.participants,
        decks: state.decks,
        gps: [...state.gps].sort((a, b) => a.number - b.number),
        matches: state.matches,
      });
    };
    const onNext = (key) => (value) => {
      if (!active) return;
      state[key] = value;
      if (!scheduled && ready()) {
        scheduled = true;
        queueMicrotask(flush);
      }
    };
    const onError = (err) => {
      if (!active) return;
      stop();
      cb(null, err);
    };
    try {
      unsubscribers.push(db.watchDoc(P.league(lid), onNext('league'), onError));
      unsubscribers.push(db.watchCollection(P.participants(lid), onNext('participants'), onError));
      unsubscribers.push(db.watchCollection(P.decks(lid), onNext('decks'), onError));
      unsubscribers.push(db.watchCollection(P.gps(lid), onNext('gps'), onError));
      unsubscribers.push(db.watchCollection(P.matches(lid), onNext('matches'), onError));
    } catch (err) {
      stop();
      throw err;
    }
    return stop;
  }

  return Object.freeze({
    mode,
    now: () => now(),
    listMyLeagues,
    createLeague,
    getLeague,
    getInviteCode,
    regenerateInviteCode,
    joinLeague,
    updateLeague,
    addManagedParticipant,
    updateParticipant,
    saveDeckMeta,
    setDeckActive,
    saveDecklist,
    getDecklist,
    getEffectiveDecklist,
    setGpSchedule,
    proposeDraftOrder,
    startDraft,
    makePick,
    undoLastPick,
    startRace,
    pairNextRound,
    reportResult,
    adminSetResult,
    setForfeit,
    markAbsent,
    markPresent,
    clearResult,
    addPenalty,
    removePenalty,
    completeGp,
    reopenGp,
    deleteLeague,
    watchLeague,
  });
}
