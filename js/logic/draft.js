// Deck draft of a GP: pick order (dice or standings), eligible pilots, the decks each pilot may pick and pick
// validation.
// Pure module: no DOM, no network, no clock; randomness only through the injectable `rng`
// (`defaultRng` is the crypto-backed default). Inputs are never mutated.
//
// Rules (REGOLAMENTO.md "Draft dei mazzi", "Partecipanti" and "Interpretazioni adottate dall'app"):
// - GP 1: d20 per pilot, highest picks first, ties re-roll among the tied;
// - GP ≥ 2: reverse drivers' standings, the last picks first; pilots sharing a position roll the dice;
// - one pilot per deck in a GP: a picked deck leaves the draft. Only the decks of `gp.draftDecks` (not withdrawn,
//   with a list for the GP when the draft started) can be picked;
// - a pilot cannot pick a deck they drove in an earlier GP (`gp.driven[pid]`, fixed when the draft starts), unless
//   every deck still free is one of those: then they pick among the free decks. Own decks are allowed.

const MAX_REROLLS = 50;

const REASON_PICKED = 'Questo mazzo è già stato scelto.';
const REASON_WITHDRAWN = 'Questo mazzo è stato ritirato.';
const REASON_NO_LIST = 'Questo mazzo non ha una lista per questo GP.';
const REASON_DRIVEN = 'Hai già guidato questo mazzo in un GP precedente.';

/**
 * Uniform float in [0, 1) from `crypto.getRandomValues`.
 * @returns {number}
 */
export function defaultRng() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 4294967296;
}

/**
 * A d20 roll (1..20) from an rng returning floats in [0, 1); out-of-range values are clamped.
 * @param {() => number} rng
 * @returns {number}
 */
function rollD20(rng) {
  const r = Number(rng());
  const value = Number.isFinite(r) ? Math.floor(r * 20) + 1 : 1;
  return Math.min(20, Math.max(1, value));
}

/**
 * Unique non-empty strings in their first-seen order.
 * @param {unknown} list
 * @returns {string[]}
 */
function uniqueIds(list) {
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    if (typeof id === 'string' && id !== '' && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Orders `pids` by d20 (highest first); tied pilots re-roll among themselves (recursively, higher groups
 * first, pilots in input order). Every roll is appended to `dice[pid]`. After MAX_REROLLS tied rounds a
 * group keeps its input order (only reachable with a degenerate rng).
 * @param {string[]} pids
 * @param {() => number} rng
 * @param {Object<string, number[]>} dice accumulator (owned by the caller)
 * @param {number} depth
 * @returns {string[]}
 */
function orderByDice(pids, rng, dice, depth = 0) {
  const rolls = new Map();
  for (const pid of pids) {
    const value = rollD20(rng);
    rolls.set(pid, value);
    if (!dice[pid]) dice[pid] = [];
    dice[pid].push(value);
  }
  const values = [...new Set(rolls.values())].sort((a, b) => b - a);
  const order = [];
  for (const value of values) {
    const group = pids.filter((pid) => rolls.get(pid) === value);
    if (group.length === 1) order.push(group[0]);
    else if (depth + 1 >= MAX_REROLLS) order.push(...group);
    else order.push(...orderByDice(group, rng, dice, depth + 1));
  }
  return order;
}

/**
 * Pick order by dice (GP 1): one d20 per pilot, highest picks first, ties re-roll among the tied.
 * @param {string[]} pids
 * @param {() => number} [rng] float in [0, 1)
 * @returns {{ order: string[], dice: Object<string, number[]> }} `dice[pid]` = every roll of that pilot
 */
export function rollDiceOrder(pids, rng = defaultRng) {
  const list = uniqueIds(pids);
  const dice = {};
  const order = list.length ? orderByDice(list, rng, dice) : [];
  return { order, dice };
}

/**
 * Pick order from the season standings (GP ≥ 2): the worst position picks first (a pilot without a position, who
 * never raced, counts as the last of all); pilots sharing a position roll the dice among themselves only.
 * @param {{ pids: string[], season: Object | null, rng?: () => number }} args `season` from computeSeasonStandings
 *   (scoring.js): its `drivers` rows `{ pid, position }`
 * @returns {{ order: string[], dice: Object<string, number[]> | null }} `dice` is null when no roll was needed
 */
export function standingsDraftOrder({ pids, season, rng = defaultRng } = {}) {
  const list = uniqueIds(pids);
  const positions = new Map();
  for (const row of season && Array.isArray(season.drivers) ? season.drivers : []) {
    if (row && typeof row.pid === 'string' && Number.isInteger(row.position) && row.position >= 1) {
      positions.set(row.pid, row.position);
    }
  }
  const keyOf = (pid) => (positions.has(pid) ? positions.get(pid) : Infinity);
  const compare = (x, y) => (keyOf(x) === keyOf(y) ? 0 : keyOf(x) > keyOf(y) ? -1 : 1);
  const sorted = list
    .map((pid, index) => ({ pid, index }))
    .sort((x, y) => compare(x.pid, y.pid) || x.index - y.index)
    .map((x) => x.pid);

  const dice = {};
  let rolled = false;
  const order = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && compare(sorted[i], sorted[j]) === 0) j += 1;
    const group = sorted.slice(i, j);
    if (group.length === 1) {
      order.push(group[0]);
    } else {
      rolled = true;
      order.push(...orderByDice(group, rng, dice));
    }
    i = j;
  }
  return { order, dice: rolled ? dice : null };
}

/**
 * Participants who can race GP `gpNumber`: active and `joinedGp <= gpNumber` (missing joinedGp = 1).
 * @param {{ participants: Object[], gpNumber: number }} args
 * @returns {string[]} pids in participants order
 */
export function eligiblePilots({ participants, gpNumber } = {}) {
  const n = Number(gpNumber);
  if (!Number.isFinite(n)) return [];
  return (Array.isArray(participants) ? participants : [])
    .filter((p) => p && typeof p.id === 'string' && p.id !== '' && p.active !== false)
    .filter((p) => {
      const joined = p.joinedGp == null ? 1 : Number(p.joinedGp);
      return Number.isFinite(joined) && joined <= n;
    })
    .map((p) => p.id);
}

/**
 * The decks each pilot drove in the GPs before `gpNumber` that raced (racing or completed: their `deckByPilot`),
 * sorted: `{ [pid]: deckId[] }` with an entry (maybe empty) for every pid. Stored as `gp.driven` when the draft
 * starts.
 * @param {{ gps: Object[], pids: string[], gpNumber: number }} args
 * @returns {Object<string, string[]>}
 */
export function drivenByPilot({ gps, pids, gpNumber } = {}) {
  const n = Number(gpNumber);
  const out = {};
  for (const pid of uniqueIds(pids)) out[pid] = [];
  for (const gp of Array.isArray(gps) ? gps : []) {
    if (!gp || !(Number(gp.number) < n) || (gp.status !== 'racing' && gp.status !== 'completed')) continue;
    const byPilot = gp.deckByPilot && typeof gp.deckByPilot === 'object' ? gp.deckByPilot : {};
    for (const pid of Object.keys(out)) {
      const deckId = byPilot[pid];
      if (typeof deckId === 'string' && deckId !== '' && !out[pid].includes(deckId)) out[pid].push(deckId);
    }
  }
  for (const pid of Object.keys(out)) out[pid].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * The pilot whose turn it is to pick, or null when the draft is not running or everybody has picked.
 * @param {Object | null | undefined} gp
 * @returns {string | null}
 */
export function currentPicker(gp) {
  if (!gp || gp.status !== 'draft') return null;
  const order = Array.isArray(gp.draftOrder) ? gp.draftOrder : [];
  const picks = Array.isArray(gp.picks) ? gp.picks : [];
  return picks.length < order.length ? order[picks.length] : null;
}

/**
 * True when there is a draft order and every pilot in it has picked.
 * @param {Object | null | undefined} gp
 * @returns {boolean}
 */
export function isDraftComplete(gp) {
  const order = gp && Array.isArray(gp.draftOrder) ? gp.draftOrder : [];
  const picks = gp && Array.isArray(gp.picks) ? gp.picks : [];
  return order.length > 0 && picks.length >= order.length;
}

/**
 * The decks `pid` may pick now in the draft of `gp` (the same check as the security rules): the decks of
 * `gp.draftDecks` not picked yet, without those `pid` drove in earlier GPs (`gp.driven[pid]`); when every free deck
 * is one of those, all the free decks.
 * @param {Object | null | undefined} gp
 * @param {string | null} pid
 * @returns {{ decks: string[], repeat: boolean }} `repeat`: every free deck was already driven by `pid`
 */
export function allowedDecks(gp, pid) {
  const picked = new Set(uniqueIds(gp && gp.pickedDeckIds));
  const free = uniqueIds(gp && gp.draftDecks).filter((id) => !picked.has(id));
  const drivenMap = gp && gp.driven && typeof gp.driven === 'object' ? gp.driven : {};
  const driven = new Set(pid == null ? [] : uniqueIds(drivenMap[pid]));
  const fresh = free.filter((id) => !driven.has(id));
  return fresh.length || free.length === 0 ? { decks: fresh, repeat: false } : { decks: free, repeat: true };
}

/**
 * Every deck with its availability for `pid` in the draft of `gp`. Reasons (Italian): already picked, withdrawn
 * or without a list when the draft started (not in `gp.draftDecks`), driven by `pid` in an earlier GP (only while
 * `pid` has decks they never drove). Without `pid` the earlier-GP rule is not applied.
 * @param {{ decks: Object[], gp: Object, pid?: string | null }} args
 * @returns {{ deck: Object, available: boolean, reason: string | null }[]} in `decks` order
 */
export function draftableDecks({ decks, gp, pid = null } = {}) {
  const picked = new Set(uniqueIds(gp && gp.pickedDeckIds));
  const pool = new Set(uniqueIds(gp && gp.draftDecks));
  const allowed = new Set(allowedDecks(gp, pid).decks);
  return (Array.isArray(decks) ? decks : [])
    .filter((deck) => deck && typeof deck.id === 'string')
    .map((deck) => {
      let reason = null;
      if (picked.has(deck.id)) reason = REASON_PICKED;
      else if (!pool.has(deck.id)) reason = deck.active === false ? REASON_WITHDRAWN : REASON_NO_LIST;
      else if (!allowed.has(deck.id)) reason = REASON_DRIVEN;
      return { deck, available: reason === null, reason };
    });
}

/**
 * Checks that `pid` may pick `deckId` now: draft running, `pid` on turn, the deck in the draft, not picked yet and
 * allowed by the earlier-GP rule (allowedDecks). `deck` (the deck document, optional) tells a withdrawn deck from one
 * without a list.
 * @param {{ gp: Object, pid: string, deckId: string, deck?: Object | null }} args
 * @returns {{ ok: boolean, reason: string | null }} `reason` is an Italian message when not ok
 */
export function validatePick({ gp, pid, deckId, deck = null } = {}) {
  if (!gp || gp.status !== 'draft') return { ok: false, reason: 'Il draft non è in corso.' };
  if (isDraftComplete(gp)) return { ok: false, reason: 'Tutti i piloti hanno già scelto il mazzo.' };
  if (pid == null || currentPicker(gp) !== pid) return { ok: false, reason: 'Non è il tuo turno.' };
  const doc = deck && deck.id === deckId ? deck : { id: deckId };
  const [check] = draftableDecks({ decks: [doc], gp, pid });
  if (!check || typeof deckId !== 'string' || deckId === '') return { ok: false, reason: 'Mazzo non trovato.' };
  return check.available ? { ok: true, reason: null } : { ok: false, reason: check.reason };
}

/**
 * Appends a pick (validate it first with validatePick). Returns new `picks` and the parallel
 * `pickedDeckIds` (rebuilt from the picks).
 * @param {Object} gp
 * @param {{ pid: string, deckId: string, at?: number, by?: string }} pick `by` defaults to `pid`
 * @returns {{ picks: Object[], pickedDeckIds: string[] }}
 * @throws {Error} (Italian) when pid or deckId is missing
 */
export function applyPick(gp, { pid, deckId, at, by } = {}) {
  if (typeof pid !== 'string' || pid === '' || typeof deckId !== 'string' || deckId === '') {
    throw new Error('Scelta non valida.');
  }
  const picks = (gp && Array.isArray(gp.picks) ? gp.picks : []).map((p) => ({ ...p }));
  picks.push({ pid, deckId, at: typeof at === 'number' && Number.isFinite(at) ? at : null, by: by ?? pid });
  return { picks, pickedDeckIds: picks.map((p) => p.deckId) };
}

/**
 * Removes the last pick. Returns new `picks` and the parallel `pickedDeckIds`.
 * @param {Object} gp
 * @returns {{ picks: Object[], pickedDeckIds: string[] }}
 * @throws {Error} (Italian) when there is no pick to undo
 */
export function undoLastPick(gp) {
  const current = gp && Array.isArray(gp.picks) ? gp.picks : [];
  if (current.length === 0) throw new Error('Non ci sono scelte da annullare.');
  const picks = current.slice(0, -1).map((p) => ({ ...p }));
  return { picks, pickedDeckIds: picks.map((p) => p.deckId) };
}

/**
 * Map pilot → deck from the picks (frozen into `gp.deckByPilot` when the race starts).
 * @param {Object[]} picks
 * @returns {Object<string, string>}
 */
export function deckByPilotFromPicks(picks) {
  const out = {};
  for (const p of Array.isArray(picks) ? picks : []) {
    if (p && typeof p.pid === 'string' && typeof p.deckId === 'string') out[p.pid] = p.deckId;
  }
  return out;
}
