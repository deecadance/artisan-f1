// Tests for js/logic/schedule.js.
import { test, assert } from './harness.js';
import { roundRobin, buildMatches, byesByRound } from '../js/logic/schedule.js';

const P4 = ['anna', 'bruno', 'carla', 'dario'];
const P5 = ['anna', 'bruno', 'carla', 'dario', 'elena'];

/** Compact form of a schedule: [round, 'A 1v4 B 2v3', bye]. */
function compact(rounds) {
  return rounds.map((r) => [r.round, r.matches.map((m) => `${m.table} ${m.a}v${m.b}`).join(' '), r.bye]);
}

/** Checks the round-robin invariants for n pilots. */
function checkRoundRobin(n) {
  const rounds = roundRobin(n);
  const odd = n % 2 === 1;
  assert.equal(rounds.length, odd ? n : n - 1, `rounds for n=${n}`);
  const pairs = new Map();
  const byes = new Map();
  rounds.forEach((r, i) => {
    assert.equal(r.round, i + 1, `round numbering n=${n}`);
    assert.equal(r.matches.length, Math.floor(n / 2), `matches per round n=${n}`);
    const seen = new Set();
    r.matches.forEach((m, t) => {
      assert.equal(m.table, String.fromCharCode(65 + t), `table label n=${n}`);
      assert.ok(m.a >= 1 && m.a <= n && m.b >= 1 && m.b <= n && m.a !== m.b, `pilot numbers n=${n}`);
      assert.ok(!seen.has(m.a) && !seen.has(m.b), `nobody plays twice in round ${r.round} (n=${n})`);
      seen.add(m.a);
      seen.add(m.b);
      const key = [Math.min(m.a, m.b), Math.max(m.a, m.b)].join('-');
      pairs.set(key, (pairs.get(key) || 0) + 1);
    });
    if (odd) {
      assert.ok(Number.isInteger(r.bye) && r.bye >= 1 && r.bye <= n, `bye in round ${r.round} (n=${n})`);
      assert.ok(!seen.has(r.bye), `the resting pilot does not play (n=${n})`);
      assert.equal(seen.size, n - 1);
      byes.set(r.bye, (byes.get(r.bye) || 0) + 1);
    } else {
      assert.equal(r.bye, null, `no bye with even n=${n}`);
      assert.equal(seen.size, n);
    }
  });
  assert.equal(pairs.size, (n * (n - 1)) / 2, `every pair meets (n=${n})`);
  for (const [key, count] of pairs) assert.equal(count, 1, `pair ${key} meets exactly once (n=${n})`);
  if (odd) {
    assert.equal(byes.size, n, `everybody rests (n=${n})`);
    for (const [pilot, count] of byes) assert.equal(count, 1, `pilot ${pilot} rests exactly once (n=${n})`);
  }
}

test('roundRobin(4): exactly the rulebook table', () => {
  assert.deepEqual(roundRobin(4), [
    { round: 1, matches: [{ table: 'A', a: 1, b: 4 }, { table: 'B', a: 2, b: 3 }], bye: null },
    { round: 2, matches: [{ table: 'A', a: 1, b: 3 }, { table: 'B', a: 2, b: 4 }], bye: null },
    { round: 3, matches: [{ table: 'A', a: 1, b: 2 }, { table: 'B', a: 3, b: 4 }], bye: null },
  ]);
});

test('roundRobin(5): exactly the rulebook table with byes', () => {
  assert.deepEqual(compact(roundRobin(5)), [
    [1, 'A 2v5 B 3v4', 1],
    [2, 'A 1v3 B 4v5', 2],
    [3, 'A 2v4 B 1v5', 3],
    [4, 'A 3v5 B 1v2', 4],
    [5, 'A 1v4 B 2v3', 5],
  ]);
});

test('roundRobin: invariants hold for 4 and 5 too', () => {
  checkRoundRobin(4);
  checkRoundRobin(5);
});

test('roundRobin: circle method for n = 2, 3, 6, 7, 8 (pairs once, no double booking, one bye each)', () => {
  for (const n of [2, 3, 6, 7, 8]) checkRoundRobin(n);
});

test('roundRobin: larger fields keep the invariants (9..12)', () => {
  for (const n of [9, 10, 11, 12]) checkRoundRobin(n);
});

test('roundRobin: small fields in detail', () => {
  assert.deepEqual(compact(roundRobin(2)), [[1, 'A 1v2', null]]);
  assert.deepEqual(compact(roundRobin(3)), [
    [1, 'A 2v3', 1],
    [2, 'A 1v3', 2],
    [3, 'A 1v2', 3],
  ]);
  assert.equal(roundRobin(6)[0].matches.map((m) => m.table).join(''), 'ABC');
  assert.equal(roundRobin(8)[0].matches.map((m) => m.table).join(''), 'ABCD');
});

test('roundRobin: odd n rests pilot r in round r', () => {
  for (const n of [3, 5, 7, 9]) {
    assert.deepEqual(
      roundRobin(n).map((r) => r.bye),
      Array.from({ length: n }, (_, i) => i + 1),
      `n=${n}`
    );
  }
});

test('roundRobin: n < 2 and invalid n give []', () => {
  assert.deepEqual(roundRobin(1), []);
  assert.deepEqual(roundRobin(0), []);
  assert.deepEqual(roundRobin(-4), []);
  assert.deepEqual(roundRobin(4.5), []);
  assert.deepEqual(roundRobin(undefined), []);
  assert.deepEqual(compact(roundRobin('4')), compact(roundRobin(4)));
});

test('roundRobin: returns fresh objects (callers may mutate them)', () => {
  const first = roundRobin(4);
  first[0].matches[0].a = 99;
  first[0].bye = 3;
  assert.deepEqual(roundRobin(4)[0], {
    round: 1,
    matches: [{ table: 'A', a: 1, b: 4 }, { table: 'B', a: 2, b: 3 }],
    bye: null,
  });
});

test('buildMatches: 4 pilots follow the rulebook pairings with ids g<gp>-r<round>-<table>', () => {
  const matches = buildMatches(1, P4);
  assert.deepEqual(
    matches.map((m) => [m.id, m.p1, m.p2]),
    [
      ['g1-r1-A', 'anna', 'dario'],
      ['g1-r1-B', 'bruno', 'carla'],
      ['g1-r2-A', 'anna', 'carla'],
      ['g1-r2-B', 'bruno', 'dario'],
      ['g1-r3-A', 'anna', 'bruno'],
      ['g1-r3-B', 'carla', 'dario'],
    ]
  );
});

test('buildMatches: every Match field initialised (pending)', () => {
  const [m] = buildMatches(3, P4);
  assert.deepEqual(m, {
    id: 'g3-r1-A',
    gp: 3,
    round: 1,
    table: 'A',
    p1: 'anna',
    p2: 'dario',
    g1: null,
    g2: null,
    status: 'pending',
    reports: {},
    adminResult: null,
    confirmedAt: null,
    updatedAt: null,
    updatedBy: null,
  });
});

test('buildMatches: 5 pilots give 10 matches in 5 rounds, nobody meets twice', () => {
  const matches = buildMatches(2, P5);
  assert.equal(matches.length, 10);
  assert.deepEqual(
    matches.map((m) => `${m.id} ${m.p1}-${m.p2}`),
    [
      'g2-r1-A bruno-elena',
      'g2-r1-B carla-dario',
      'g2-r2-A anna-carla',
      'g2-r2-B dario-elena',
      'g2-r3-A bruno-dario',
      'g2-r3-B anna-elena',
      'g2-r4-A carla-elena',
      'g2-r4-B anna-bruno',
      'g2-r5-A anna-dario',
      'g2-r5-B bruno-carla',
    ]
  );
  const pairs = new Set(matches.map((m) => [m.p1, m.p2].sort().join('-')));
  assert.equal(pairs.size, 10);
  assert.equal(new Set(matches.map((m) => m.id)).size, 10);
});

test('buildMatches: fewer than two pilots → no matches; does not mutate pilots', () => {
  assert.deepEqual(buildMatches(1, []), []);
  assert.deepEqual(buildMatches(1, ['anna']), []);
  const pilots = Object.freeze([...P4]);
  assert.equal(buildMatches('2', pilots).length, 6);
  assert.equal(buildMatches('2', pilots)[0].gp, 2);
});

test('buildMatches: invalid input → Italian errors', () => {
  assert.throws(() => buildMatches(0, P4), /Numero del GP non valido/);
  assert.throws(() => buildMatches('x', P4), /Numero del GP non valido/);
  assert.throws(() => buildMatches(1, ['anna', 'bruno', 'anna']), /compare più di una volta/);
  assert.throws(() => buildMatches(1, ['anna', '']), /Elenco dei piloti non valido/);
  assert.throws(() => buildMatches(1, null), /Elenco dei piloti non valido/);
});

test('byesByRound: nobody rests with 4 pilots', () => {
  assert.deepEqual(byesByRound(P4), { 1: null, 2: null, 3: null });
});

test('byesByRound: with 5 pilots pilot r rests in round r', () => {
  assert.deepEqual(byesByRound(P5), { 1: 'anna', 2: 'bruno', 3: 'carla', 4: 'dario', 5: 'elena' });
});

test('byesByRound: degenerate inputs', () => {
  assert.deepEqual(byesByRound([]), {});
  assert.deepEqual(byesByRound(['anna']), {});
  assert.deepEqual(byesByRound(null), {});
  assert.deepEqual(byesByRound(['anna', 'bruno', 'carla']), { 1: 'anna', 2: 'bruno', 3: 'carla' });
});
