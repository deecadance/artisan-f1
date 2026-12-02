// Tests for js/logic/swiss.js (Swiss pairings of a GP round).
import { test, assert } from './harness.js';
import { pairRound, tableLabel } from '../js/logic/swiss.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** An rng that leaves the order unchanged in a Fisher–Yates shuffle. */
const keep = () => 0.9999999;

function gpOf(pilots, extra = {}) {
  return { number: 1, pilots, deckByPilot: Object.fromEntries(pilots.map((p) => [p, `${p}_1`])), byes: {}, absent: [], ...extra };
}

/** A confirmed match of GP 1. */
function played(round, table, p1, p2, g1, g2) {
  return {
    id: `g1-r${round}-${table}`, gp: 1, round, table, p1, p2, d1: `${p1}_1`, d2: `${p2}_1`,
    g1, g2, status: 'confirmed', reports: {}, adminResult: null, forfeit: null,
  };
}

const pairsOf = (res) => res.pairs.map((p) => `${p.table}:${p.p1}-${p.p2}`);

test('tableLabel: A..Z, then AA, AB', () => {
  assert.deepEqual([0, 1, 25, 26, 27, 52].map(tableLabel), ['A', 'B', 'Z', 'AA', 'AB', 'BA']);
});

test('pairRound: round 1 pairs the shuffled pilots from the top', () => {
  const gp = deepFreeze(gpOf(['a', 'b', 'c', 'd']));
  const res = pairRound({ gp, matches: [], round: 1, rng: keep });
  assert.deepEqual(pairsOf(res), ['A:a-b', 'B:c-d']);
  assert.equal(res.bye, null);
  assert.equal(res.rematches, 0);
  // rng 0: Fisher–Yates swaps every slot with the first → b, c, d, a.
  const shuffled = pairRound({ gp, matches: [], round: 1, rng: () => 0 });
  assert.deepEqual(shuffled.ranking, ['b', 'c', 'd', 'a']);
  assert.deepEqual(pairsOf(shuffled), ['A:b-c', 'B:d-a']);
});

test('pairRound: later rounds pair by points, then game difference, avoiding rematches', () => {
  const gp = gpOf(['a', 'b', 'c', 'd']);
  const r1 = [played(1, 'A', 'a', 'b', 2, 0), played(1, 'B', 'c', 'd', 2, 1)];
  // a 3 (+2), c 2 (+1), d 1 (-1), b 0 (-2).
  const res2 = pairRound({ gp, matches: r1, round: 2, rng: keep });
  assert.deepEqual(res2.ranking, ['a', 'c', 'd', 'b']);
  assert.deepEqual(pairsOf(res2), ['A:a-c', 'B:d-b']);
  // Round 3: a 6, d 4, c 2, b 0, but a met c and d met b: a-d and c-b; four pilots, three rounds: all against all.
  const r2 = [played(2, 'A', 'a', 'c', 2, 0), played(2, 'B', 'd', 'b', 2, 0)];
  const res3 = pairRound({ gp, matches: [...r1, ...r2], round: 3, rng: keep });
  assert.deepEqual(pairsOf(res3), ['A:a-d', 'B:c-b']);
  assert.equal(res3.rematches, 0);
});

test('pairRound: backtracks when pairing from the top would force a rematch at the bottom', () => {
  const gp = gpOf(['A', 'B', 'C', 'D', 'E', 'F']);
  const matches = [
    played(1, 'A', 'A', 'B', 2, 0), played(1, 'B', 'C', 'D', 2, 0), played(1, 'C', 'E', 'F', 2, 0),
    played(2, 'A', 'A', 'C', 2, 0), played(2, 'B', 'E', 'B', 2, 1), played(2, 'C', 'D', 'F', 2, 0),
  ];
  // A 6, E 5, C 3 (0), D 3 (0), B 1, F 0. Greedy A-E, C-B leaves D-F, already played: C-F and D-B instead.
  const res = pairRound({ gp, matches, round: 3, rng: keep });
  assert.deepEqual(res.ranking, ['A', 'E', 'C', 'D', 'B', 'F']);
  assert.deepEqual(pairsOf(res), ['A:A-E', 'B:C-F', 'C:D-B']);
  assert.equal(res.rematches, 0);
});

test('pairRound: odd pilots → the lowest-ranked who has not rested gets the bye (a 2-0 win)', () => {
  const gp1 = gpOf(['a', 'b', 'c', 'd', 'e']);
  const res1 = pairRound({ gp: gp1, matches: [], round: 1, rng: keep });
  assert.equal(res1.bye, 'e');
  assert.deepEqual(pairsOf(res1), ['A:a-b', 'B:c-d']);
  // Round 2: e's bye counts 3 points (a, c, e on 3), so d (0, idx 3) is the lowest who has not rested.
  const gp2 = gpOf(['a', 'b', 'c', 'd', 'e'], { byes: { 1: 'e' } });
  const r1 = [played(1, 'A', 'a', 'b', 2, 0), played(1, 'B', 'c', 'd', 2, 0)];
  const res2 = pairRound({ gp: gp2, matches: r1, round: 2, rng: keep });
  assert.deepEqual(res2.ranking, ['a', 'c', 'e', 'b', 'd']);
  assert.equal(res2.bye, 'd');
  assert.deepEqual(pairsOf(res2), ['A:a-c', 'B:e-b']);
});

test('pairRound: absent pilots are not paired; later byes and matches are ignored', () => {
  const gp = gpOf(['a', 'b', 'c', 'd'], { absent: ['b'], byes: { 3: 'a' } });
  const matches = [played(1, 'A', 'a', 'b', 2, 0), played(1, 'B', 'c', 'd', 0, 2), played(3, 'A', 'c', 'a', 2, 0)];
  const res = pairRound({ gp, matches, round: 2, rng: keep });
  // a 3, d 3, c 0 (b is absent): the bye to c, a-d.
  assert.deepEqual(res.ranking, ['a', 'd', 'c']);
  assert.equal(res.bye, 'c');
  assert.deepEqual(pairsOf(res), ['A:a-d']);
});

test('pairRound: with every pairing already played, as few rematches as possible', () => {
  const gp = gpOf(['a', 'b']);
  const res = pairRound({ gp, matches: [played(1, 'A', 'a', 'b', 2, 1)], round: 2, rng: keep });
  assert.deepEqual(pairsOf(res), ['A:a-b']);
  assert.equal(res.rematches, 1);
  // Four pilots in a fourth round: everyone met everyone, two rematches are unavoidable.
  const gp4 = gpOf(['a', 'b', 'c', 'd']);
  const all = [
    played(1, 'A', 'a', 'b', 2, 0), played(1, 'B', 'c', 'd', 2, 0),
    played(2, 'A', 'a', 'c', 2, 0), played(2, 'B', 'b', 'd', 2, 0),
    played(3, 'A', 'a', 'd', 2, 0), played(3, 'B', 'b', 'c', 2, 0),
  ];
  const res4 = pairRound({ gp: gp4, matches: all, round: 4, rng: keep });
  assert.equal(res4.rematches, 2);
  assert.equal(res4.pairs.length, 2);
});

test('pairRound: a single pilot gets the bye; nobody → nothing', () => {
  assert.deepEqual(pairRound({ gp: gpOf(['a']), matches: [], round: 1, rng: keep }).bye, 'a');
  const none = pairRound({ gp: gpOf([]), matches: [], round: 1, rng: keep });
  assert.deepEqual([none.pairs, none.bye], [[], null]);
});
