// Tests for js/logic/gpStandings.js (GP table and tiebreakers, REGOLAMENTO.md "Spareggi").
import { test, assert } from './harness.js';
import { computeGpStandings, headToHead } from '../js/logic/gpStandings.js';
import { buildMatches } from '../js/logic/schedule.js';

const P4 = ['anna', 'bruno', 'carla', 'dario'];
const P5 = ['anna', 'bruno', 'carla', 'dario', 'elena'];
const T = 1767000000000;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/**
 * The GP's round-robin matches (rulebook pairings) with results.
 * Each outcome is [winner, loser, gamesWonByLoser = 0, status = 'confirmed'].
 */
function race(pilots, outcomes) {
  const matches = buildMatches(1, pilots);
  for (const [winner, loser, loserGames = 0, status = 'confirmed'] of outcomes) {
    const i = matches.findIndex(
      (m) => (m.p1 === winner && m.p2 === loser) || (m.p1 === loser && m.p2 === winner)
    );
    if (i < 0) throw new Error(`no match ${winner}-${loser}`);
    const m = matches[i];
    const winnerIsP1 = m.p1 === winner;
    matches[i] = { ...m, g1: winnerIsP1 ? 2 : loserGames, g2: winnerIsP1 ? loserGames : 2, status };
  }
  return matches;
}

/** [pid, position, points, decidedBy] for each row, in table order. */
function brief(standings) {
  return standings.rows.map((r) => [r.pid, r.position, r.points, r.decidedBy]);
}

function row(standings, pid) {
  return standings.rows.find((r) => r.pid === pid);
}

// Five pilots, each beating the next two in the circle anna → bruno → carla → dario → elena → anna:
// everybody ends with 2 wins and 2 losses. `margins` overrides the loser's games (default 1, i.e. 2-1).
function circleOfFive(margins = {}) {
  const wins = [
    ['anna', 'bruno'], ['anna', 'carla'], ['bruno', 'carla'], ['bruno', 'dario'], ['carla', 'dario'],
    ['carla', 'elena'], ['dario', 'elena'], ['dario', 'anna'], ['elena', 'anna'], ['elena', 'bruno'],
  ];
  return race(P5, wins.map(([w, l]) => [w, l, margins[`${w}>${l}`] ?? 1]));
}

// Cyclic (2,2,2,0): anna beats bruno, bruno beats carla, carla beats anna, everybody beats dario.
// `games` gives the loser's games of each match (default 0).
function cyclic(games = {}) {
  const g = (key) => games[key] ?? 0;
  return race(P4, [
    ['anna', 'bruno', g('a>b')],
    ['bruno', 'carla', g('b>c')],
    ['carla', 'anna', g('c>a')],
    ['anna', 'dario', g('a>d')],
    ['bruno', 'dario', g('b>d')],
    ['carla', 'dario', g('c>d')],
  ]);
}

// ---------------------------------------------------------------- headToHead

test('headToHead: winner of the direct match, whatever the orientation', () => {
  const matches = race(P4, [['dario', 'anna', 1], ['bruno', 'carla', 0]]);
  assert.equal(headToHead(matches, 'anna', 'dario'), 'dario');
  assert.equal(headToHead(matches, 'dario', 'anna'), 'dario');
  assert.equal(headToHead(matches, 'carla', 'bruno'), 'bruno');
});

test('headToHead: null without a result, for unrelated pilots or the same pilot', () => {
  const matches = race(P4, [['dario', 'anna', 1]]);
  assert.equal(headToHead(matches, 'anna', 'bruno'), null);
  assert.equal(headToHead(matches, 'anna', 'anna'), null);
  assert.equal(headToHead([], 'anna', 'dario'), null);
  assert.equal(headToHead(null, 'anna', 'dario'), null);
  const pendingWithNumbers = [{ p1: 'anna', p2: 'dario', g1: 2, g2: 0, status: 'pending' }];
  assert.equal(headToHead(pendingWithNumbers, 'anna', 'dario'), null);
});

test('headToHead: counts every match with a result between the two (level → null)', () => {
  const twice = [
    { p1: 'anna', p2: 'bruno', g1: 2, g2: 0, status: 'confirmed' },
    { p1: 'bruno', p2: 'anna', g1: 2, g2: 1, status: 'reported' },
  ];
  assert.equal(headToHead(twice, 'anna', 'bruno'), null);
  const thrice = [...twice, { p1: 'bruno', p2: 'anna', g1: 0, g2: 2, status: 'disputed' }];
  assert.equal(headToHead(thrice, 'bruno', 'anna'), 'anna');
});

// ---------------------------------------------------------------- 4 pilots

test('4 pilots, all distinct wins: ranked by match wins, points 10-6-3-1', () => {
  const s = computeGpStandings({
    pilots: P4,
    matches: race(P4, [
      ['dario', 'anna', 1], ['dario', 'bruno', 0], ['dario', 'carla', 1],
      ['carla', 'anna', 0], ['carla', 'bruno', 1], ['anna', 'bruno', 0],
    ]),
    pointsTable: [10, 6, 3, 1],
  });
  assert.deepEqual(brief(s), [
    ['dario', 1, 10, 'wins'],
    ['carla', 2, 6, 'wins'],
    ['anna', 3, 3, 'wins'],
    ['bruno', 4, 1, 'wins'],
  ]);
  assert.equal(s.complete, true);
  assert.equal(s.final, true);
  assert.deepEqual(s.pendingTiebreaks, []);
  assert.deepEqual(row(s, 'dario'), {
    pid: 'dario', position: 1, tied: false, points: 10, matchWins: 3, matchLosses: 0,
    gameWins: 6, gameLosses: 2, gameDiff: 4, played: 3, decidedBy: 'wins',
  });
  assert.deepEqual(row(s, 'bruno'), {
    pid: 'bruno', position: 4, tied: false, points: 1, matchWins: 0, matchLosses: 3,
    gameWins: 1, gameLosses: 6, gameDiff: -5, played: 3, decidedBy: 'wins',
  });
});

test('4 pilots (2,2,1,1): both pairs split by head-to-head, not by game difference', () => {
  // bruno has the better game difference (+3 vs 0) but lost to anna; carla (-1) lost to dario (-2).
  const s = computeGpStandings({
    pilots: P4,
    matches: race(P4, [
      ['anna', 'bruno', 1], ['anna', 'dario', 1], ['bruno', 'carla', 0],
      ['bruno', 'dario', 0], ['carla', 'anna', 0], ['dario', 'carla', 1],
    ]),
    pointsTable: [10, 6, 3, 1],
  });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'h2h'],
    ['bruno', 2, 6, 'h2h'],
    ['dario', 3, 3, 'h2h'],
    ['carla', 4, 1, 'h2h'],
  ]);
  assert.equal(row(s, 'bruno').gameDiff, 3);
  assert.equal(row(s, 'anna').gameDiff, 0);
  assert.equal(row(s, 'carla').gameDiff, -1);
  assert.equal(row(s, 'dario').gameDiff, -2);
  assert.equal(s.final, true);
});

test('4 pilots (3,1,1,1): three-way tie at 1 win split by game difference', () => {
  const s = computeGpStandings({
    pilots: P4,
    matches: race(P4, [
      ['anna', 'bruno', 1], ['anna', 'carla', 0], ['anna', 'dario', 0],
      ['bruno', 'carla', 0], ['carla', 'dario', 0], ['dario', 'bruno', 1],
    ]),
    pointsTable: [10, 6, 3, 1],
  });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'wins'],
    ['bruno', 2, 6, 'gameDiff'],
    ['carla', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'gameDiff'],
  ]);
  assert.deepEqual(s.rows.map((r) => r.gameDiff), [5, 0, -2, -3]);
  assert.equal(s.final, true);
});

test('4 pilots (3,1,1,1): game difference over the whole GP (games against the leader count)', () => {
  // Among themselves bruno, carla and dario are level (each won 2-0 and lost 0-2); only bruno took a game
  // from anna, so he is second; carla and dario stay level on game difference and their direct match decides.
  const s = computeGpStandings({
    pilots: P4,
    matches: race(P4, [
      ['anna', 'bruno', 1], ['anna', 'carla', 0], ['anna', 'dario', 0],
      ['bruno', 'carla', 0], ['carla', 'dario', 0], ['dario', 'bruno', 0],
    ]),
  });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'wins'],
    ['bruno', 2, 6, 'gameDiff'],
    ['carla', 3, 3, 'h2h'],
    ['dario', 4, 1, 'h2h'],
  ]);
});

test('4 pilots (3,1,1,1) all level on game difference: sudden death needed for 2nd-4th', () => {
  const matches = race(P4, [
    ['anna', 'bruno', 0], ['anna', 'carla', 0], ['anna', 'dario', 0],
    ['bruno', 'carla', 0], ['carla', 'dario', 0], ['dario', 'bruno', 0],
  ]);
  const s = computeGpStandings({ pilots: P4, matches, pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'wins'],
    ['bruno', 2, null, null],
    ['carla', 2, null, null],
    ['dario', 2, null, null],
  ]);
  assert.deepEqual(s.rows.map((r) => r.tied), [false, true, true, true]);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['bruno', 'carla', 'dario'], position: 2 }]);
  assert.equal(s.complete, true);
  assert.equal(s.final, false);
  const tiebreaks = [
    { pids: ['bruno', 'carla', 'dario'], order: ['dario', 'bruno', 'carla'], note: '', by: 'org', at: T },
  ];
  const r = computeGpStandings({ pilots: P4, matches, tiebreaks, pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(r), [
    ['anna', 1, 10, 'wins'],
    ['dario', 2, 6, 'tiebreak'],
    ['bruno', 3, 3, 'tiebreak'],
    ['carla', 4, 1, 'tiebreak'],
  ]);
  assert.equal(r.final, true);
});

test('cyclic (2,2,2,0): game difference splits 1+2, the pair goes to head-to-head', () => {
  // carla +3 alone; anna and bruno both +1: anna beat bruno.
  const s = computeGpStandings({ pilots: P4, matches: cyclic({ 'b>c': 1, 'a>d': 1 }), pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['carla', 1, 10, 'gameDiff'],
    ['anna', 2, 6, 'h2h'],
    ['bruno', 3, 3, 'h2h'],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.deepEqual([row(s, 'carla').gameDiff, row(s, 'anna').gameDiff, row(s, 'bruno').gameDiff], [3, 1, 1]);
  assert.equal(s.final, true);
});

test('cyclic (2,2,2,0): game difference splits 2+1, the pair goes to head-to-head', () => {
  // Reverse cycle: bruno beats anna, carla beats bruno, anna beats carla. anna and bruno +2, carla +1.
  const matches = race(P4, [
    ['bruno', 'anna', 0], ['carla', 'bruno', 1], ['anna', 'carla', 0],
    ['anna', 'dario', 0], ['bruno', 'dario', 1], ['carla', 'dario', 0],
  ]);
  const s = computeGpStandings({ pilots: P4, matches, pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['bruno', 1, 10, 'h2h'],
    ['anna', 2, 6, 'h2h'],
    ['carla', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.deepEqual([row(s, 'anna').gameDiff, row(s, 'bruno').gameDiff, row(s, 'carla').gameDiff], [2, 2, 1]);
});

test('cyclic (2,2,2,0): game difference separates all three', () => {
  const s = computeGpStandings({ pilots: P4, matches: cyclic({ 'b>c': 1 }), pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['carla', 1, 10, 'gameDiff'],
    ['anna', 2, 6, 'gameDiff'],
    ['bruno', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.equal(s.final, true);
});

test('cyclic (2,2,2,0) all level on game difference: pending, then resolved by a tiebreak entry', () => {
  const matches = cyclic();
  const s = computeGpStandings({ pilots: P4, matches, pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['anna', 1, null, null],
    ['bruno', 1, null, null],
    ['carla', 1, null, null],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.ok(s.rows.slice(0, 3).every((r) => r.tied && r.gameDiff === 2));
  assert.equal(row(s, 'dario').tied, false);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['anna', 'bruno', 'carla'], position: 1 }]);
  assert.equal(s.complete, true);
  assert.equal(s.final, false);

  const tiebreaks = [
    { pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna', 'bruno'], note: 'Game secco', by: 'org', at: T },
  ];
  const r = computeGpStandings({ pilots: P4, matches, tiebreaks, pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(r), [
    ['carla', 1, 10, 'tiebreak'],
    ['anna', 2, 6, 'tiebreak'],
    ['bruno', 3, 3, 'tiebreak'],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.ok(r.rows.every((x) => !x.tied));
  assert.deepEqual(r.pendingTiebreaks, []);
  assert.equal(r.final, true);
});

test('tiebreak entries: stale or malformed entries are ignored; pid order inside the entry does not matter', () => {
  const matches = cyclic();
  const stale = [
    { pids: ['anna', 'bruno'], order: ['bruno', 'anna'] },
    { pids: ['anna', 'bruno', 'dario'], order: ['dario', 'anna', 'bruno'] },
    { pids: ['anna', 'bruno', 'carla', 'dario'], order: ['carla', 'anna', 'bruno', 'dario'] },
    { pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna'] },
    { pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna', 'anna'] },
    { pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna', 'dario'] },
    null,
  ];
  const s = computeGpStandings({ pilots: P4, matches, tiebreaks: stale });
  assert.equal(s.final, false);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['anna', 'bruno', 'carla'], position: 1 }]);
  const unsorted = [{ pids: ['carla', 'anna', 'bruno'], order: ['bruno', 'carla', 'anna'] }];
  const r = computeGpStandings({ pilots: P4, matches, tiebreaks: [...stale, ...unsorted] });
  assert.deepEqual(r.rows.map((x) => x.pid), ['bruno', 'carla', 'anna', 'dario']);
  // The latest valid entry for the same group wins.
  const twice = [...unsorted, { pids: ['anna', 'bruno', 'carla'], order: ['anna', 'bruno', 'carla'] }];
  assert.deepEqual(computeGpStandings({ pilots: P4, matches, tiebreaks: twice }).rows.map((x) => x.pid), [
    'anna', 'bruno', 'carla', 'dario',
  ]);
});

test('tiebreak entries become stale when a result changes the tied group', () => {
  const tiebreaks = [{ pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna', 'bruno'] }];
  // anna now beats dario only 2-1: she drops to +1, bruno and carla stay at +2 (bruno beat carla).
  const matches = cyclic({ 'a>d': 1 });
  const s = computeGpStandings({ pilots: P4, matches, tiebreaks });
  assert.deepEqual(brief(s), [
    ['bruno', 1, 10, 'h2h'],
    ['carla', 2, 6, 'h2h'],
    ['anna', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'wins'],
  ]);
  assert.ok(s.rows.every((r) => r.decidedBy !== 'tiebreak'));
});

// ---------------------------------------------------------------- 5 pilots

test('5 pilots, all distinct wins (4-3-2-1-0): points 10-6-3-1-0', () => {
  const matches = race(P5, [
    ['elena', 'anna', 1], ['elena', 'bruno', 0], ['elena', 'carla', 1], ['elena', 'dario', 0],
    ['carla', 'anna', 0], ['carla', 'bruno', 1], ['carla', 'dario', 0],
    ['anna', 'bruno', 1], ['anna', 'dario', 0],
    ['dario', 'bruno', 1],
  ]);
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.deepEqual(brief(s), [
    ['elena', 1, 10, 'wins'],
    ['carla', 2, 6, 'wins'],
    ['anna', 3, 3, 'wins'],
    ['dario', 4, 1, 'wins'],
    ['bruno', 5, 0, 'wins'],
  ]);
  assert.deepEqual(s.rows.map((r) => [r.matchWins, r.matchLosses, r.played]), [
    [4, 0, 4], [3, 1, 4], [2, 2, 4], [1, 3, 4], [0, 4, 4],
  ]);
  assert.equal(s.complete, true);
  assert.equal(s.final, true);
});

test('5 pilots all at 2 wins: game difference separates everybody, points 10-6-3-1-0', () => {
  const matches = circleOfFive({
    'anna>bruno': 0, 'anna>carla': 0, 'carla>dario': 0, 'elena>bruno': 0,
  });
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'gameDiff'],
    ['elena', 2, 6, 'gameDiff'],
    ['carla', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'gameDiff'],
    ['bruno', 5, 0, 'gameDiff'],
  ]);
  assert.ok(s.rows.every((r) => r.matchWins === 2 && r.matchLosses === 2 && r.played === 4));
  assert.deepEqual(s.rows.map((r) => r.gameDiff), [2, 1, 0, -1, -2]);
  assert.equal(s.complete, true);
  assert.equal(s.final, true);
});

test('5 pilots all at 2 wins and level on games: one five-way sudden death', () => {
  const matches = circleOfFive();
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.ok(s.rows.every((r) => r.position === 1 && r.tied && r.points === null && r.decidedBy === null));
  assert.deepEqual(s.rows.map((r) => r.pid), P5);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['anna', 'bruno', 'carla', 'dario', 'elena'], position: 1 }]);
  assert.equal(s.final, false);
  const order = ['dario', 'anna', 'elena', 'bruno', 'carla'];
  const r = computeGpStandings({
    pilots: P5,
    matches,
    tiebreaks: [{ pids: [...P5].sort(), order, note: '', by: 'org', at: T }],
    pointsTable: [10, 6, 3, 1, 0],
  });
  assert.deepEqual(brief(r), order.map((pid, i) => [pid, i + 1, [10, 6, 3, 1, 0][i], 'tiebreak']));
  assert.equal(r.final, true);
});

test('5 pilots all at 2 wins: a single, a three-way sudden death and the last place', () => {
  const matches = circleOfFive({ 'anna>bruno': 0 }); // anna +1, bruno -1, the others 0
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'gameDiff'],
    ['carla', 2, null, null],
    ['dario', 2, null, null],
    ['elena', 2, null, null],
    ['bruno', 5, 0, 'gameDiff'],
  ]);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['carla', 'dario', 'elena'], position: 2 }]);
  const r = computeGpStandings({
    pilots: P5,
    matches,
    tiebreaks: [{ pids: ['carla', 'dario', 'elena'], order: ['elena', 'carla', 'dario'] }],
    pointsTable: [10, 6, 3, 1, 0],
  });
  assert.deepEqual(brief(r), [
    ['anna', 1, 10, 'gameDiff'],
    ['elena', 2, 6, 'tiebreak'],
    ['carla', 3, 3, 'tiebreak'],
    ['dario', 4, 1, 'tiebreak'],
    ['bruno', 5, 0, 'gameDiff'],
  ]);
  assert.equal(r.final, true);
});

test('5 pilots all at 2 wins: pairs left level on game difference go to head-to-head', () => {
  // anna and carla +1 (anna beat carla), elena 0, bruno and dario -1 (bruno beat dario).
  const matches = circleOfFive({ 'anna>bruno': 0, 'carla>dario': 0 });
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.deepEqual(brief(s), [
    ['anna', 1, 10, 'h2h'],
    ['carla', 2, 6, 'h2h'],
    ['elena', 3, 3, 'gameDiff'],
    ['bruno', 4, 1, 'h2h'],
    ['dario', 5, 0, 'h2h'],
  ]);
  assert.equal(s.final, true);
});

test('5 pilots: byes give nothing (provisional table after round 1)', () => {
  // Round 1: bruno-elena, carla-dario; anna rests.
  const matches = race(P5, [['bruno', 'elena', 0], ['carla', 'dario', 1]]);
  const s = computeGpStandings({ pilots: P5, matches, pointsTable: [10, 6, 3, 1, 0] });
  assert.deepEqual(brief(s), [
    ['bruno', 1, null, null],
    ['carla', 1, null, null],
    ['anna', 3, 3, 'gameDiff'],
    ['dario', 4, 1, 'gameDiff'],
    ['elena', 5, 0, 'gameDiff'],
  ]);
  assert.deepEqual(row(s, 'anna'), {
    pid: 'anna', position: 3, tied: false, points: 3, matchWins: 0, matchLosses: 0,
    gameWins: 0, gameLosses: 0, gameDiff: 0, played: 0, decidedBy: 'gameDiff',
  });
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
  assert.deepEqual(s.pendingTiebreaks, []);
});

// ---------------------------------------------------------------- provisional tables

test('provisional: a pair whose direct match is unplayed stays tied', () => {
  // Rounds 1 and 2 played: anna and bruno 2-0 in matches, carla and dario 0-2; they meet in round 3.
  const two = [['anna', 'dario', 0], ['bruno', 'carla', 1], ['anna', 'carla', 1], ['bruno', 'dario', 0]];
  const s = computeGpStandings({ pilots: P4, matches: race(P4, two), pointsTable: [10, 6, 3, 1] });
  assert.deepEqual(brief(s), [
    ['anna', 1, null, null],
    ['bruno', 1, null, null],
    ['carla', 3, null, null],
    ['dario', 3, null, null],
  ]);
  assert.ok(s.rows.every((r) => r.tied));
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
  assert.deepEqual(s.pendingTiebreaks, []);
  // Round 3 table B played: dario beats carla; anna-bruno still to play.
  const more = computeGpStandings({ pilots: P4, matches: race(P4, [...two, ['dario', 'carla', 1]]) });
  assert.deepEqual(brief(more), [
    ['anna', 1, null, null],
    ['bruno', 1, null, null],
    ['dario', 3, 3, 'wins'],
    ['carla', 4, 1, 'wins'],
  ]);
  assert.equal(more.complete, false);
});

test('provisional: before any result everybody shares 1st place and no sudden death is requested', () => {
  const s = computeGpStandings({ pilots: P4, matches: buildMatches(1, P4) });
  assert.ok(s.rows.every((r) => r.position === 1 && r.tied && r.points === null && r.played === 0));
  assert.deepEqual(s.rows.map((r) => r.pid), P4);
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
  assert.deepEqual(s.pendingTiebreaks, []);
});

test('complete requires a match for every pair: missing matches keep the table provisional', () => {
  const all = cyclic({ 'b>c': 1 });
  const withoutOne = all.filter((m) => !(m.p1 === 'carla' && m.p2 === 'dario'));
  const s = computeGpStandings({ pilots: P4, matches: withoutOne });
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
  const none = computeGpStandings({ pilots: ['anna', 'bruno'], matches: [] });
  assert.equal(none.complete, false);
  assert.equal(none.final, false);
  assert.deepEqual(brief(none), [['anna', 1, null, null], ['bruno', 1, null, null]]);
});

// ---------------------------------------------------------------- statuses and filters

const STATUS_OUTCOMES = [
  ['dario', 'anna', 1, 'reported'], ['dario', 'bruno', 0], ['dario', 'carla', 1],
  ['carla', 'anna', 0], ['carla', 'bruno', 1, 'disputed'], ['anna', 'bruno', 0],
];

test('onlyConfirmed false: reported results count, disputed ones wait to be settled', () => {
  const s = computeGpStandings({ pilots: P4, matches: race(P4, STATUS_OUTCOMES), onlyConfirmed: false });
  assert.deepEqual(brief(s), [
    ['dario', 1, 10, 'wins'],
    ['carla', 2, 6, 'h2h'],
    ['anna', 3, 3, 'h2h'],
    ['bruno', 4, 1, 'wins'],
  ]);
  assert.equal(row(s, 'dario').played, 3, 'the reported match counts');
  assert.equal(row(s, 'carla').played, 2, 'the disputed match does not');
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
  // Once settled (confirmed), the table is complete.
  const settled = race(P4, STATUS_OUTCOMES.map(([w, l, g, status]) => [w, l, g, status === 'disputed' ? 'confirmed' : status]));
  const after = computeGpStandings({ pilots: P4, matches: settled });
  assert.deepEqual(brief(after), [
    ['dario', 1, 10, 'wins'],
    ['carla', 2, 6, 'wins'],
    ['anna', 3, 3, 'wins'],
    ['bruno', 4, 1, 'wins'],
  ]);
  assert.equal(after.final, true);
});

test('onlyConfirmed true: only confirmed matches count and the table is provisional', () => {
  const s = computeGpStandings({ pilots: P4, matches: race(P4, STATUS_OUTCOMES), onlyConfirmed: true });
  assert.deepEqual(brief(s), [
    ['dario', 1, 10, 'wins'],
    ['carla', 2, 6, 'h2h'],
    ['anna', 3, 3, 'h2h'],
    ['bruno', 4, 1, 'wins'],
  ]);
  assert.equal(row(s, 'dario').played, 2);
  assert.equal(row(s, 'anna').played, 2);
  assert.equal(s.complete, false);
  assert.equal(s.final, false);
});

test('pending matches and invalid scores never count', () => {
  const matches = race(P4, [['anna', 'dario', 0], ['bruno', 'carla', 0]]);
  matches[2] = { ...matches[2], g1: 2, g2: 0, status: 'pending' }; // anna-carla: stale numbers, still pending
  matches[3] = { ...matches[3], g1: 2, g2: 2, status: 'confirmed' }; // bruno-dario: impossible score
  const s = computeGpStandings({ pilots: P4, matches });
  assert.equal(row(s, 'anna').matchWins, 1);
  assert.equal(row(s, 'anna').played, 1);
  assert.equal(row(s, 'bruno').played, 1);
  assert.equal(s.complete, false);
});

test('matches involving pilots outside the list are ignored', () => {
  const matches = [
    ...cyclic({ 'b>c': 1 }),
    { id: 'x', p1: 'anna', p2: 'elena', g1: 0, g2: 2, status: 'confirmed' },
    { id: 'y', p1: 'elena', p2: 'fabio', g1: 2, g2: 0, status: 'confirmed' },
    { id: 'z', p1: 'anna', p2: 'anna', g1: 2, g2: 0, status: 'confirmed' },
    null,
  ];
  const s = computeGpStandings({ pilots: P4, matches });
  assert.deepEqual(s.rows.map((r) => r.pid), ['carla', 'anna', 'bruno', 'dario']);
  assert.equal(row(s, 'anna').played, 3);
  assert.equal(s.complete, true);
  assert.equal(s.final, true);
});

// ---------------------------------------------------------------- points tables and misc

test('points: default table from the number of pilots, custom and short tables', () => {
  const matches = race(P4, [
    ['dario', 'anna', 1], ['dario', 'bruno', 0], ['dario', 'carla', 1],
    ['carla', 'anna', 0], ['carla', 'bruno', 1], ['anna', 'bruno', 0],
  ]);
  assert.deepEqual(computeGpStandings({ pilots: P4, matches }).rows.map((r) => r.points), [10, 6, 3, 1]);
  assert.deepEqual(
    computeGpStandings({ pilots: P4, matches, pointsTable: [25, 18, 15, 12] }).rows.map((r) => r.points),
    [25, 18, 15, 12]
  );
  assert.deepEqual(
    computeGpStandings({ pilots: P4, matches, pointsTable: [10, 6] }).rows.map((r) => r.points),
    [10, 6, 0, 0]
  );
  const five = circleOfFive({ 'anna>bruno': 0, 'anna>carla': 0, 'carla>dario': 0, 'elena>bruno': 0 });
  assert.deepEqual(computeGpStandings({ pilots: P5, matches: five }).rows.map((r) => r.points), [10, 6, 3, 1, 0]);
});

test('ties are listed in pilots order; duplicate pilots are ignored', () => {
  const s = computeGpStandings({ pilots: ['carla', 'anna', 'bruno', 'dario', 'anna'], matches: cyclic() });
  assert.deepEqual(s.rows.map((r) => r.pid), ['carla', 'anna', 'bruno', 'dario']);
  assert.deepEqual(s.pendingTiebreaks, [{ pids: ['anna', 'bruno', 'carla'], position: 1 }]);
});

test('degenerate inputs: no pilots, one pilot, missing arguments', () => {
  assert.deepEqual(computeGpStandings({ pilots: [], matches: [] }), {
    rows: [], complete: true, pendingTiebreaks: [], final: true,
  });
  const solo = computeGpStandings({ pilots: ['anna'], matches: [] });
  assert.deepEqual(brief(solo), [['anna', 1, 10, 'wins']]);
  assert.equal(solo.final, true);
  assert.deepEqual(computeGpStandings().rows, []);
});

test('never mutates its inputs', () => {
  const pilots = deepFreeze([...P4]);
  const matches = deepFreeze(cyclic());
  const tiebreaks = deepFreeze([{ pids: ['anna', 'bruno', 'carla'], order: ['carla', 'anna', 'bruno'] }]);
  const s = computeGpStandings({ pilots, matches, tiebreaks, pointsTable: deepFreeze([10, 6, 3, 1]) });
  assert.equal(s.final, true);
  s.rows[0].points = 99;
  assert.equal(computeGpStandings({ pilots, matches, tiebreaks }).rows[0].points, 10);
});
