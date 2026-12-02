// Swiss pairings of the rounds of a GP.
// Pure module: no DOM, no network, no clock; randomness only through the injectable `rng` (float in [0, 1);
// draft.js `defaultRng` is the crypto-backed default). Inputs are never mutated.
//
// Rules (REGOLAMENTO.md "Gara", "Assenze" and "Interpretazioni adottate dall'app"):
// - round 1: random pairings;
// - later rounds: pilots ranked by points in the evening, then game difference in the evening (computeGpResults
//   with confirmed results and forfeits only; byes count as 2-0 wins), ties in random order; paired from the top,
//   each pilot with the best-ranked one they have not met in this GP, backtracking to avoid rematches; when that
//   is impossible, with as few rematches as possible;
// - odd number of pilots: the bye goes to the lowest-ranked pilot who has not rested in this GP yet (everybody
//   rested: the lowest-ranked of all); avoiding rematches comes first, so a pilot ranked a little higher may rest
//   instead;
// - the pilots of `gp.absent` (they left the evening) are not paired.

import { defaultRng } from './draft.js';
import { computeGpResults } from './scoring.js';

// Backtracking steps allowed for one search (a search over a few pilots needs far fewer); beyond it the search
// gives up and the caller allows one more rematch.
const MAX_STEPS = 200000;

/**
 * Table label for a 0-based index: A..Z, then AA, AB, ...
 * @param {number} index
 * @returns {string}
 */
export function tableLabel(index) {
  let n = Math.max(0, Math.floor(Number(index) || 0));
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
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
 * A shuffled copy (Fisher–Yates).
 * @template T
 * @param {T[]} list
 * @param {() => number} rng
 * @returns {T[]}
 */
function shuffle(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const r = Number(rng());
    const j = Math.min(i, Math.max(0, Math.floor((Number.isFinite(r) ? r : 0) * (i + 1))));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Pairs `list` (best-ranked first) from the top, each pilot with the best-ranked partner possible, with at most
 * `budget` rematches; null when impossible (or when the step counter runs out).
 * @param {string[]} list
 * @param {Set<string>} met pair keys of the matches already played in the GP
 * @param {number} budget
 * @param {{ steps: number }} counter
 * @returns {string[][] | null}
 */
function pairUp(list, met, budget, counter) {
  if (list.length === 0) return [];
  const [first, ...rest] = list;
  for (let i = 0; i < rest.length; i += 1) {
    counter.steps += 1;
    if (counter.steps > MAX_STEPS) return null;
    const rematch = met.has(pairKey(first, rest[i]));
    if (rematch && budget === 0) continue;
    const sub = pairUp([...rest.slice(0, i), ...rest.slice(i + 1)], met, budget - (rematch ? 1 : 0), counter);
    if (sub) return [[first, rest[i]], ...sub];
  }
  return null;
}

/**
 * How many rounds of the GP have been paired: the highest round among its matches and its byes (0 before the race).
 * @param {Object} gp the GP document (`number`, `byes`)
 * @param {Object[]} matches matches (those of other GPs are ignored)
 * @returns {number}
 */
export function roundsPaired(gp, matches) {
  const number = Number(gp && gp.number);
  let max = 0;
  for (const m of Array.isArray(matches) ? matches : []) {
    const r = Number(m && m.round);
    if (m && Number(m.gp) === number && Number.isInteger(r) && r > max) max = r;
  }
  for (const key of Object.keys(gp && gp.byes && typeof gp.byes === 'object' ? gp.byes : {})) {
    const r = Number(key);
    if (Number.isInteger(r) && r > max) max = r;
  }
  return max;
}

/**
 * The pairings of round `round` of a GP.
 *
 * @param {Object} args
 * @param {Object} args.gp the GP document: `number`, `pilots`, `deckByPilot`, `byes` (round → pilot), `absent`
 * @param {Object[]} args.matches matches (those of other GPs and of rounds ≥ `round` are ignored)
 * @param {Object} [args.settings] league settings (matchPoints, for the ranking)
 * @param {number} args.round the round to pair (1-based)
 * @param {() => number} [args.rng]
 * @returns {{ pairs: { table: string, p1: string, p2: string }[], bye: string | null, rematches: number,
 *   ranking: string[] }} `ranking` = the pilots paired, best first (round 1: the random order)
 */
export function pairRound({ gp, matches, settings, round, rng = defaultRng } = {}) {
  const number = Number(gp && gp.number);
  const r = Number(round);
  const absent = new Set(uniqueIds(gp && gp.absent));
  const pilots = uniqueIds(gp && gp.pilots).filter((pid) => !absent.has(pid));
  const earlier = (Array.isArray(matches) ? matches : []).filter(
    (m) => m && Number(m.gp) === number && Number(m.round) < r
  );
  const byes = gp && gp.byes && typeof gp.byes === 'object' ? gp.byes : {};
  const earlierByes = Object.fromEntries(Object.entries(byes).filter(([key]) => Number(key) < r));

  let ranking = shuffle(pilots, rng);
  if (r > 1) {
    const rows = computeGpResults({
      gp: { ...gp, byes: earlierByes },
      matches: earlier,
      settings,
      onlyConfirmed: true,
    }).pilots;
    const score = new Map(rows.map((row) => [row.pid, row]));
    const diff = (row) => (row ? row.gameWins - row.gameLosses : 0);
    const points = (row) => (row ? row.points : 0);
    ranking = ranking
      .map((pid, index) => ({ pid, index, row: score.get(pid) }))
      .sort((a, b) => points(b.row) - points(a.row) || diff(b.row) - diff(a.row) || a.index - b.index)
      .map((x) => x.pid);
  }

  const met = new Set(earlier.filter((m) => m.p1 !== m.p2).map((m) => pairKey(m.p1, m.p2)));
  const rested = new Set(Object.values(earlierByes));
  let candidates = [null];
  if (ranking.length % 2 === 1) {
    const lowestFirst = [...ranking].reverse();
    const fresh = lowestFirst.filter((pid) => !rested.has(pid));
    candidates = fresh.length ? fresh : lowestFirst;
  }

  for (let budget = 0; budget <= Math.floor(ranking.length / 2); budget += 1) {
    for (const bye of candidates) {
      const list = bye === null ? ranking : ranking.filter((pid) => pid !== bye);
      const pairs = pairUp(list, met, budget, { steps: 0 });
      if (pairs) {
        return {
          pairs: pairs.map(([p1, p2], i) => ({ table: tableLabel(i), p1, p2 })),
          bye,
          rematches: pairs.filter(([a, b]) => met.has(pairKey(a, b))).length,
          ranking,
        };
      }
    }
  }
  // Unreachable with a budget of every pair (any pairing fits it); kept as a plain top-down fallback.
  const bye = candidates[0];
  const list = bye === null ? ranking : ranking.filter((pid) => pid !== bye);
  const pairs = [];
  for (let i = 0; i + 1 < list.length; i += 2) pairs.push({ table: tableLabel(i / 2), p1: list[i], p2: list[i + 1] });
  return { pairs, bye, rematches: pairs.filter((p) => met.has(pairKey(p.p1, p.p2))).length, ranking };
}
