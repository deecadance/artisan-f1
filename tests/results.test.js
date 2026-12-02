// Tests for js/logic/results.js.
import { test, assert } from './harness.js';
import {
  SCORE_OPTIONS,
  STATUS_LABELS,
  isValidScore,
  hasResult,
  matchWinner,
  forfeitOf,
  applyReport,
  adminSetResult,
  applyForfeit,
  clearResult,
} from '../js/logic/results.js';

const T1 = 1767000000000;
const T2 = T1 + 60000;
const T3 = T2 + 60000;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** GP 1, round 1, table A as created at the start of the race: anna (p1) vs dario (p2). */
function freshMatch() {
  return deepFreeze({
    id: 'g1-r1-A',
    gp: 1,
    round: 1,
    table: 'A',
    p1: 'anna',
    p2: 'dario',
    d1: 'bruno_1',
    d2: 'carla_2',
    g1: null,
    g2: null,
    status: 'pending',
    reports: {},
    adminResult: null,
    forfeit: null,
    confirmedAt: null,
    updatedAt: null,
    updatedBy: null,
  });
}

test('SCORE_OPTIONS and STATUS_LABELS', () => {
  assert.deepEqual(SCORE_OPTIONS, [[2, 0], [2, 1], [1, 2], [0, 2]]);
  assert.ok(Object.isFrozen(SCORE_OPTIONS) && SCORE_OPTIONS.every((s) => Object.isFrozen(s)));
  assert.deepEqual(STATUS_LABELS, {
    pending: 'Da giocare',
    reported: 'Da confermare',
    confirmed: 'Confermato',
    disputed: 'Contestato',
  });
});

test('isValidScore: best of three, no draws', () => {
  for (const [g1, g2] of [[2, 0], [2, 1], [1, 2], [0, 2]]) assert.equal(isValidScore(g1, g2), true, `${g1}-${g2}`);
  const invalid = [[2, 2], [1, 1], [0, 0], [3, 0], [2, 3], [1, 0], [0, 1], [-1, 2], [2, -1], [2.0001, 0]];
  for (const [g1, g2] of invalid) assert.equal(isValidScore(g1, g2), false, `${g1}-${g2}`);
  assert.equal(isValidScore('2', '0'), false);
  assert.equal(isValidScore(null, null), false);
  assert.equal(isValidScore(undefined, 2), false);
  assert.equal(isValidScore(NaN, 2), false);
});

test('hasResult and matchWinner', () => {
  const m = freshMatch();
  assert.equal(hasResult(m), false);
  assert.equal(matchWinner(m), null);
  assert.equal(hasResult({ ...m, status: 'reported', g1: 2, g2: 1 }), true);
  assert.equal(matchWinner({ ...m, status: 'reported', g1: 2, g2: 1 }), 'anna');
  assert.equal(matchWinner({ ...m, status: 'confirmed', g1: 0, g2: 2 }), 'dario');
  assert.equal(matchWinner({ ...m, status: 'disputed', g1: 1, g2: 2 }), 'dario');
  // A pending match never has a result, even with stale numbers.
  assert.equal(hasResult({ ...m, status: 'pending', g1: 2, g2: 0 }), false);
  assert.equal(hasResult({ ...m, status: 'confirmed', g1: 2, g2: 2 }), false);
  assert.equal(hasResult(null), false);
  assert.equal(matchWinner(undefined), null);
});

test('applyReport: first report → reported, stored under the reporter', () => {
  const m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 1 }, { now: T1, by: 'anna' });
  assert.equal(m.status, 'reported');
  assert.equal(m.g1, 2);
  assert.equal(m.g2, 1);
  assert.deepEqual(m.reports, { anna: { g1: 2, g2: 1, at: T1, by: 'anna' } });
  assert.equal(m.confirmedAt, null);
  assert.equal(m.updatedAt, T1);
  assert.equal(m.updatedBy, 'anna');
  assert.equal(m.adminResult, null);
  assert.equal(m.id, 'g1-r1-A');
  assert.equal(m.p1, 'anna');
  assert.equal(m.p2, 'dario');
});

test('applyReport: both reports agree → confirmed with confirmedAt', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 1 }, { now: T1, by: 'anna' });
  m = applyReport(m, 'dario', { g1: 2, g2: 1 }, { now: T2, by: 'dario' });
  assert.equal(m.status, 'confirmed');
  assert.equal(m.confirmedAt, T2);
  assert.equal(m.g1, 2);
  assert.equal(m.g2, 1);
  assert.deepEqual(Object.keys(m.reports).sort(), ['anna', 'dario']);
  assert.equal(m.updatedBy, 'dario');
  // The opponent reports first: same outcome.
  let n = applyReport(freshMatch(), 'dario', { g1: 0, g2: 2 }, { now: T1, by: 'dario' });
  assert.equal(n.status, 'reported');
  n = applyReport(n, 'anna', { g1: 0, g2: 2 }, { now: T2, by: 'anna' });
  assert.equal(n.status, 'confirmed');
  assert.equal(matchWinner(n), 'dario');
});

test('applyReport: different reports → disputed, g1/g2 hold the latest report', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 1 }, { now: T1, by: 'anna' });
  m = applyReport(m, 'dario', { g1: 1, g2: 2 }, { now: T2, by: 'dario' });
  assert.equal(m.status, 'disputed');
  assert.equal(m.g1, 1);
  assert.equal(m.g2, 2);
  assert.equal(m.confirmedAt, null);
  assert.deepEqual(m.reports.anna, { g1: 2, g2: 1, at: T1, by: 'anna' });
  assert.deepEqual(m.reports.dario, { g1: 1, g2: 2, at: T2, by: 'dario' });
  // Anna corrects her report to match Dario's: confirmed.
  m = applyReport(m, 'anna', { g1: 1, g2: 2 }, { now: T3, by: 'anna' });
  assert.equal(m.status, 'confirmed');
  assert.equal(m.confirmedAt, T3);
  assert.equal(matchWinner(m), 'dario');
});

test('applyReport: a confirmed result reported again with another score becomes disputed', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 0 }, { now: T1 });
  m = applyReport(m, 'dario', { g1: 2, g2: 0 }, { now: T2 });
  assert.equal(m.status, 'confirmed');
  const again = applyReport(m, 'dario', { g1: 2, g2: 0 }, { now: T3 });
  assert.equal(again.status, 'confirmed');
  assert.equal(again.confirmedAt, T2, 'confirmation time kept when nothing changed');
  const changed = applyReport(m, 'dario', { g1: 2, g2: 1 }, { now: T3 });
  assert.equal(changed.status, 'disputed');
  assert.equal(changed.confirmedAt, null);
  assert.equal(changed.g2, 1);
});

test('applyReport: a player updating an unconfirmed report stays reported', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 0 }, { now: T1 });
  m = applyReport(m, 'anna', { g1: 2, g2: 1 }, { now: T2 });
  assert.equal(m.status, 'reported');
  assert.equal(m.g2, 1);
  assert.deepEqual(m.reports, { anna: { g1: 2, g2: 1, at: T2, by: 'anna' } });
});

test('applyReport: `by` defaults to the reporter; organizer may report on behalf of a player', () => {
  const own = applyReport(freshMatch(), 'dario', { g1: 0, g2: 2 }, { now: T1 });
  assert.equal(own.reports.dario.by, 'dario');
  assert.equal(own.updatedBy, 'dario');
  const onBehalf = applyReport(freshMatch(), 'dario', { g1: 0, g2: 2 }, { now: T1, by: 'org-uid' });
  assert.equal(onBehalf.reports.dario.by, 'org-uid');
  assert.equal(onBehalf.updatedBy, 'org-uid');
});

test('applyReport: numeric strings are accepted and stored as numbers; missing now → null', () => {
  const m = applyReport(freshMatch(), 'anna', { g1: '2', g2: '1' });
  assert.equal(m.g1, 2);
  assert.equal(m.g2, 1);
  assert.equal(m.reports.anna.at, null);
  assert.equal(m.updatedAt, null);
});

test('applyReport: reporter not in the match → Italian error', () => {
  assert.throws(() => applyReport(freshMatch(), 'bruno', { g1: 2, g2: 0 }, { now: T1 }), /non gioca questa partita/);
  assert.throws(() => applyReport(freshMatch(), undefined, { g1: 2, g2: 0 }, { now: T1 }), /non gioca/);
});

test('applyReport: invalid scores → Italian error', () => {
  const bad = [{ g1: 2, g2: 2 }, { g1: 1, g2: 1 }, { g1: 3, g2: 0 }, { g1: 1, g2: 0 }, { g1: 'a', g2: 0 }, {}, null];
  for (const score of bad) {
    assert.throws(() => applyReport(freshMatch(), 'anna', score, { now: T1 }), /Risultato non valido/);
  }
  assert.throws(() => applyReport(null, 'anna', { g1: 2, g2: 0 }), /Partita non valida/);
});

test('applyReport: never mutates the input match', () => {
  const m = freshMatch();
  const r1 = applyReport(m, 'anna', { g1: 2, g2: 1 }, { now: T1 });
  assert.equal(m.status, 'pending');
  assert.deepEqual(m.reports, {});
  const frozen = deepFreeze(r1);
  const r2 = applyReport(frozen, 'dario', { g1: 2, g2: 1 }, { now: T2 });
  assert.equal(frozen.status, 'reported');
  assert.deepEqual(Object.keys(frozen.reports), ['anna']);
  assert.notEqual(r2.reports, frozen.reports);
  assert.notEqual(r2.reports.anna, frozen.reports.anna);
});

test('applyReport: reports never override the organizer result', () => {
  const admin = deepFreeze(adminSetResult(freshMatch(), { g1: 2, g2: 0 }, { now: T1, by: 'org' }));
  const m = applyReport(admin, 'dario', { g1: 1, g2: 2 }, { now: T2, by: 'dario' });
  assert.equal(m.status, 'confirmed');
  assert.equal(m.g1, 2);
  assert.equal(m.g2, 0);
  assert.equal(m.confirmedAt, T1);
  assert.deepEqual(m.adminResult, { g1: 2, g2: 0, at: T1, by: 'org' });
  assert.deepEqual(m.reports.dario, { g1: 1, g2: 2, at: T2, by: 'dario' });
  assert.equal(m.updatedAt, T2);
});

test('adminSetResult: confirmed with adminResult, overrides a dispute, keeps the reports', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 1 }, { now: T1 });
  m = deepFreeze(applyReport(m, 'dario', { g1: 0, g2: 2 }, { now: T2 }));
  assert.equal(m.status, 'disputed');
  const fixed = adminSetResult(m, { g1: 2, g2: 1 }, { now: T3, by: 'org' });
  assert.equal(fixed.status, 'confirmed');
  assert.equal(fixed.g1, 2);
  assert.equal(fixed.g2, 1);
  assert.equal(fixed.confirmedAt, T3);
  assert.deepEqual(fixed.adminResult, { g1: 2, g2: 1, at: T3, by: 'org' });
  assert.equal(fixed.updatedBy, 'org');
  assert.deepEqual(Object.keys(fixed.reports).sort(), ['anna', 'dario']);
  assert.equal(m.status, 'disputed');
  assert.equal(m.adminResult, null);
  // Directly on a pending match, with string numbers.
  const direct = adminSetResult(freshMatch(), { g1: '0', g2: '2' }, { now: T1, by: 'org' });
  assert.equal(direct.status, 'confirmed');
  assert.equal(matchWinner(direct), 'dario');
});

test('adminSetResult: invalid score → Italian error', () => {
  assert.throws(() => adminSetResult(freshMatch(), { g1: 2, g2: 2 }, { now: T1, by: 'org' }), /Risultato non valido/);
  assert.throws(() => adminSetResult(freshMatch(), { g1: 3, g2: 1 }, { now: T1, by: 'org' }), /Risultato non valido/);
});

test('clearResult: back to pending, reports and organizer result removed', () => {
  let m = applyReport(freshMatch(), 'anna', { g1: 2, g2: 1 }, { now: T1 });
  m = deepFreeze(adminSetResult(m, { g1: 2, g2: 0 }, { now: T2, by: 'org' }));
  const cleared = clearResult(m, { now: T3, by: 'org' });
  assert.equal(cleared.status, 'pending');
  assert.equal(cleared.g1, null);
  assert.equal(cleared.g2, null);
  assert.deepEqual(cleared.reports, {});
  assert.equal(cleared.adminResult, null);
  assert.equal(cleared.confirmedAt, null);
  assert.equal(cleared.updatedAt, T3);
  assert.equal(cleared.updatedBy, 'org');
  assert.equal(hasResult(cleared), false);
  assert.equal(m.status, 'confirmed');
  // After clearing, players report from scratch.
  const again = applyReport(cleared, 'dario', { g1: 1, g2: 2 }, { now: T3 });
  assert.equal(again.status, 'reported');
});

// ---------------------------------------------------------------------------------------------- forfeits

test('forfeitOf: the absent players in p1/p2 order, ignoring names outside the match', () => {
  const m = freshMatch();
  assert.deepEqual(forfeitOf(m), []);
  assert.deepEqual(forfeitOf({ ...m, forfeit: ['dario'] }), ['dario']);
  assert.deepEqual(forfeitOf({ ...m, forfeit: ['dario', 'anna'] }), ['anna', 'dario']);
  assert.deepEqual(forfeitOf({ ...m, forfeit: ['zeta', 'anna', 'anna'] }), ['anna']);
  assert.deepEqual(forfeitOf({ ...m, forfeit: ['zeta'] }), []);
  assert.deepEqual(forfeitOf({ ...m, forfeit: [] }), []);
  assert.deepEqual(forfeitOf({ ...m, forfeit: 'anna' }), []);
  assert.deepEqual(forfeitOf(null), []);
});

test('applyForfeit: one absent player loses 0-2, confirmed by the organizer', () => {
  const m = applyForfeit(freshMatch(), ['anna'], { now: T1, by: 'org' });
  assert.equal(m.status, 'confirmed');
  assert.deepEqual([m.g1, m.g2], [0, 2]);
  assert.deepEqual(m.forfeit, ['anna']);
  assert.deepEqual(m.adminResult, { forfeit: ['anna'], at: T1, by: 'org' });
  assert.equal(m.confirmedAt, T1);
  assert.equal(m.updatedAt, T1);
  assert.equal(m.updatedBy, 'org');
  assert.equal(hasResult(m), true);
  assert.equal(matchWinner(m), 'dario');
  assert.equal(m.id, 'g1-r1-A');
  assert.equal(m.d1, 'bruno_1');
  // p2 absent (a single pid string is accepted): 2-0 for p1.
  const n = applyForfeit(freshMatch(), 'dario', { now: T1, by: 'org' });
  assert.deepEqual([n.g1, n.g2, n.forfeit, matchWinner(n)], [2, 0, ['dario'], 'anna']);
});

test('applyForfeit: both absent → 0-0, a loss for both, no winner; repeated pids count once', () => {
  const m = applyForfeit(freshMatch(), ['dario', 'anna', 'dario'], { now: T2, by: 'org' });
  assert.deepEqual([m.g1, m.g2], [0, 0]);
  assert.deepEqual(m.forfeit, ['anna', 'dario']);
  assert.deepEqual(m.adminResult, { forfeit: ['anna', 'dario'], at: T2, by: 'org' });
  assert.equal(m.status, 'confirmed');
  assert.equal(hasResult(m), true, 'a double forfeit is a result even with 0-0');
  assert.equal(matchWinner(m), null);
  const same = applyForfeit(freshMatch(), ['anna', 'anna'], { now: T2 });
  assert.deepEqual(same.forfeit, ['anna']);
  assert.equal(same.updatedBy, null);
});

test('applyForfeit: Italian errors; reports kept; input never mutated', () => {
  for (const bad of [[], null, undefined, 42]) {
    assert.throws(() => applyForfeit(freshMatch(), bad, { now: T1 }), /Indica quale pilota era assente/);
  }
  assert.throws(() => applyForfeit(freshMatch(), ['bruno'], { now: T1 }), /non gioca questa partita/);
  assert.throws(() => applyForfeit(freshMatch(), ['anna', 'bruno'], { now: T1 }), /non gioca questa partita/);
  assert.throws(() => applyForfeit(null, ['anna']), /Partita non valida/);
  const reported = deepFreeze(applyReport(freshMatch(), 'dario', { g1: 0, g2: 2 }, { now: T1 }));
  const m = applyForfeit(reported, ['anna'], { now: T2, by: 'org' });
  assert.deepEqual(m.reports, { dario: { g1: 0, g2: 2, at: T1, by: 'dario' } });
  assert.notEqual(m.reports, reported.reports);
  assert.equal(reported.status, 'reported');
  assert.equal(reported.forfeit, null);
});

test('forfeits: players cannot report on them; the organizer replaces or clears them', () => {
  const forfeited = deepFreeze(applyForfeit(freshMatch(), ['anna'], { now: T1, by: 'org' }));
  for (const pid of ['anna', 'dario']) {
    assert.throws(() => applyReport(forfeited, pid, { g1: 2, g2: 0 }, { now: T2 }), /decisa a tavolino/);
  }
  const fixed = adminSetResult(forfeited, { g1: 2, g2: 1 }, { now: T2, by: 'org' });
  assert.equal(fixed.forfeit, null);
  assert.deepEqual([fixed.g1, fixed.g2, fixed.status], [2, 1, 'confirmed']);
  assert.deepEqual(fixed.adminResult, { g1: 2, g2: 1, at: T2, by: 'org' });
  assert.equal(matchWinner(fixed), 'anna');
  const cleared = clearResult(forfeited, { now: T3, by: 'org' });
  assert.equal(cleared.forfeit, null);
  assert.equal(cleared.status, 'pending');
  assert.equal(hasResult(cleared), false);
  assert.equal(applyReport(cleared, 'anna', { g1: 2, g2: 0 }, { now: T3 }).status, 'reported');
  // A forfeit naming nobody of the match does not block reports.
  assert.equal(applyReport({ ...freshMatch(), forfeit: ['zeta'] }, 'anna', { g1: 2, g2: 0 }).status, 'reported');
});
