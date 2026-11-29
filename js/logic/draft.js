// Deck draft of a GP: pick order (dice or standings), eligible pilots and pick validation.
// Pure module: no DOM, no network, no clock; randomness only through the injectable `rng`
// (`defaultRng` is the crypto-backed default). Inputs are never mutated.
//
// Rules (REGOLAMENTO.md "Draft dei mazzi" + "Partecipanti aggiuntivi"):
// - GP 1: d20 per pilot, highest picks first, ties re-roll among the tied;
// - GP ≥ 2: fewest drivers' points picks first; tie → worse placement in the last completed GP first
//   (no placement = worst); still tied → dice;
// - a pilot cannot pick the deck they played in the immediately previous GP; picked decks leave the draft;
//   a deck needs a list for the GP and must not be withdrawn; own decks are allowed (also for pilot-only
//   participants, who may take any deck except their previous one).

const MAX_REROLLS = 50;

const REASON_PICKED = 'Questo mazzo è già stato scelto.';
const REASON_WITHDRAWN = 'Questo mazzo è stato ritirato.';
const REASON_NO_LIST = 'Questo mazzo non ha una lista per questo GP.';
const REASON_PREVIOUS = 'Hai giocato questo mazzo nel GP precedente.';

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
 * Unique non-empty string pids in their first-seen order.
 * @param {unknown} pids
 * @returns {string[]}
 */
function uniquePids(pids) {
  const out = [];
  for (const pid of Array.isArray(pids) ? pids : []) {
    if (typeof pid === 'string' && pid !== '' && !out.includes(pid)) out.push(pid);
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
  const list = uniquePids(pids);
  const dice = {};
  const order = list.length ? orderByDice(list, rng, dice) : [];
  return { order, dice };
}

/**
 * Pick order from the season standings (GP ≥ 2): fewest drivers' points first; equal points → worse
 * placement in the last completed GP first (no placement — new pilot, absent or penalized — counts as
 * worst); still equal → dice among the tied pilots only.
 * @param {{ pids: string[], season: Object | null, rng?: () => number }} args `season` from computeSeason
 * @returns {{ order: string[], dice: Object<string, number[]> | null }} `dice` is null when no roll was needed
 */
export function standingsDraftOrder({ pids, season, rng = defaultRng } = {}) {
  const list = uniquePids(pids);
  const rows = new Map(
    (season && Array.isArray(season.drivers) ? season.drivers : []).filter(Boolean).map((d) => [d.pid, d])
  );
  const keyOf = (pid) => {
    const row = rows.get(pid);
    const points = row ? Number(row.points) : 0;
    const last = row && Number.isInteger(row.lastGpPosition) ? row.lastGpPosition : null;
    return { points: Number.isFinite(points) ? points : 0, last };
  };
  const keys = new Map(list.map((pid) => [pid, keyOf(pid)]));
  // Worse (higher) placement first; no placement is the worst of all.
  const compareLast = (a, b) => {
    if (a === b) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    return b - a;
  };
  const compare = (x, y) =>
    keys.get(x).points - keys.get(y).points || compareLast(keys.get(x).last, keys.get(y).last);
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
 * The deck `pid` played in `prevGp` (its frozen `deckByPilot`, else its picks), or null.
 * @param {Object | null | undefined} prevGp the immediately previous GP
 * @param {string} pid
 * @returns {string | null}
 */
export function previousDeckOf(prevGp, pid) {
  if (!prevGp || pid == null) return null;
  const frozen = prevGp.deckByPilot && prevGp.deckByPilot[pid];
  if (typeof frozen === 'string' && frozen !== '') return frozen;
  const pick = (Array.isArray(prevGp.picks) ? prevGp.picks : []).find((p) => p && p.pid === pid);
  return pick && typeof pick.deckId === 'string' ? pick.deckId : null;
}

/**
 * Why `deck` cannot be picked (Italian), or null when it can.
 * @param {Object} deck
 * @param {Set<string>} picked
 * @param {string | null} previousDeckId
 * @param {((deckId: string) => boolean) | undefined} hasList
 * @returns {string | null}
 */
function unavailableReason(deck, picked, previousDeckId, hasList) {
  if (picked.has(deck.id)) return REASON_PICKED;
  if (deck.active === false) return REASON_WITHDRAWN;
  if (typeof hasList === 'function' && !hasList(deck.id)) return REASON_NO_LIST;
  if (previousDeckId !== null && deck.id === previousDeckId) return REASON_PREVIOUS;
  return null;
}

/**
 * Every deck with its availability for `pid` in the draft of `gp`. Reasons (Italian): already picked,
 * withdrawn, no list for this GP, played by `pid` in the previous GP. Without `pid` the previous-GP rule
 * is not applied; without `hasList` every deck is assumed to have a list.
 * @param {{ decks: Object[], gp: Object, prevGp?: Object | null, pid?: string,
 *   hasList?: (deckId: string) => boolean }} args
 * @returns {{ deck: Object, available: boolean, reason: string | null }[]} in `decks` order
 */
export function draftableDecks({ decks, gp, prevGp = null, pid = null, hasList } = {}) {
  const picked = new Set(gp && Array.isArray(gp.pickedDeckIds) ? gp.pickedDeckIds : []);
  const previousDeckId = pid == null ? null : previousDeckOf(prevGp, pid);
  return (Array.isArray(decks) ? decks : [])
    .filter((deck) => deck && typeof deck.id === 'string')
    .map((deck) => {
      const reason = unavailableReason(deck, picked, previousDeckId, hasList);
      return { deck, available: reason === null, reason };
    });
}

/**
 * Checks that `pid` may pick `deckId` now: draft running, `pid` on turn, the deck exists, is not picked,
 * not withdrawn, has a list for this GP and was not played by `pid` in the previous GP.
 * @param {{ gp: Object, prevGp?: Object | null, pid: string, deckId: string, decks: Object[],
 *   hasList?: (deckId: string) => boolean }} args
 * @returns {{ ok: boolean, reason: string | null }} `reason` is an Italian message when not ok
 */
export function validatePick({ gp, prevGp = null, pid, deckId, decks, hasList } = {}) {
  if (!gp || gp.status !== 'draft') return { ok: false, reason: 'Il draft non è in corso.' };
  if (isDraftComplete(gp)) return { ok: false, reason: 'Tutti i piloti hanno già scelto il mazzo.' };
  if (pid == null || currentPicker(gp) !== pid) return { ok: false, reason: 'Non è il tuo turno.' };
  const deck = (Array.isArray(decks) ? decks : []).find((d) => d && d.id === deckId);
  if (!deck) return { ok: false, reason: 'Mazzo non trovato.' };
  const picked = new Set(Array.isArray(gp.pickedDeckIds) ? gp.pickedDeckIds : []);
  const reason = unavailableReason(deck, picked, previousDeckOf(prevGp, pid), hasList);
  return reason ? { ok: false, reason } : { ok: true, reason: null };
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
