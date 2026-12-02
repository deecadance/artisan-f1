// Tests for js/logic/scoring.js.
import { test, assert } from './harness.js';
import {
  DEFAULT_MATCH_POINTS,
  matchOutcome,
  matchPoints,
  computeGpResults,
  computeSeasonStandings,
} from '../js/logic/scoring.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** Picks some fields of an object, in order, as an array (short assertions). */
const pick = (obj, ...keys) => keys.map((k) => obj[k]);

/** A match as the API creates it at the start of the race. */
function match(gp, round, table, p1, p2, d1 = `${p1}_1`, d2 = `${p2}_1`) {
  return {
    id: `g${gp}-r${round}-${table}`,
    gp,
    round,
    table,
    p1,
    p2,
    d1,
    d2,
    g1: null,
    g2: null,
    status: 'pending',
    reports: {},
    adminResult: null,
    forfeit: null,
    confirmedAt: null,
    updatedAt: null,
    updatedBy: null,
  };
}
const scored = (m, g1, g2, status = 'confirmed') => ({ ...m, g1, g2, status });
const forfeited = (m, absent) => {
  const single = absent.length === 1;
  return {
    ...m,
    forfeit: absent,
    g1: single ? (absent[0] === m.p1 ? 0 : 2) : 0,
    g2: single ? (absent[0] === m.p2 ? 0 : 2) : 0,
    status: 'confirmed',
  };
};

// GP 1: four pilots, each driving a deck of another team.
const GP1 = deepFreeze({
  number: 1,
  status: 'racing',
  pilots: ['anna', 'bruno', 'carla', 'dario'],
  deckByPilot: { anna: 'bruno_1', bruno: 'carla_2', carla: 'dario_1', dario: 'anna_2' },
  penalties: [],
});
function gp1Matches() {
  const d = GP1.deckByPilot;
  const m = (round, table, p1, p2) => match(1, round, table, p1, p2, d[p1], d[p2]);
  return [
    scored(m(1, 'A', 'anna', 'bruno'), 2, 0),
    scored(m(1, 'B', 'carla', 'dario'), 2, 1),
    scored(m(2, 'A', 'anna', 'carla'), 1, 2),
    scored(m(2, 'B', 'bruno', 'dario'), 0, 2),
    scored(m(3, 'A', 'anna', 'dario'), 2, 1),
    scored(m(3, 'B', 'bruno', 'carla'), 2, 0),
  ];
}

// GP 2: anna drives her own deck; anna, bruno and dario finish level (6 points, +2): shared win.
const GP2 = deepFreeze({
  number: 2,
  status: 'racing',
  pilots: ['anna', 'bruno', 'carla', 'dario'],
  deckByPilot: { anna: 'anna_1', bruno: 'dario_2', carla: 'bruno_2', dario: 'carla_1' },
  penalties: [],
});
function gp2Matches() {
  const d = GP2.deckByPilot;
  const m = (round, table, p1, p2) => match(2, round, table, p1, p2, d[p1], d[p2]);
  return [
    scored(m(1, 'A', 'anna', 'bruno'), 2, 1),
    scored(m(1, 'B', 'carla', 'dario'), 0, 2),
    scored(m(2, 'A', 'anna', 'carla'), 2, 0),
    scored(m(2, 'B', 'bruno', 'dario'), 2, 1),
    scored(m(3, 'A', 'anna', 'dario'), 1, 2),
    scored(m(3, 'B', 'bruno', 'carla'), 2, 0),
  ];
}

/** An expected row of the GP pilots table. */
const row = (pid, deckId, points, matchWins, matchLosses, gameWins, gameLosses, position, extra = {}) => ({
  pid,
  deckId,
  deckOwnerId: deckId.slice(0, deckId.lastIndexOf('_')),
  points,
  matchWins,
  matchLosses,
  gameWins,
  gameLosses,
  byes: 0,
  forfeits: 0,
  position,
  tied: false,
  ...extra,
});

/** An expected row of the GP decks table. */
const deckRow = (deckId, pilotId, points, matchWins, matchLosses, gameWins, gameLosses) => ({
  deckId,
  ownerId: deckId.slice(0, deckId.lastIndexOf('_')),
  pilotId,
  points,
  matchWins,
  matchLosses,
  gameWins,
  gameLosses,
});

// ---------------------------------------------------------------------------------------------- one match

test('DEFAULT_MATCH_POINTS: 3, 2, 1, 0 and frozen', () => {
  assert.deepEqual(DEFAULT_MATCH_POINTS, [3, 2, 1, 0]);
  assert.ok(Object.isFrozen(DEFAULT_MATCH_POINTS));
});

test('matchOutcome: played results from both sides', () => {
  const m = match(1, 1, 'A', 'anna', 'bruno');
  const cases = [
    [2, 0, { win: true, gamesFor: 2, gamesAgainst: 0 }, { win: false, gamesFor: 0, gamesAgainst: 2 }],
    [2, 1, { win: true, gamesFor: 2, gamesAgainst: 1 }, { win: false, gamesFor: 1, gamesAgainst: 2 }],
    [1, 2, { win: false, gamesFor: 1, gamesAgainst: 2 }, { win: true, gamesFor: 2, gamesAgainst: 1 }],
    [0, 2, { win: false, gamesFor: 0, gamesAgainst: 2 }, { win: true, gamesFor: 2, gamesAgainst: 0 }],
  ];
  for (const [g1, g2, anna, bruno] of cases) {
    for (const status of ['confirmed', 'reported']) {
      const done = scored(m, g1, g2, status);
      const label = `${g1}-${g2} ${status}`;
      assert.deepEqual(matchOutcome(done, 'anna'), { played: true, ...anna, forfeit: false }, label);
      assert.deepEqual(matchOutcome(done, 'bruno'), { played: true, ...bruno, forfeit: false }, label);
    }
  }
});

test('matchOutcome: no result yet, disputed, invalid scores, other pilots → null', () => {
  const m = match(1, 1, 'A', 'anna', 'bruno');
  assert.equal(matchOutcome(m, 'anna'), null);
  assert.equal(matchOutcome(scored(m, 2, 0, 'disputed'), 'anna'), null);
  assert.equal(matchOutcome(scored(m, 2, 0, 'pending'), 'anna'), null);
  assert.equal(matchOutcome(scored(m, 2, 2), 'anna'), null);
  assert.equal(matchOutcome(scored(m, 3, 0), 'anna'), null);
  assert.equal(matchOutcome(scored(m, '2', '0'), 'anna'), null);
  assert.equal(matchOutcome(scored(m, 2, 0), 'carla'), null);
  assert.equal(matchOutcome(scored(m, 2, 0), undefined), null);
  assert.equal(matchOutcome(null, 'anna'), null);
  assert.equal(matchOutcome({ ...scored(m, 2, 0), p2: 'anna' }, 'anna'), null);
});

test('matchOutcome: forfeits (single and double) use the forfeit, not g1/g2', () => {
  const m = match(1, 1, 'A', 'anna', 'bruno');
  const lost = { played: false, win: false, gamesFor: 0, gamesAgainst: 2, forfeit: true };
  const single = forfeited(m, ['anna']);
  assert.deepEqual(matchOutcome(single, 'anna'), lost);
  assert.deepEqual(matchOutcome(single, 'bruno'), { played: false, win: true, gamesFor: 2, gamesAgainst: 0, forfeit: false });
  const double = forfeited(m, ['bruno', 'anna']);
  for (const pid of ['anna', 'bruno']) assert.deepEqual(matchOutcome(double, pid), lost);
  // A forfeit counts whatever the stored score or status says; names outside the match are ignored.
  assert.equal(matchOutcome({ ...m, forfeit: ['bruno'], g1: null, g2: null, status: 'pending' }, 'anna').win, true);
  assert.equal(matchOutcome({ ...m, forfeit: ['zeta'] }, 'anna'), null);
  assert.equal(matchOutcome({ ...scored(m, 1, 2), forfeit: ['zeta'] }, 'anna').win, false);
  assert.equal(matchOutcome({ ...scored(m, 1, 2), forfeit: [] }, 'anna').played, true);
});

test('matchPoints: 3/2/1/0 by result, forfeits 3/0 and 0/0, custom tables, null without result', () => {
  const m = match(1, 1, 'A', 'anna', 'bruno');
  assert.equal(matchPoints(scored(m, 2, 0), 'anna'), 3);
  assert.equal(matchPoints(scored(m, 2, 0), 'bruno'), 0);
  assert.equal(matchPoints(scored(m, 2, 1), 'anna'), 2);
  assert.equal(matchPoints(scored(m, 2, 1), 'bruno'), 1);
  assert.equal(matchPoints(scored(m, 1, 2, 'reported'), 'anna'), 1);
  assert.equal(matchPoints(scored(m, 0, 2), 'bruno'), 3);
  assert.equal(matchPoints(forfeited(m, ['bruno']), 'anna'), 3);
  assert.equal(matchPoints(forfeited(m, ['bruno']), 'bruno'), 0);
  assert.equal(matchPoints(forfeited(m, ['anna', 'bruno']), 'anna'), 0);
  assert.equal(matchPoints(forfeited(m, ['anna', 'bruno']), 'bruno'), 0);
  assert.equal(matchPoints(m, 'anna'), null);
  assert.equal(matchPoints(scored(m, 2, 0, 'disputed'), 'anna'), null);
  assert.equal(matchPoints(scored(m, 2, 0), 'carla'), null);
  const table = [5, 3, 2, 1];
  const scores = [[2, 0], [2, 1], [1, 2], [0, 2]];
  assert.deepEqual(scores.map(([a, b]) => matchPoints(scored(m, a, b), 'anna', table)), table);
  assert.equal(matchPoints(forfeited(m, ['anna']), 'anna', table), 1, 'a forfeit counts as a 0-2 loss');
  assert.equal(matchPoints(scored(m, 2, 0), 'anna', [1, 2, 3, 4]), 3, 'an invalid table falls back to 3, 2, 1, 0');
  assert.equal(matchPoints(scored(m, 2, 0), 'anna', '4-2-1-0'), 4);
});

// ---------------------------------------------------------------------------------------------- one GP

test('computeGpResults: the evening table, decks, teams and winners', () => {
  const res = computeGpResults({ gp: GP1, matches: deepFreeze(gp1Matches()), settings: {} });
  assert.deepEqual(res.pilots, [
    row('anna', 'bruno_1', 6, 2, 1, 5, 3, 1),
    row('dario', 'anna_2', 5, 1, 2, 4, 4, 2),
    row('carla', 'dario_1', 4, 2, 1, 4, 4, 3), // more match wins than dario, fewer points
    row('bruno', 'carla_2', 3, 1, 2, 2, 4, 4),
  ]);
  assert.deepEqual(res.decks, [
    deckRow('bruno_1', 'anna', 6, 2, 1, 5, 3),
    deckRow('anna_2', 'dario', 5, 1, 2, 4, 4),
    deckRow('dario_1', 'carla', 4, 2, 1, 4, 4),
    deckRow('carla_2', 'bruno', 3, 1, 2, 2, 4),
  ]);
  assert.deepEqual(res.teams, [
    { ownerId: 'bruno', points: 6, position: 1, tied: false },
    { ownerId: 'anna', points: 5, position: 2, tied: false },
    { ownerId: 'dario', points: 4, position: 3, tied: false },
    { ownerId: 'carla', points: 3, position: 4, tied: false },
  ]);
  assert.deepEqual(res.winners, ['anna']);
  assert.deepEqual(res.teamWinners, ['bruno']);
  assert.equal(res.complete, true);
  assert.equal(res.counted, 6);
  assert.equal(res.total, 6);
  assert.deepEqual(res.matchPoints, [3, 2, 1, 0]);
});

test('computeGpResults: equal points → game difference; still equal → shared (pilots and teams)', () => {
  const res = computeGpResults({ gp: GP2, matches: gp2Matches() });
  assert.deepEqual(res.pilots, [
    row('anna', 'anna_1', 6, 2, 1, 5, 3, 1, { tied: true }),
    row('bruno', 'dario_2', 6, 2, 1, 5, 3, 1, { tied: true }),
    row('dario', 'carla_1', 6, 2, 1, 5, 3, 1, { tied: true }),
    row('carla', 'bruno_2', 0, 0, 3, 0, 6, 4),
  ]);
  assert.deepEqual(res.winners, ['anna', 'bruno', 'dario']);
  assert.deepEqual(res.teams, [
    { ownerId: 'anna', points: 6, position: 1, tied: true },
    { ownerId: 'dario', points: 6, position: 1, tied: true },
    { ownerId: 'carla', points: 6, position: 1, tied: true },
    { ownerId: 'bruno', points: 0, position: 4, tied: false },
  ]);
  assert.deepEqual(res.teamWinners, ['anna', 'dario', 'carla']);
  // Same points, different game difference: the better difference wins.
  const d = { a: 'x_1', b: 'y_1', c: 'z_1', e: 'w_1' };
  const gp = { number: 3, pilots: ['a', 'b', 'c', 'e'], deckByPilot: d };
  const m = (round, table, p1, p2) => match(3, round, table, p1, p2, d[p1], d[p2]);
  const split = computeGpResults({
    gp,
    matches: [
      scored(m(1, 'A', 'a', 'b'), 2, 1),
      scored(m(1, 'B', 'c', 'e'), 2, 1),
      scored(m(2, 'A', 'a', 'c'), 1, 2),
      scored(m(2, 'B', 'b', 'e'), 2, 0),
      scored(m(3, 'A', 'a', 'e'), 2, 0),
      scored(m(3, 'B', 'b', 'c'), 1, 2),
    ],
  });
  // a: 2+1+3 = 6 (+2), c: 2+2+2 = 6 (+3), b: 1+3+1 = 5, e: 1+0+0 = 1.
  assert.deepEqual(split.pilots.map((r) => [r.pid, r.points, r.gameWins - r.gameLosses, r.position, r.tied]), [
    ['c', 6, 3, 1, false],
    ['a', 6, 2, 2, false],
    ['b', 5, 0, 3, false],
    ['e', 1, -5, 4, false],
  ]);
  assert.deepEqual(split.winners, ['c']);
  assert.deepEqual(split.teamWinners, ['z']);
});

test('computeGpResults: provisional table counts reported results, never disputed ones', () => {
  const [m1, m2, m3, m4, m5, m6] = gp1Matches();
  const matches = [
    m1,
    { ...m2, status: 'reported' },
    { ...m3, status: 'disputed' },
    { ...m4, status: 'pending', g1: null, g2: null },
    m5,
    m6,
  ];
  const live = computeGpResults({ gp: GP1, matches });
  assert.equal(live.counted, 4);
  assert.equal(live.total, 6);
  assert.equal(live.complete, false);
  // anna: 2-0 (3) + 2-1 (2), the disputed match with carla does not count.
  const anna = live.pilots.find((r) => r.pid === 'anna');
  assert.deepEqual(pick(anna, 'points', 'matchWins', 'matchLosses', 'gameWins', 'gameLosses'), [5, 2, 0, 4, 1]);
  const final = computeGpResults({ gp: GP1, matches, onlyConfirmed: true });
  assert.equal(final.counted, 3);
  assert.equal(final.complete, false);
  assert.equal(final.pilots.find((r) => r.pid === 'carla').points, 0, 'the reported 2-1 of carla does not count yet');
  // Every match confirmed: complete, in both modes.
  assert.equal(computeGpResults({ gp: GP1, matches: gp1Matches(), onlyConfirmed: true }).complete, true);
});

test('computeGpResults: forfeits count as 2-0 / 0-2 (double: 0-2 for both) in both modes', () => {
  const [m1, m2, m3, m4, m5, m6] = gp1Matches();
  const matches = [forfeited(m1, ['bruno']), forfeited(m2, ['carla', 'dario']), m3, m4, m5, m6];
  const fields = ['points', 'matchWins', 'matchLosses', 'gameWins', 'gameLosses', 'forfeits'];
  for (const onlyConfirmed of [false, true]) {
    const res = computeGpResults({ gp: GP1, matches, onlyConfirmed });
    assert.equal(res.complete, true);
    assert.equal(res.counted, 6);
    const by = Object.fromEntries(res.pilots.map((r) => [r.pid, pick(r, ...fields)]));
    // anna: forfeit win 3 + 1-2 (1) + 2-1 (2) = 6; bruno: forfeit 0 + 0-2 (0) + 2-0 (3) = 3.
    assert.deepEqual(by.anna, [6, 2, 1, 5, 3, 0]);
    assert.deepEqual(by.bruno, [3, 1, 2, 2, 4, 1]);
    // carla and dario both absent in round 1: 0 points and 0-2 each there.
    assert.deepEqual(by.carla, [2, 1, 2, 2, 5, 1]);
    assert.deepEqual(by.dario, [4, 1, 2, 3, 4, 1]);
  }
});

test('computeGpResults: every bye of gp.byes is a 2-0 win (5 pilots, 4 rounds)', () => {
  const pilots = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const deckByPilot = { p1: 'a_1', p2: 'b_1', p3: 'c_1', p4: 'd_1', p5: 'a_2' };
  const gp = { number: 1, pilots, deckByPilot, byes: { 1: 'p1', 2: 'p2', 3: 'p3', 4: 'p4' } };
  const m = (round, table, x, y) => match(1, round, table, x, y, deckByPilot[x], deckByPilot[y]);
  const matches = [
    scored(m(1, 'A', 'p2', 'p5'), 2, 0),
    scored(m(1, 'B', 'p3', 'p4'), 2, 1),
    scored(m(2, 'A', 'p1', 'p3'), 2, 0),
    scored(m(2, 'B', 'p4', 'p5'), 0, 2),
    scored(m(3, 'A', 'p2', 'p4'), 1, 2),
    scored(m(3, 'B', 'p1', 'p5'), 2, 1),
    m(4, 'A', 'p3', 'p5'),
    m(4, 'B', 'p1', 'p2'),
  ];
  const res = computeGpResults({ gp, matches });
  const byes = Object.fromEntries(res.pilots.map((r) => [r.pid, r.byes]));
  assert.deepEqual(byes, { p1: 1, p2: 1, p3: 1, p4: 1, p5: 0 });
  const points = Object.fromEntries(res.pilots.map((r) => [r.pid, r.points]));
  assert.deepEqual(points, { p1: 8, p2: 7, p3: 5, p4: 6, p5: 4 });
  const p1 = res.pilots.find((r) => r.pid === 'p1');
  assert.deepEqual([p1.matchWins, p1.matchLosses, p1.gameWins, p1.gameLosses], [3, 0, 6, 1]);
  assert.equal(res.counted, 6);
  assert.equal(res.complete, false);
  // Team a: decks a_1 (p1: 2-0, 2-1 and the bye, 8) and a_2 (p5: 0-2, 2-0, 1-2, 4).
  assert.deepEqual(res.teams[0], { ownerId: 'a', points: 12, position: 1, tied: false });
  assert.deepEqual(res.teamWinners, ['a']);
  // The bye of somebody who is not a pilot of the GP is ignored.
  const other = computeGpResults({ gp: { ...gp, byes: { 1: 'zeno' } }, matches });
  assert.ok(other.pilots.every((r) => r.byes === 0));
});

test('computeGpResults: a pilot driving their own deck scores for their team too', () => {
  const res = computeGpResults({ gp: GP2, matches: gp2Matches() });
  const anna = res.pilots.find((r) => r.pid === 'anna');
  assert.equal(anna.deckOwnerId, 'anna');
  assert.equal(res.teams.find((t) => t.ownerId === 'anna').points, anna.points);
  assert.deepEqual(res.decks.find((d) => d.deckId === 'anna_1').pilotId, 'anna');
});

test('computeGpResults: other GPs and unknown pilots ignored; pilots from deckByPilot or matches', () => {
  const others = [scored(match(2, 1, 'A', 'anna', 'bruno'), 0, 2), scored(match(1, 1, 'C', 'anna', 'zeta'), 0, 2)];
  const res = computeGpResults({ gp: GP1, matches: [...gp1Matches(), ...others] });
  assert.equal(res.total, 6);
  assert.deepEqual(res.pilots.map((r) => r.pid), ['anna', 'dario', 'carla', 'bruno']);
  const noPilots = computeGpResults({ gp: { ...GP1, pilots: [] }, matches: gp1Matches() });
  assert.deepEqual(noPilots.pilots.map((r) => r.pid), ['anna', 'dario', 'carla', 'bruno']);
  const fromMatches = computeGpResults({ gp: { number: 1 }, matches: gp1Matches() });
  assert.deepEqual(fromMatches.pilots.map((r) => [r.pid, r.deckId]), [
    ['anna', 'bruno_1'],
    ['dario', 'anna_2'],
    ['carla', 'dario_1'],
    ['bruno', 'carla_2'],
  ]);
  // Matches without a GP number count for the GP given.
  const unnumbered = gp1Matches().map(({ gp, ...rest }) => rest);
  assert.equal(computeGpResults({ gp: GP1, matches: unnumbered }).counted, 6);
});

test('computeGpResults: no result yet → no winners; empty GP; owners from the decks', () => {
  const pending = gp1Matches().map((m) => ({ ...m, g1: null, g2: null, status: 'pending' }));
  const res = computeGpResults({ gp: GP1, matches: pending });
  assert.deepEqual(res.winners, []);
  assert.deepEqual(res.teamWinners, []);
  assert.equal(res.counted, 0);
  assert.equal(res.complete, false);
  assert.ok(res.pilots.every((r) => r.points === 0 && r.position === 1 && r.tied));
  assert.deepEqual(computeGpResults({}), {
    pilots: [],
    decks: [],
    teams: [],
    winners: [],
    teamWinners: [],
    complete: false,
    counted: 0,
    total: 0,
    matchPoints: [3, 2, 1, 0],
  });
  const owned = computeGpResults({ gp: GP1, matches: gp1Matches(), decks: [{ id: 'bruno_1', ownerId: 'm_bruno' }] });
  assert.equal(owned.pilots[0].deckOwnerId, 'm_bruno');
  assert.deepEqual(owned.teamWinners, ['m_bruno']);
});

test('computeGpResults: custom match points from the settings; inputs never mutated', () => {
  const matches = deepFreeze(gp1Matches());
  const res = computeGpResults({ gp: GP1, matches, settings: { matchPoints: [4, 3, 1, 0] } });
  // anna: 2-0 (4) + 1-2 (1) + 2-1 (3) = 8.
  assert.equal(res.pilots[0].pid, 'anna');
  assert.equal(res.pilots[0].points, 8);
  assert.deepEqual(res.matchPoints, [4, 3, 1, 0]);
  const fallback = computeGpResults({ gp: GP1, matches, settings: { matchPoints: [1, 2, 3, 4] } });
  assert.deepEqual(fallback.matchPoints, [3, 2, 1, 0]);
  assert.equal(fallback.pilots[0].points, 6);
});

// ---------------------------------------------------------------------------------------------- season

const PARTICIPANTS = deepFreeze(
  ['anna', 'bruno', 'carla', 'dario'].map((id) => ({ id, displayName: id, isConstructor: true, active: true }))
);
const DECKS = deepFreeze(
  ['anna', 'bruno', 'carla', 'dario'].flatMap((o) => [1, 2].map((slot) => ({ id: `${o}_${slot}`, ownerId: o, slot })))
);
const RECORD = ['points', 'gpWins', 'matchWins', 'matchLosses', 'gameWins', 'gameLosses'];

/** A completed GP with the final computed from its matches. */
function completed(gp, matches, penalties = []) {
  const { complete, counted, total, ...final } = computeGpResults({ gp, matches, onlyConfirmed: true });
  assert.ok(complete && counted === total);
  return { ...gp, status: 'completed', final, penalties };
}

test('computeSeasonStandings: drivers, constructors and decks over two GPs', () => {
  const gps = deepFreeze([completed(GP1, gp1Matches()), completed(GP2, gp2Matches())]);
  const season = computeSeasonStandings({ settings: { gpCount: 2 }, participants: PARTICIPANTS, decks: DECKS, gps });
  assert.deepEqual(season.completedGps, [1, 2]);
  assert.equal(season.finished, true);
  assert.deepEqual(season.drivers.map((d) => pick(d, 'pid', 'position', 'tied', ...RECORD)), [
    ['anna', 1, false, 12, 2, 4, 2, 10, 6],
    ['dario', 2, false, 11, 1, 3, 3, 9, 7],
    ['bruno', 3, false, 9, 1, 3, 3, 7, 7],
    ['carla', 4, false, 4, 0, 2, 4, 4, 10],
  ]);
  assert.deepEqual(season.drivers[0].perGp, {
    1: { points: 6, rawPoints: 6, deckId: 'bruno_1', deckOwnerId: 'bruno', penalized: false, position: 1 },
    2: { points: 6, rawPoints: 6, deckId: 'anna_1', deckOwnerId: 'anna', penalized: false, position: 1 },
  });
  assert.deepEqual(season.constructors.map((c) => pick(c, 'pid', 'position', 'tied', ...RECORD)), [
    ['anna', 1, false, 11, 1, 3, 3, 9, 7],
    ['dario', 2, false, 10, 1, 4, 2, 9, 7],
    ['carla', 3, false, 9, 1, 3, 3, 7, 7],
    ['bruno', 4, false, 6, 1, 2, 4, 5, 9],
  ]);
  // anna drove her own deck in GP 2: 6 points in both championships.
  assert.deepEqual(season.constructors[0].perGp, {
    1: { points: 5, rawPoints: 5, penalized: false, decks: [{ deckId: 'anna_2', pilotId: 'dario', points: 5 }] },
    2: { points: 6, rawPoints: 6, penalized: false, decks: [{ deckId: 'anna_1', pilotId: 'anna', points: 6 }] },
  });
  assert.deepEqual(season.decks.anna_1, {
    ownerId: 'anna',
    points: 6,
    matchWins: 2,
    matchLosses: 1,
    gameWins: 5,
    gameLosses: 3,
    perGp: { 2: { pilotId: 'anna', points: 6 } },
  });
  assert.deepEqual(season.decks.bruno_1.perGp, { 1: { pilotId: 'anna', points: 6 } });
  assert.deepEqual(Object.keys(season.decks).sort(), DECKS.map((d) => d.id).sort());
  assert.deepEqual(season.champions, { drivers: ['anna'], constructors: ['anna'] });
});

test('computeSeasonStandings: penalty → 0 points in that GP in both championships, no GP win; others keep theirs', () => {
  const gps = [
    completed(GP1, gp1Matches(), [{ pid: 'anna', reason: 'accordo sul risultato', by: 'org', at: 1 }]),
    completed(GP2, gp2Matches()),
  ];
  const season = computeSeasonStandings({ settings: { gpCount: 4 }, participants: PARTICIPANTS, decks: DECKS, gps });
  const anna = season.drivers.find((d) => d.pid === 'anna');
  assert.equal(anna.points, 6);
  assert.equal(anna.gpWins, 1, 'GP 1 does not count for her GP wins');
  assert.equal(anna.matchWins, 4, 'match wins still count');
  assert.deepEqual(anna.perGp[1], {
    points: 0,
    rawPoints: 6,
    deckId: 'bruno_1',
    deckOwnerId: 'bruno',
    penalized: true,
    position: 1,
  });
  assert.deepEqual(season.drivers.map((d) => [d.pid, d.points]), [['dario', 11], ['bruno', 9], ['anna', 6], ['carla', 4]]);
  assert.equal(season.drivers.find((d) => d.pid === 'dario').gpWins, 1, 'nobody else inherits the GP 1 win');
  // Constructors: anna's deck anna_2 (driven by dario) gives her 0 in GP 1; bruno keeps bruno_1 driven by anna.
  const ctor = Object.fromEntries(season.constructors.map((c) => [c.pid, c]));
  assert.deepEqual(ctor.anna.perGp[1], {
    points: 0,
    rawPoints: 5,
    penalized: true,
    decks: [{ deckId: 'anna_2', pilotId: 'dario', points: 5 }],
  });
  assert.equal(ctor.anna.points, 6);
  assert.equal(ctor.bruno.points, 6);
  // anna and bruno: 6 points and 1 GP win each, anna's decks won more matches (3 to 2).
  assert.deepEqual(season.constructors.map((c) => pick(c, 'pid', 'position', 'points')), [
    ['dario', 1, 10],
    ['carla', 2, 9],
    ['anna', 3, 6],
    ['bruno', 4, 6],
  ]);
  assert.equal(season.decks.anna_2.points, 5, 'deck records ignore penalties');
  assert.equal(season.finished, false);
  assert.deepEqual(season.champions, { drivers: [], constructors: [] });
});

test('computeSeasonStandings: a penalized participant who did not race that GP still gets a penalized GP', () => {
  const gps = [completed(GP1, gp1Matches(), [{ pid: 'elena', reason: 'x', by: 'org', at: 1 }])];
  const participants = [...PARTICIPANTS, { id: 'elena', isConstructor: true, active: true }];
  const season = computeSeasonStandings({ participants, decks: DECKS, gps });
  const elena = season.drivers.find((d) => d.pid === 'elena');
  assert.deepEqual(elena.perGp, {
    1: { points: 0, rawPoints: 0, deckId: null, deckOwnerId: null, penalized: true, position: null },
  });
  const ctor = season.constructors.find((c) => c.pid === 'elena');
  assert.deepEqual(ctor.perGp, { 1: { points: 0, rawPoints: 0, penalized: true, decks: [] } });
});

/**
 * A completed GP with a hand-made final: rows [pid, deckId, points, matchWins, matchLosses, gameWins, gameLosses]
 * (decks follow the pilots; position 1 for the winners, 2 for the others).
 */
function handGp(number, rows, { winners = [], teamWinners = [], penalties = [] } = {}) {
  const pilots = rows.map(([pid, deckId, points, matchWins, matchLosses, gameWins, gameLosses]) => ({
    pid,
    deckId,
    deckOwnerId: deckId.slice(0, deckId.lastIndexOf('_')),
    points,
    matchWins,
    matchLosses,
    gameWins,
    gameLosses,
    byes: 0,
    forfeits: 0,
    position: winners.includes(pid) ? 1 : 2,
    tied: false,
  }));
  const decks = pilots.map((p) =>
    deckRow(p.deckId, p.pid, p.points, p.matchWins, p.matchLosses, p.gameWins, p.gameLosses)
  );
  return {
    number,
    status: 'completed',
    pilots: pilots.map((p) => p.pid),
    deckByPilot: Object.fromEntries(pilots.map((p) => [p.pid, p.deckId])),
    penalties,
    final: { matchPoints: [3, 2, 1, 0], pilots, decks, teams: [], winners, teamWinners },
  };
}

test('computeSeasonStandings: tiebreaks points → GP wins → match wins → game difference → shared', () => {
  const people = ['a', 'b', 'c'].map((id) => ({ id, isConstructor: false, active: true }));
  const order = (gps) =>
    computeSeasonStandings({ participants: people, gps }).drivers.map((d) => [d.pid, d.position, d.tied]);
  // Points.
  const points = [handGp(1, [['b', 'x_1', 9, 3, 0, 6, 0], ['a', 'y_1', 6, 2, 1, 4, 2], ['c', 'z_1', 0, 0, 3, 0, 6]])];
  assert.deepEqual(order(points), [['b', 1, false], ['a', 2, false], ['c', 3, false]]);
  // GP wins (a and b 9 points each; a won GP 1, c won GP 2 with 7).
  const wins = [
    handGp(1, [['b', 'x_1', 3, 1, 2, 2, 4], ['a', 'y_1', 6, 2, 1, 4, 3]], { winners: ['a'] }),
    handGp(2, [['b', 'x_1', 6, 2, 1, 5, 3], ['a', 'y_1', 3, 1, 2, 3, 4], ['c', 'z_1', 7, 3, 0, 6, 1]], { winners: ['c'] }),
  ];
  assert.deepEqual(order(wins), [['a', 1, false], ['b', 2, false], ['c', 3, false]]);
  // Match wins (equal points and GP wins).
  const c7 = ['c', 'z_1', 7, 3, 0, 6, 1];
  const matchWins = [handGp(1, [['b', 'x_1', 6, 2, 2, 5, 5], ['a', 'y_1', 6, 3, 1, 6, 6], c7], { winners: ['c'] })];
  assert.deepEqual(order(matchWins), [['c', 1, false], ['a', 2, false], ['b', 3, false]]);
  // Game difference (equal points, GP wins and match wins).
  const games = [handGp(1, [['b', 'x_1', 6, 2, 1, 5, 4], ['a', 'y_1', 6, 2, 1, 5, 2], c7], { winners: ['c'] })];
  assert.deepEqual(order(games), [['c', 1, false], ['a', 2, false], ['b', 3, false]]);
  // Everything equal: shared position, the next one skips.
  const level = [['b', 'x_1', 6, 2, 1, 5, 3], ['a', 'y_1', 6, 2, 1, 5, 3], ['c', 'z_1', 2, 1, 2, 3, 5]];
  const shared = [handGp(1, level, { winners: ['a', 'b'] })];
  assert.deepEqual(order(shared), [['a', 1, true], ['b', 1, true], ['c', 3, false]]);
  const finished = computeSeasonStandings({ settings: { gpCount: 1 }, participants: people, gps: shared });
  assert.deepEqual(finished.champions.drivers, ['a', 'b']);
});

test('computeSeasonStandings: constructors tiebreaks use their decks (GP wins, match wins, game difference)', () => {
  const people = ['x', 'y', 'z'].map((id) => ({ id, isConstructor: true, active: true }));
  const order = (gps) =>
    computeSeasonStandings({ participants: people, gps }).constructors.map((c) => [c.pid, c.position, c.tied]);
  // x and y: 6 points each; y's team won GP 1.
  const gpWins = [
    handGp(1, [['p', 'x_1', 6, 2, 1, 5, 3], ['q', 'y_1', 3, 1, 2, 3, 4], ['r', 'y_2', 3, 1, 2, 2, 4]], {
      teamWinners: ['y'],
    }),
  ];
  assert.deepEqual(order(gpWins).slice(0, 2), [['y', 1, false], ['x', 2, false]]);
  // Same points, no GP wins: match wins of the decks, then their game difference.
  const mw = [handGp(1, [['p', 'x_1', 6, 3, 1, 6, 4], ['q', 'y_1', 3, 1, 2, 3, 4], ['r', 'y_2', 3, 1, 1, 3, 2]])];
  assert.deepEqual(order(mw).slice(0, 2), [['x', 1, false], ['y', 2, false]]);
  const gd = [handGp(1, [['p', 'x_1', 6, 2, 2, 5, 5], ['q', 'y_1', 3, 1, 1, 3, 2], ['r', 'y_2', 3, 1, 1, 3, 2]])];
  assert.deepEqual(order(gd).slice(0, 2), [['y', 1, false], ['x', 2, false]]);
  const shared = [handGp(1, [['p', 'x_1', 6, 2, 2, 5, 5], ['q', 'y_1', 3, 1, 1, 3, 3], ['r', 'y_2', 3, 1, 1, 2, 2]])];
  assert.deepEqual(order(shared), [['x', 1, true], ['y', 1, true], ['z', 3, false]]);
});

test('computeSeasonStandings: who is listed among drivers and constructors', () => {
  const participants = [
    { id: 'anna', isConstructor: true, active: true },
    { id: 'elena', isConstructor: false, active: true },
    { id: 'fabio', isConstructor: false, active: false },
    { id: 'gino', isConstructor: true, active: false },
    { id: 'ugo', isConstructor: false, active: false },
  ];
  const rows = [['anna', 'zoe_1', 6, 2, 1, 5, 3], ['piero', 'elena_1', 3, 1, 2, 3, 4], ['ugo', 'anna_1', 3, 1, 2, 2, 4]];
  const gps = [
    handGp(1, rows, { winners: ['anna'] }),
    { number: 2, status: 'racing', final: null },
    { number: 3, status: 'completed', final: null },
  ];
  const season = computeSeasonStandings({ participants, decks: [{ id: 'gino_1', ownerId: 'gino' }], gps });
  assert.deepEqual(season.completedGps, [1]);
  // Drivers: active participants plus anyone with a result (ugo is inactive but raced, piero is not a participant).
  assert.deepEqual(season.drivers.map((d) => d.pid).sort(), ['anna', 'elena', 'piero', 'ugo']);
  // Constructors: the constructor role (also inactive) plus the owners of decks that raced.
  assert.deepEqual(season.constructors.map((c) => c.pid).sort(), ['anna', 'elena', 'gino', 'zoe']);
  assert.deepEqual(season.decks.gino_1, {
    ownerId: 'gino',
    points: 0,
    matchWins: 0,
    matchLosses: 0,
    gameWins: 0,
    gameLosses: 0,
    perGp: {},
  });
  assert.deepEqual(season.decks.zoe_1.perGp, { 1: { pilotId: 'anna', points: 6 } });
  assert.deepEqual(computeSeasonStandings({}), {
    completedGps: [],
    finished: false,
    drivers: [],
    constructors: [],
    decks: {},
    champions: { drivers: [], constructors: [] },
  });
});

test('computeSeasonStandings: finals without winners or decks rows still work; later duplicates win', () => {
  const gp = handGp(1, [['a', 'x_1', 6, 2, 1, 5, 3], ['b', 'y_1', 3, 1, 2, 3, 5]], { winners: ['a'] });
  const bare = { ...gp, final: { pilots: gp.final.pilots, teams: [{ ownerId: 'x', position: 1 }] } };
  const season = computeSeasonStandings({ gps: [bare] });
  assert.equal(season.drivers.find((d) => d.pid === 'a').gpWins, 1, 'winners from the positions');
  assert.equal(season.constructors.find((c) => c.pid === 'x').gpWins, 1, 'team winners from final.teams');
  assert.equal(season.constructors.find((c) => c.pid === 'x').points, 6, 'decks from the pilot rows');
  const later = { ...bare, final: { ...bare.final, pilots: [{ ...bare.final.pilots[0], points: 1 }] } };
  const replaced = computeSeasonStandings({ gps: [bare, later] });
  assert.equal(replaced.drivers.find((d) => d.pid === 'a').points, 1);
});
