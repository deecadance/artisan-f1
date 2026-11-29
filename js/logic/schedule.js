// Round-robin pairings of a GP: the rulebook tables for 4 and 5 pilots, the circle method for any other size.
// Pilot numbers are 1-based positions in the draft order (pilot 1 picked first).
// Pure module: no DOM, no network, no clock, inputs are never mutated.

/**
 * @typedef {Object} Round
 * @property {number} round                 1-based round number
 * @property {{ table: string, a: number, b: number }[]} matches  tables 'A', 'B', ... with pilot numbers
 * @property {number | null} bye             pilot number resting this round (odd number of pilots), else null
 */

// Rulebook tables ("Svolgimento del Gran Premio" and "Partecipanti aggiuntivi"): matches in table order.
const RULEBOOK_ROUNDS = {
  4: [
    { matches: [[1, 4], [2, 3]], bye: null },
    { matches: [[1, 3], [2, 4]], bye: null },
    { matches: [[1, 2], [3, 4]], bye: null },
  ],
  5: [
    { matches: [[2, 5], [3, 4]], bye: 1 },
    { matches: [[1, 3], [4, 5]], bye: 2 },
    { matches: [[2, 4], [1, 5]], bye: 3 },
    { matches: [[3, 5], [1, 2]], bye: 4 },
    { matches: [[1, 4], [2, 3]], bye: 5 },
  ],
};

/**
 * Table label for a 0-based index: A..Z, then AA, AB, ...
 * @param {number} index
 * @returns {string}
 */
function tableLabel(index) {
  let label = '';
  let i = index;
  do {
    label = String.fromCharCode(65 + (i % 26)) + label;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return label;
}

/**
 * Circle method. Even n: slots 1..n, slot 0 fixed. Odd n: a resting slot is fixed at 0 and the pilots
 * are placed n..1, so pilot r rests in round r. Each round pairs slot i with slot (size-1-i); then the
 * last slot moves to position 1. (With these arrangements the method yields exactly the rulebook
 * tables for 4 and 5 pilots, which are nevertheless kept explicit above.)
 * @param {number} n
 * @returns {{ matches: number[][], bye: number | null }[]}
 */
function circleRounds(n) {
  let slots = [];
  if (n % 2 === 1) {
    slots.push(null);
    for (let p = n; p >= 1; p -= 1) slots.push(p);
  } else {
    for (let p = 1; p <= n; p += 1) slots.push(p);
  }
  const size = slots.length;
  const rounds = [];
  for (let r = 1; r < size; r += 1) {
    const matches = [];
    let bye = null;
    for (let i = 0; i < size / 2; i += 1) {
      const x = slots[i];
      const y = slots[size - 1 - i];
      if (x === null) bye = y;
      else if (y === null) bye = x;
      else matches.push([Math.min(x, y), Math.max(x, y)]);
    }
    rounds.push({ matches, bye });
    slots = [slots[0], slots[size - 1], ...slots.slice(1, size - 1)];
  }
  return rounds;
}

/**
 * Round-robin schedule for `n` pilots: everybody meets everybody once. For 4 and 5 pilots it is exactly
 * the rulebook table (rounds, tables A/B, byes); other sizes use the circle method (odd sizes rest one
 * pilot per round, each pilot exactly once). Fewer than 2 pilots → [].
 * @param {number} n number of pilots
 * @returns {Round[]}
 */
export function roundRobin(n) {
  const count = Number(n);
  if (!Number.isInteger(count) || count < 2) return [];
  const rounds = RULEBOOK_ROUNDS[count] || circleRounds(count);
  return rounds.map((r, i) => ({
    round: i + 1,
    matches: r.matches.map(([a, b], t) => ({ table: tableLabel(t), a, b })),
    bye: r.bye,
  }));
}

/**
 * Validates a pilot list (non-empty unique strings) and returns a copy.
 * @param {unknown} pilots
 * @returns {string[]}
 */
function checkPilots(pilots) {
  if (!Array.isArray(pilots) || pilots.some((p) => typeof p !== 'string' || p === '')) {
    throw new Error('Elenco dei piloti non valido.');
  }
  if (new Set(pilots).size !== pilots.length) {
    throw new Error("Un pilota compare più di una volta nell'elenco dei piloti.");
  }
  return [...pilots];
}

/**
 * Fresh, unplayed matches of a GP for the given pilots (draft order: `pilots[0]` is pilot 1).
 * Match ids are `g<gp>-r<round>-<table>` (e.g. 'g1-r1-A'); `p1 = pilots[a-1]`, `p2 = pilots[b-1]`.
 * @param {number} gpNumber
 * @param {string[]} pilots pids in draft order
 * @returns {Object[]} Match[] with status 'pending'
 * @throws {Error} (Italian) on an invalid GP number or pilot list
 */
export function buildMatches(gpNumber, pilots) {
  const gp = Number(gpNumber);
  if (!Number.isInteger(gp) || gp < 1) throw new Error('Numero del GP non valido.');
  const list = checkPilots(pilots);
  const matches = [];
  for (const { round, matches: pairs } of roundRobin(list.length)) {
    for (const { table, a, b } of pairs) {
      matches.push({
        id: `g${gp}-r${round}-${table}`,
        gp,
        round,
        table,
        p1: list[a - 1],
        p2: list[b - 1],
        g1: null,
        g2: null,
        status: 'pending',
        reports: {},
        adminResult: null,
        confirmedAt: null,
        updatedAt: null,
        updatedBy: null,
      });
    }
  }
  return matches;
}

/**
 * Who rests in each round: `{ [round]: pid | null }` (null in every round with an even number of pilots).
 * @param {string[]} pilots pids in draft order
 * @returns {Object<number, string | null>}
 */
export function byesByRound(pilots) {
  const list = Array.isArray(pilots) ? pilots : [];
  const out = {};
  for (const { round, bye } of roundRobin(list.length)) {
    out[round] = bye === null ? null : list[bye - 1] ?? null;
  }
  return out;
}
