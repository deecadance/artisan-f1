// Match results: score validation and the report / confirm / dispute state machine.
// Pure module: no DOM, no network, no clock (`now` is a parameter), inputs are never mutated.
//
// States: 'pending' (no result) → 'reported' (one player reported) → 'confirmed' (both reports agree, or the
// organizer set the result) | 'disputed' (the two reports differ; g1/g2 hold the latest one).
// g1/g2 are always games won by p1 / p2, whoever reports.

/** Valid best-of-three scores as [g1, g2] (no draws). */
export const SCORE_OPTIONS = Object.freeze([
  Object.freeze([2, 0]),
  Object.freeze([2, 1]),
  Object.freeze([1, 2]),
  Object.freeze([0, 2]),
]);

/** Italian labels of the match statuses. */
export const STATUS_LABELS = Object.freeze({
  pending: 'Da giocare',
  reported: 'Da confermare',
  confirmed: 'Confermato',
  disputed: 'Contestato',
});

const INVALID_SCORE =
  'Risultato non valido: i match sono al meglio di tre game, quindi i risultati possibili sono 2-0, 2-1, 1-2 e 0-2.';

/**
 * True for a best-of-three score without draws: 2-0, 2-1, 1-2, 0-2 (numbers only).
 * @param {unknown} g1 games won by p1
 * @param {unknown} g2 games won by p2
 * @returns {boolean}
 */
export function isValidScore(g1, g2) {
  return (
    Number.isInteger(g1) && Number.isInteger(g2) && SCORE_OPTIONS.some(([a, b]) => a === g1 && b === g2)
  );
}

/**
 * True when the match carries a usable result (not pending and a valid g1/g2).
 * @param {Object | null | undefined} match
 * @returns {boolean}
 */
export function hasResult(match) {
  return !!match && match.status !== 'pending' && isValidScore(match.g1, match.g2);
}

/**
 * The pid of the winner according to the current result, or null without a result.
 * @param {Object | null | undefined} match
 * @returns {string | null}
 */
export function matchWinner(match) {
  if (!hasResult(match)) return null;
  return match.g1 > match.g2 ? match.p1 : match.p2;
}

/**
 * Accepts numbers and digit strings ("2"); anything else becomes NaN.
 * @param {unknown} value
 * @returns {number}
 */
function toGames(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value);
  return NaN;
}

/**
 * @param {unknown} score
 * @returns {{ g1: number, g2: number }}
 */
function parseScore(score) {
  const g1 = toGames(score && score.g1);
  const g2 = toGames(score && score.g2);
  if (!isValidScore(g1, g2)) throw new Error(INVALID_SCORE);
  return { g1, g2 };
}

/**
 * @param {unknown} match
 */
function assertMatch(match) {
  if (!match || typeof match !== 'object' || !match.p1 || !match.p2) throw new Error('Partita non valida.');
}

/**
 * @param {unknown} now
 * @returns {number | null}
 */
function toTime(now) {
  return typeof now === 'number' && Number.isFinite(now) ? now : null;
}

/**
 * Copies the reports map (and each report) so the result shares nothing mutable with the input.
 * @param {Object | null | undefined} reports
 * @returns {Object}
 */
function copyReports(reports) {
  const out = {};
  if (reports && typeof reports === 'object') {
    for (const [pid, report] of Object.entries(reports)) out[pid] = report ? { ...report } : report;
  }
  return out;
}

/**
 * A player's report of the match result (`g1`/`g2` as games won by p1/p2). Stores `reports[pid]` and
 * updates the result: 'reported' while the opponent has not reported, 'confirmed' (with `confirmedAt`) when
 * both reports agree, 'disputed' when they differ; g1/g2 take the latest report. When the organizer already
 * set the result (`adminResult`), the report is recorded but the result and the 'confirmed' status stay.
 * @param {Object} match
 * @param {string} pid reporting player (p1 or p2; an organizer may report on a player's behalf)
 * @param {{ g1: number, g2: number }} score
 * @param {{ now?: number, by?: string }} [meta] `by` = uid who clicked (defaults to `pid`)
 * @returns {Object} the updated match (new object)
 * @throws {Error} (Italian) when `pid` does not play the match or the score is invalid
 */
export function applyReport(match, pid, score, { now, by } = {}) {
  assertMatch(match);
  if (pid == null || (pid !== match.p1 && pid !== match.p2)) {
    throw new Error('Questo pilota non gioca questa partita.');
  }
  const { g1, g2 } = parseScore(score);
  const at = toTime(now);
  const who = by ?? pid;
  const reports = copyReports(match.reports);
  reports[pid] = { g1, g2, at, by: who };
  const base = { ...match, reports, updatedAt: at, updatedBy: who };

  if (match.adminResult) {
    return {
      ...base,
      adminResult: { ...match.adminResult },
      g1: match.adminResult.g1,
      g2: match.adminResult.g2,
      status: 'confirmed',
      confirmedAt: match.confirmedAt ?? at,
    };
  }

  const opponent = pid === match.p1 ? match.p2 : match.p1;
  const other = reports[opponent];
  if (!other || !isValidScore(other.g1, other.g2)) {
    return { ...base, g1, g2, status: 'reported', confirmedAt: null };
  }
  if (other.g1 === g1 && other.g2 === g2) {
    const unchanged =
      match.status === 'confirmed' && match.g1 === g1 && match.g2 === g2 && match.confirmedAt != null;
    return { ...base, g1, g2, status: 'confirmed', confirmedAt: unchanged ? match.confirmedAt : at };
  }
  return { ...base, g1, g2, status: 'disputed', confirmedAt: null };
}

/**
 * The organizer sets the result: status 'confirmed', `adminResult` recorded; players' reports are kept.
 * @param {Object} match
 * @param {{ g1: number, g2: number }} score
 * @param {{ now?: number, by?: string }} [meta] `by` = organizer uid
 * @returns {Object} the updated match (new object)
 * @throws {Error} (Italian) when the score is invalid
 */
export function adminSetResult(match, score, { now, by } = {}) {
  assertMatch(match);
  const { g1, g2 } = parseScore(score);
  const at = toTime(now);
  const who = by ?? null;
  return {
    ...match,
    reports: copyReports(match.reports),
    g1,
    g2,
    status: 'confirmed',
    adminResult: { g1, g2, at, by: who },
    confirmedAt: at,
    updatedAt: at,
    updatedBy: who,
  };
}

/**
 * Clears the result: back to 'pending', players' reports and the organizer's result removed.
 * @param {Object} match
 * @param {{ now?: number, by?: string }} [meta]
 * @returns {Object} the updated match (new object)
 */
export function clearResult(match, { now, by } = {}) {
  assertMatch(match);
  const at = toTime(now);
  return {
    ...match,
    g1: null,
    g2: null,
    status: 'pending',
    reports: {},
    adminResult: null,
    confirmedAt: null,
    updatedAt: at,
    updatedBy: by ?? null,
  };
}
