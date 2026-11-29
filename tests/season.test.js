// Tests for js/logic/season.js (drivers' and constructors' championships).
import { test, assert } from './harness.js';
import { computeSeason } from '../js/logic/season.js';
import { newGpDoc } from '../js/logic/phases.js';
import { pointsTableFor } from '../js/logic/settings.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

function participant(id, displayName, extra = {}) {
  return {
    id, uid: id, displayName, isConstructor: true, active: true, managed: false, joinedAt: 1, joinedGp: 1, ...extra,
  };
}

// Anna, Bruno, Carla, Dario are pilots and constructors; Elena only pilots (joined from GP 2).
const PARTICIPANTS = [
  participant('anna', 'Anna'),
  participant('bruno', 'Bruno'),
  participant('carla', 'Carla'),
  participant('dario', 'Dario'),
  participant('elena', 'Elena', { isConstructor: false, joinedGp: 2 }),
];

const DECKS = ['anna', 'bruno', 'carla', 'dario'].flatMap((owner) =>
  [1, 2].map((slot) => ({
    id: `${owner}_${slot}`,
    ownerId: owner,
    slot,
    name: `${owner} ${slot}`,
    active: true,
    createdAt: 1,
    submissions: { '1': { fingerprint: 'ab', at: 1, changes: null, mainCount: 60, sideCount: 15, by: owner } },
  }))
);

/**
 * A completed GP. `finishing` = [[pid, deckId], ...] from first to last; points from pointsTableFor(n).
 * Options: penalties (pids), status, pointsTable.
 */
function completedGp(number, finishing, { penalties = [], status = 'completed', pointsTable } = {}) {
  const table = pointsTable || pointsTableFor(finishing.length);
  return {
    ...newGpDoc(number),
    status,
    pilots: finishing.map(([pid]) => pid),
    deckByPilot: Object.fromEntries(finishing),
    penalties: penalties.map((pid) => ({ pid, reason: 'Accordo sul risultato', by: 'anna', at: 5 })),
    final: {
      pointsTable: table,
      rows: finishing.map(([pid, deckId], i) => ({
        pid,
        position: i + 1,
        points: table[i] ?? 0,
        deckId,
        deckOwnerId: deckId.slice(0, deckId.lastIndexOf('_')),
        matchWins: 0,
        matchLosses: 0,
        gameWins: 0,
        gameLosses: 0,
      })),
    },
    startedAt: 1000 * number,
    completedAt: 1000 * number + 500,
  };
}

/** [pid, position, points] per standings row. */
function table(rows) {
  return rows.map((r) => [r.pid, r.position, r.points]);
}

function find(rows, pid) {
  return rows.find((r) => r.pid === pid);
}

// GP 1: Anna wins with Bruno's deck (the rulebook example, Luca/Marco).
const GP1 = completedGp(1, [
  ['anna', 'bruno_1'],
  ['carla', 'anna_2'],
  ['dario', 'dario_1'],
  ['bruno', 'carla_1'],
]);
// GP 2, five pilots (10-6-3-1-0): Elena wins with Anna's deck, Anna is second with her own other deck.
const GP2 = completedGp(2, [
  ['elena', 'anna_1'],
  ['anna', 'anna_2'],
  ['bruno', 'dario_2'],
  ['carla', 'bruno_2'],
  ['dario', 'carla_2'],
]);
const GP3 = completedGp(3, [
  ['bruno', 'carla_1'],
  ['dario', 'bruno_1'],
  ['elena', 'dario_1'],
  ['anna', 'carla_2'],
  ['carla', 'anna_1'],
]);
const GP4 = completedGp(4, [
  ['anna', 'dario_2'],
  ['bruno', 'anna_1'],
  ['carla', 'bruno_2'],
  ['elena', 'carla_1'],
  ['dario', 'anna_2'],
]);

test('rulebook example: the pilot scores drivers points, the deck owner the same constructors points', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1] });
  assert.deepEqual(table(s.drivers), [
    ['anna', 1, 10],
    ['carla', 2, 6],
    ['dario', 3, 3],
    ['bruno', 4, 1],
    ['elena', 5, 0],
  ]);
  assert.deepEqual(table(s.constructors), [
    ['bruno', 1, 10],
    ['anna', 2, 6],
    ['dario', 3, 3],
    ['carla', 4, 1],
  ]);
  assert.deepEqual(find(s.drivers, 'anna').perGp, {
    1: { position: 1, points: 10, rawPoints: 10, deckId: 'bruno_1', deckOwnerId: 'bruno', penalized: false },
  });
  assert.deepEqual(find(s.constructors, 'bruno').perGp, {
    1: { points: 10, penalized: false, decks: [{ deckId: 'bruno_1', pilotId: 'anna', position: 1, points: 10 }] },
  });
  assert.equal(find(s.drivers, 'anna').wins, 1);
  assert.equal(find(s.constructors, 'bruno').wins, 1);
  assert.equal(find(s.constructors, 'anna').seconds, 1);
  assert.deepEqual(s.completedGps, [1]);
  assert.equal(s.lastGp, 1);
  assert.equal(s.finished, false);
  assert.deepEqual(s.champions, { drivers: [], constructors: [] });
});

test('own deck scores in both championships; two decks of a constructor can score 16 in a GP', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2] });
  assert.deepEqual(table(s.drivers), [
    ['anna', 1, 16],
    ['elena', 2, 10],
    ['carla', 3, 7],
    ['bruno', 4, 4],
    ['dario', 5, 3],
  ]);
  assert.deepEqual(table(s.constructors), [
    ['anna', 1, 22],
    ['bruno', 2, 11],
    ['dario', 3, 6],
    ['carla', 4, 1],
  ]);
  const anna = find(s.constructors, 'anna');
  assert.deepEqual(anna.perGp[2], {
    points: 16,
    penalized: false,
    decks: [
      { deckId: 'anna_1', pilotId: 'elena', position: 1, points: 10 },
      { deckId: 'anna_2', pilotId: 'anna', position: 2, points: 6 },
    ],
  });
  assert.equal(anna.wins, 1);
  assert.equal(anna.seconds, 2);
  assert.equal(anna.lastGpBest, 1);
  // Anna drove her own anna_2 in GP 2: +6 drivers and +6 constructors.
  assert.equal(find(s.drivers, 'anna').perGp[2].deckOwnerId, 'anna');
  assert.equal(find(s.drivers, 'anna').perGp[2].points, 6);
  assert.equal(find(s.drivers, 'anna').lastGpPosition, 2);
  assert.deepEqual(find(s.drivers, 'carla').perGp[2], {
    position: 4, points: 1, rawPoints: 1, deckId: 'bruno_2', deckOwnerId: 'bruno', penalized: false,
  });
  // A deck nobody picked in a GP scores nothing there.
  assert.deepEqual(find(s.constructors, 'carla').perGp, {
    1: { points: 1, penalized: false, decks: [{ deckId: 'carla_1', pilotId: 'bruno', position: 4, points: 1 }] },
    2: { points: 0, penalized: false, decks: [{ deckId: 'carla_2', pilotId: 'dario', position: 5, points: 0 }] },
  });
});

test('pilot-only participants appear only among drivers', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2] });
  const elena = find(s.drivers, 'elena');
  assert.deepEqual(
    { points: elena.points, wins: elena.wins, seconds: elena.seconds, lastGpPosition: elena.lastGpPosition },
    { points: 10, wins: 1, seconds: 0, lastGpPosition: 1 }
  );
  assert.deepEqual(Object.keys(elena.perGp), ['2']);
  assert.equal(find(s.constructors, 'elena'), undefined);
  assert.deepEqual(s.constructors.map((c) => c.pid).sort(), ['anna', 'bruno', 'carla', 'dario']);
});

test('decks map: raw points per deck and per GP, every known deck listed', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2] });
  assert.deepEqual(Object.keys(s.decks).sort(), DECKS.map((d) => d.id).sort());
  assert.deepEqual(s.decks.anna_2, {
    points: 12,
    perGp: { 1: { pilotId: 'carla', position: 2, points: 6 }, 2: { pilotId: 'anna', position: 2, points: 6 } },
  });
  assert.deepEqual(s.decks.anna_1, { points: 10, perGp: { 2: { pilotId: 'elena', position: 1, points: 10 } } });
  assert.deepEqual(s.decks.carla_2, { points: 0, perGp: { 2: { pilotId: 'dario', position: 5, points: 0 } } });
  const fresh = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [] });
  assert.deepEqual(fresh.decks.dario_2, { points: 0, perGp: {} });
});

test('full season: champions once the last GP is completed; drivers and constructors totals match', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP3, GP1, GP4, GP2] });
  assert.deepEqual(s.completedGps, [1, 2, 3, 4]);
  assert.equal(s.lastGp, 4);
  assert.equal(s.finished, true);
  assert.deepEqual(table(s.drivers), [
    ['anna', 1, 27],
    ['bruno', 2, 20],
    ['elena', 3, 14],
    ['carla', 4, 10],
    ['dario', 5, 9],
  ]);
  assert.deepEqual(table(s.constructors), [
    ['anna', 1, 28],
    ['bruno', 2, 20],
    ['dario', 3, 19],
    ['carla', 4, 13],
  ]);
  const sum = (rows) => rows.reduce((total, r) => total + r.points, 0);
  assert.equal(sum(s.drivers), 80);
  assert.equal(sum(s.constructors), 80);
  assert.deepEqual(s.champions, { drivers: ['anna'], constructors: ['anna'] });
  const anna = find(s.drivers, 'anna');
  assert.deepEqual([anna.wins, anna.seconds, anna.lastGpPosition], [2, 1, 1]);
  assert.ok(s.drivers.every((r) => r.tied === false));
});

test('champions stay empty until settings.gpCount GPs are completed', () => {
  const three = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2, GP3] });
  assert.equal(three.finished, false);
  assert.deepEqual(three.champions, { drivers: [], constructors: [] });
  const short = computeSeason({
    settings: { gpCount: 3 }, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2, GP3],
  });
  assert.equal(short.finished, true);
  assert.deepEqual(short.champions, { drivers: ['anna'], constructors: ['anna'] });
  assert.deepEqual(table(short.drivers).slice(0, 2), [['anna', 1, 17], ['bruno', 2, 14]]);
  const asString = computeSeason({
    settings: { gpCount: '2' }, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, GP2],
  });
  assert.equal(asString.finished, true);
});

test('only completed GPs with a final count', () => {
  const racing = { ...completedGp(3, [['anna', 'carla_1'], ['bruno', 'dario_1']]), status: 'racing' };
  const noFinal = { ...completedGp(4, [['anna', 'carla_1'], ['bruno', 'dario_1']]), final: null };
  const development = newGpDoc(5);
  const s = computeSeason({
    settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1, racing, noFinal, development, null],
  });
  assert.deepEqual(s.completedGps, [1]);
  assert.equal(s.lastGp, 1);
  assert.equal(find(s.drivers, 'anna').points, 10);
});

test('drivers tiebreak: equal points → more GP wins', () => {
  const gps = [
    completedGp(1, [['anna', 'anna_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1'], ['dario', 'dario_1']]),
    completedGp(2, [['carla', 'anna_2'], ['dario', 'bruno_2'], ['bruno', 'carla_2'], ['anna', 'dario_2']]),
    completedGp(3, [['dario', 'anna_1'], ['carla', 'bruno_1'], ['bruno', 'carla_1'], ['anna', 'dario_1']]),
  ];
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS.slice(0, 4), decks: DECKS, gps });
  assert.deepEqual(table(s.drivers), [
    ['carla', 1, 19],
    ['dario', 2, 17],
    ['anna', 3, 12],
    ['bruno', 4, 12],
  ]);
  assert.equal(find(s.drivers, 'anna').wins, 1);
  assert.equal(find(s.drivers, 'bruno').wins, 0);
  assert.equal(find(s.drivers, 'bruno').lastGpPosition, 3, 'bruno placed better in the last GP but has no win');
});

test('drivers tiebreak: equal points and wins → second places, then placement in the last GP', () => {
  const gps = [
    completedGp(1, [
      ['carla', 'anna_1'], ['anna', 'bruno_1'], ['bruno', 'carla_1'], ['dario', 'dario_1'], ['elena', 'anna_2'],
    ]),
    completedGp(2, [
      ['dario', 'bruno_2'], ['elena', 'carla_2'], ['bruno', 'dario_2'], ['carla', 'anna_2'], ['anna', 'anna_1'],
    ]),
  ];
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps });
  assert.deepEqual(table(s.drivers), [
    ['dario', 1, 11],
    ['carla', 2, 11],
    ['elena', 3, 6],
    ['anna', 4, 6],
    ['bruno', 5, 6],
  ]);
  const pick = (pid) => {
    const r = find(s.drivers, pid);
    return [r.wins, r.seconds, r.lastGpPosition];
  };
  assert.deepEqual(pick('dario'), [1, 0, 1]);
  assert.deepEqual(pick('carla'), [1, 0, 4]);
  assert.deepEqual(pick('elena'), [0, 1, 2]);
  assert.deepEqual(pick('anna'), [0, 1, 5]);
  assert.deepEqual(pick('bruno'), [0, 0, 3]);
  assert.ok(s.drivers.every((r) => !r.tied));
});

test('full tie after every criterion: shared position and shared titles', () => {
  const gps = [
    completedGp(1, [['anna', 'anna_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1'], ['dario', 'dario_1']]),
    completedGp(2, [['bruno', 'bruno_2'], ['anna', 'anna_2'], ['carla', 'carla_2'], ['dario', 'dario_2']]),
    completedGp(3, [['carla', 'carla_1'], ['dario', 'dario_1'], ['anna', 'anna_1'], ['bruno', 'bruno_1']], {
      penalties: ['anna', 'bruno'],
    }),
  ];
  const participants = PARTICIPANTS.slice(0, 4);
  const s = computeSeason({ settings: { gpCount: 3 }, participants, decks: DECKS, gps });
  assert.deepEqual(table(s.drivers), [
    ['anna', 1, 16],
    ['bruno', 1, 16],
    ['carla', 3, 16],
    ['dario', 4, 8],
  ]);
  assert.deepEqual(s.drivers.map((r) => r.tied), [true, true, false, false]);
  assert.deepEqual([find(s.drivers, 'carla').wins, find(s.drivers, 'carla').seconds], [1, 0]);
  assert.equal(find(s.drivers, 'anna').lastGpPosition, null);
  assert.deepEqual(table(s.constructors), [
    ['anna', 1, 16],
    ['bruno', 1, 16],
    ['carla', 3, 16],
    ['dario', 4, 8],
  ]);
  assert.deepEqual(s.champions, { drivers: ['anna', 'bruno'], constructors: ['anna', 'bruno'] });
  const notYet = computeSeason({ settings: {}, participants, decks: DECKS, gps });
  assert.deepEqual(notYet.champions, { drivers: [], constructors: [] });
});

test('constructors tiebreak: GP wins and seconds of their decks, then best deck in the last GP', () => {
  const gps = [
    completedGp(1, [
      ['elena', 'bruno_1'], ['anna', 'carla_1'], ['bruno', 'dario_1'], ['carla', 'dario_2'], ['dario', 'anna_1'],
    ]),
    completedGp(2, [
      ['anna', 'dario_2'], ['carla', 'anna_2'], ['dario', 'bruno_1'], ['elena', 'bruno_2'], ['bruno', 'carla_2'],
    ]),
  ];
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps });
  assert.deepEqual(table(s.constructors), [
    ['dario', 1, 14],
    ['bruno', 2, 14],
    ['anna', 3, 6],
    ['carla', 4, 6],
  ]);
  const pick = (pid) => {
    const c = find(s.constructors, pid);
    return [c.wins, c.seconds, c.lastGpBest];
  };
  assert.deepEqual(pick('dario'), [1, 0, 1]);
  assert.deepEqual(pick('bruno'), [1, 0, 3]);
  assert.deepEqual(pick('anna'), [0, 1, 2]);
  assert.deepEqual(pick('carla'), [0, 1, 5]);
  assert.deepEqual(find(s.constructors, 'bruno').perGp[2], {
    points: 4,
    penalized: false,
    decks: [
      { deckId: 'bruno_1', pilotId: 'dario', position: 3, points: 3 },
      { deckId: 'bruno_2', pilotId: 'elena', position: 4, points: 1 },
    ],
  });
  assert.deepEqual(table(s.drivers), [
    ['anna', 1, 16],
    ['elena', 2, 11],
    ['carla', 3, 7],
    ['dario', 4, 3],
    ['bruno', 5, 3],
  ]);
});

test('fair-play penalty: 0 points in both championships for that GP, GP ignored for wins and last placement', () => {
  const gp = completedGp(
    1,
    [['anna', 'bruno_1'], ['bruno', 'anna_1'], ['carla', 'carla_1'], ['dario', 'dario_2']],
    { penalties: ['anna'] }
  );
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [gp] });
  const anna = find(s.drivers, 'anna');
  assert.deepEqual(anna.perGp[1], {
    position: 1, points: 0, rawPoints: 10, deckId: 'bruno_1', deckOwnerId: 'bruno', penalized: true,
  });
  assert.deepEqual([anna.points, anna.wins, anna.seconds, anna.lastGpPosition], [0, 0, 0, null]);
  assert.deepEqual(table(s.drivers), [
    ['bruno', 1, 6],
    ['carla', 2, 3],
    ['dario', 3, 1],
    ['anna', 4, 0],
    ['elena', 4, 0],
  ]);
  // Other positions are not shifted.
  assert.equal(find(s.drivers, 'bruno').perGp[1].position, 2);
  // Bruno's deck won with the penalized pilot: Bruno keeps his constructors points and the win.
  const bruno = find(s.constructors, 'bruno');
  assert.deepEqual([bruno.points, bruno.wins, bruno.lastGpBest], [10, 1, 1]);
  // Anna's own deck finished second, but she is penalized: 0 constructors points, no second place.
  const annaC = find(s.constructors, 'anna');
  assert.deepEqual(annaC.perGp[1], {
    points: 0, penalized: true, decks: [{ deckId: 'anna_1', pilotId: 'bruno', position: 2, points: 6 }],
  });
  assert.deepEqual([annaC.points, annaC.wins, annaC.seconds, annaC.lastGpBest], [0, 0, 0, null]);
  assert.deepEqual(table(s.constructors), [
    ['bruno', 1, 10],
    ['carla', 2, 3],
    ['dario', 3, 1],
    ['anna', 4, 0],
  ]);
  // The deck's own record is unchanged.
  assert.deepEqual(s.decks.anna_1.perGp[1], { pilotId: 'bruno', position: 2, points: 6 });
});

test('fair-play penalty affects only that GP; a penalized constructor without decks in the GP is recorded', () => {
  const gp1 = completedGp(1, [['anna', 'anna_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1'], ['dario', 'dario_1']]);
  const gp2 = completedGp(
    2,
    [['anna', 'dario_2'], ['bruno', 'anna_2'], ['elena', 'bruno_2'], ['dario', 'anna_1']],
    { penalties: ['anna', 'carla'] }
  );
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [gp1, gp2] });
  const anna = find(s.drivers, 'anna');
  assert.deepEqual([anna.points, anna.wins, anna.lastGpPosition], [10, 1, null]);
  assert.equal(find(s.drivers, 'carla').perGp[2], undefined, 'carla did not race GP 2');
  assert.deepEqual(find(s.constructors, 'carla').perGp[2], { points: 0, penalized: true, decks: [] });
  assert.equal(find(s.constructors, 'carla').points, 3);
  // Anna's two decks scored 6 + 1 in GP 2 but she is penalized there; GP 1 (anna_1 won) still counts.
  const annaC = find(s.constructors, 'anna');
  assert.deepEqual([annaC.points, annaC.wins, annaC.seconds, annaC.lastGpBest], [10, 1, 0, null]);
  assert.equal(annaC.perGp[2].decks.length, 2);
  // Dario drove Anna's deck: his own drivers points are untouched; his deck dario_2 won GP 2 with Anna.
  assert.equal(find(s.drivers, 'dario').points, 1 + 1);
  const darioC = find(s.constructors, 'dario');
  assert.deepEqual([darioC.points, darioC.wins, darioC.lastGpBest], [1 + 10, 1, 1]);
});

test('drivers: active participants or anyone with a result; constructors: isConstructor or decks that raced', () => {
  const participants = [
    ...PARTICIPANTS,
    participant('franco', 'Franco', { active: false }),
    participant('gina', 'Gina', { active: false, isConstructor: false }),
    participant('ugo', 'Ugo', { isConstructor: false }),
    participant('m_zoe', 'Zoe', { managed: true, uid: null, isConstructor: false }),
    participant('nora', 'Nora', { joinedGp: 3 }),
  ];
  const decks = [
    ...DECKS,
    { id: 'm_zoe_1', ownerId: 'm_zoe', slot: 1, name: 'Zoe', active: true, submissions: {} },
    // Ugo became "solo pilota" after creating a deck that never raced (withdrawn by the organizer).
    { id: 'ugo_1', ownerId: 'ugo', slot: 1, name: 'Ugo', active: false, submissions: {} },
    { id: 'ghost_1', ownerId: 'ghost', slot: 1, name: 'Fantasma', active: false, submissions: {} },
    { id: 'spettro_1', ownerId: 'spettro', slot: 1, name: 'Spettro', active: true, submissions: {} },
  ];
  const gp = completedGp(1, [
    ['gina', 'm_zoe_1'],
    ['anna', 'anna_1'],
    ['bruno', 'bruno_1'],
    ['dario', 'spettro_1'],
    ['carla', 'dario_1'],
  ]);
  const s = computeSeason({ settings: {}, participants, decks, gps: [gp] });
  const drivers = s.drivers.map((r) => r.pid);
  assert.ok(!drivers.includes('franco'), 'withdrawn without results');
  assert.ok(drivers.includes('gina'), 'withdrawn but with a result');
  assert.ok(drivers.includes('ugo') && drivers.includes('nora') && drivers.includes('elena'));
  const constructors = s.constructors.map((r) => r.pid);
  assert.ok(constructors.includes('franco'), 'constructor, even if withdrawn');
  assert.ok(constructors.includes('carla'), 'constructor whose decks did not race');
  assert.ok(constructors.includes('m_zoe'), 'pilot only, but owns a deck that raced');
  assert.ok(constructors.includes('spettro'), 'no longer a participant, owns a deck that raced');
  assert.ok(!constructors.includes('ugo'), 'pilot only whose deck never raced');
  assert.ok(!constructors.includes('ghost'), 'no longer a participant, deck never raced');
  assert.ok(!constructors.includes('gina') && !constructors.includes('elena'));
  assert.equal(find(s.constructors, 'm_zoe').points, 10);
  assert.equal(find(s.constructors, 'spettro').points, 1);
  assert.equal(find(s.constructors, 'carla').points, 0);
  assert.equal(find(s.drivers, 'gina').points, 10);
  // Decks keep their own record whether or not their owner is listed.
  assert.deepEqual(s.decks.ugo_1, { points: 0, perGp: {} });
  assert.equal(s.decks.spettro_1.points, 1);
});

test('constructors: a "solo pilota" deck owner joins the table only once one of their decks has raced', () => {
  const participants = [...PARTICIPANTS.slice(0, 4), participant('ugo', 'Ugo', { isConstructor: false })];
  const decks = [...DECKS, { id: 'ugo_1', ownerId: 'ugo', slot: 1, name: 'Ugo', active: true, submissions: {} }];
  const notYet = computeSeason({ settings: {}, participants, decks, gps: [GP1] });
  assert.deepEqual(notYet.constructors.map((c) => c.pid).sort(), ['anna', 'bruno', 'carla', 'dario']);
  const raced = completedGp(2, [['ugo', 'anna_1'], ['anna', 'ugo_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1']]);
  const later = computeSeason({ settings: {}, participants, decks, gps: [GP1, raced] });
  assert.deepEqual(later.constructors.map((c) => c.pid).sort(), ['anna', 'bruno', 'carla', 'dario', 'ugo']);
  assert.equal(find(later.constructors, 'ugo').points, 6);
  assert.deepEqual(find(later.constructors, 'ugo').perGp[2].decks, [{ deckId: 'ugo_1', pilotId: 'anna', position: 2, points: 6 }]);
});

test('deck owners are resolved from the decks list or the deck id when a final row lacks deckOwnerId', () => {
  const gp = completedGp(1, [['anna', 'm_zoe_2'], ['bruno', 'carla_1'], ['carla', 'x_1']]);
  gp.final.rows = gp.final.rows.map((r) => ({ ...r, deckOwnerId: null }));
  const decks = [...DECKS, { id: 'x_1', ownerId: 'dario', slot: 1, name: 'Strano', active: true, submissions: {} }];
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks, gps: [gp] });
  assert.equal(find(s.constructors, 'dario').points, 3);
  assert.equal(find(s.constructors, 'carla').points, 6);
  assert.equal(find(s.constructors, 'm_zoe').points, 10);
  assert.equal(find(s.drivers, 'anna').perGp[1].deckOwnerId, 'm_zoe');
});

test('a result pid that is no longer a participant still appears among drivers', () => {
  const gp = completedGp(1, [['anna', 'anna_1'], ['ivo', 'bruno_1']]);
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS.slice(0, 2), decks: DECKS, gps: [gp] });
  assert.deepEqual(table(s.drivers), [['anna', 1, 10], ['ivo', 2, 6], ['bruno', 3, 0]]);
});

test('empty season: everybody at 0 shares the first position', () => {
  const s = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [] });
  assert.deepEqual(s.completedGps, []);
  assert.equal(s.lastGp, null);
  assert.equal(s.finished, false);
  assert.ok(s.drivers.every((r) => r.position === 1 && r.tied && r.points === 0 && r.lastGpPosition === null));
  assert.deepEqual(s.drivers.map((r) => r.pid), ['anna', 'bruno', 'carla', 'dario', 'elena']);
  assert.ok(s.constructors.every((r) => r.position === 1 && r.tied && r.lastGpBest === null));
  assert.deepEqual(s.champions, { drivers: [], constructors: [] });
  const nothing = computeSeason();
  assert.deepEqual(nothing.drivers, []);
  assert.deepEqual(nothing.constructors, []);
  assert.deepEqual(nothing.decks, {});
});

test('never mutates its inputs', () => {
  const input = deepFreeze({
    settings: { gpCount: 4 },
    participants: PARTICIPANTS.map((p) => ({ ...p })),
    decks: DECKS.map((d) => ({ ...d })),
    gps: [GP1, GP2, GP3, GP4].map((g) => JSON.parse(JSON.stringify(g))),
  });
  const s = computeSeason(input);
  assert.equal(s.champions.drivers[0], 'anna');
  s.constructors[0].perGp[2].decks.push({ deckId: 'x' });
  assert.equal(computeSeason(input).constructors[0].perGp[2].decks.length, 2);
});
