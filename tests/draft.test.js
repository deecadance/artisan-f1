// Tests for js/logic/draft.js (pick order, eligibility, pick validation).
import { test, assert } from './harness.js';
import {
  defaultRng,
  rollDiceOrder,
  standingsDraftOrder,
  eligiblePilots,
  currentPicker,
  isDraftComplete,
  previousDeckOf,
  draftableDecks,
  validatePick,
  applyPick,
  undoLastPick,
  deckByPilotFromPicks,
} from '../js/logic/draft.js';
import { computeSeason } from '../js/logic/season.js';
import { newGpDoc } from '../js/logic/phases.js';
import { pointsTableFor } from '../js/logic/settings.js';

const P4 = ['anna', 'bruno', 'carla', 'dario'];
const T = 1767000000000;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** An rng producing exactly these d20 results, in order; throws if asked for more. */
function d20s(...rolls) {
  let i = 0;
  const rng = () => {
    if (i >= rolls.length) throw new Error('rng exhausted');
    const roll = rolls[i];
    i += 1;
    return (roll - 1) / 20 + 0.01;
  };
  rng.used = () => i;
  return rng;
}

function participant(id, extra = {}) {
  return {
    id, uid: id, displayName: id[0].toUpperCase() + id.slice(1), isConstructor: true, active: true,
    managed: false, joinedAt: 1, joinedGp: 1, ...extra,
  };
}

const PARTICIPANTS = [
  participant('anna'),
  participant('bruno'),
  participant('carla'),
  participant('dario'),
  participant('elena', { isConstructor: false, joinedGp: 2 }),
];

const DECKS = ['anna', 'bruno', 'carla', 'dario'].flatMap((owner) =>
  [1, 2].map((slot) => ({
    id: `${owner}_${slot}`, ownerId: owner, slot, name: `${owner} ${slot}`, active: true,
    createdAt: 1, submissions: { '1': { fingerprint: 'ab', at: 1, changes: null, mainCount: 60, sideCount: 15 } },
  }))
);

/** A completed GP whose final table follows `finishing` = [[pid, deckId], ...]. */
function completedGp(number, finishing, { penalties = [] } = {}) {
  const table = pointsTableFor(finishing.length);
  return {
    ...newGpDoc(number),
    status: 'completed',
    draftOrder: finishing.map(([pid]) => pid),
    pilots: finishing.map(([pid]) => pid),
    deckByPilot: Object.fromEntries(finishing),
    picks: finishing.map(([pid, deckId]) => ({ pid, deckId, at: T, by: pid })),
    pickedDeckIds: finishing.map(([, deckId]) => deckId),
    penalties: penalties.map((pid) => ({ pid, reason: 'Accordo sul risultato', by: 'anna', at: T })),
    final: {
      pointsTable: table,
      rows: finishing.map(([pid, deckId], i) => ({
        pid, position: i + 1, points: table[i] ?? 0, deckId, deckOwnerId: deckId.split('_')[0],
        matchWins: 0, matchLosses: 0, gameWins: 0, gameLosses: 0,
      })),
    },
  };
}

/** GP in the draft phase with the given order and picks ([pid, deckId] pairs). */
function draftGp(number, order, picks = []) {
  return {
    ...newGpDoc(number),
    status: 'draft',
    draftOrder: [...order],
    orderMethod: 'standings',
    picks: picks.map(([pid, deckId]) => ({ pid, deckId, at: T, by: pid })),
    pickedDeckIds: picks.map(([, deckId]) => deckId),
  };
}

// ---------------------------------------------------------------- dice

test('rollDiceOrder: highest d20 picks first, every roll recorded', () => {
  const rng = d20s(12, 18, 3, 7);
  const res = rollDiceOrder(P4, rng);
  assert.deepEqual(res, {
    order: ['bruno', 'anna', 'dario', 'carla'],
    dice: { anna: [12], bruno: [18], carla: [3], dario: [7] },
  });
  assert.equal(rng.used(), 4);
});

test('rollDiceOrder: tied pilots re-roll among themselves (also when the re-roll ties again)', () => {
  const rng = d20s(12, 18, 12, 5, /* anna, carla */ 7, 7, /* again */ 3, 16);
  const res = rollDiceOrder(P4, rng);
  assert.deepEqual(res.order, ['bruno', 'carla', 'anna', 'dario']);
  assert.deepEqual(res.dice, { anna: [12, 7, 3], bruno: [18], carla: [12, 7, 16], dario: [5] });
  assert.equal(rng.used(), 8);
});

test('rollDiceOrder: several tied groups re-roll separately, higher group first', () => {
  // anna and bruno tie on 10, carla and dario on 4. Re-rolls only order each group internally:
  // carla's 15 does not lift her above anna's 2.
  const rng = d20s(10, 10, 4, 4, /* anna, bruno */ 2, 9, /* carla, dario */ 15, 11);
  const res = rollDiceOrder(P4, rng);
  assert.deepEqual(res.order, ['bruno', 'anna', 'carla', 'dario']);
  assert.deepEqual(res.dice, { anna: [10, 2], bruno: [10, 9], carla: [4, 15], dario: [4, 11] });
});

test('rollDiceOrder: a three-way tie can leave a pair that re-rolls again', () => {
  const rng = d20s(20, 20, 20, 1, /* anna, bruno, carla */ 5, 9, 5, /* anna, carla */ 13, 2);
  const res = rollDiceOrder(P4, rng);
  assert.deepEqual(res.order, ['bruno', 'anna', 'carla', 'dario']);
  assert.deepEqual(res.dice, { anna: [20, 5, 13], bruno: [20, 9], carla: [20, 5, 2], dario: [1] });
});

test('rollDiceOrder: five pilots including the pilot-only joiner', () => {
  const res = rollDiceOrder([...P4, 'elena'], d20s(6, 14, 9, 14, 20, /* bruno, dario */ 8, 17));
  assert.deepEqual(res.order, ['elena', 'dario', 'bruno', 'carla', 'anna']);
  assert.deepEqual(res.dice.dario, [14, 17]);
  assert.deepEqual(res.dice.elena, [20]);
});

test('rollDiceOrder: empty, single, duplicate and invalid pids', () => {
  assert.deepEqual(rollDiceOrder([], d20s()), { order: [], dice: {} });
  assert.deepEqual(rollDiceOrder(null, d20s()), { order: [], dice: {} });
  assert.deepEqual(rollDiceOrder(['anna'], d20s(4)), { order: ['anna'], dice: { anna: [4] } });
  const res = rollDiceOrder(['anna', 'bruno', 'anna', '', null], d20s(3, 11));
  assert.deepEqual(res, { order: ['bruno', 'anna'], dice: { anna: [3], bruno: [11] } });
});

test('rollDiceOrder: out-of-range rng values are clamped to 1..20; a constant rng still terminates', () => {
  assert.deepEqual(rollDiceOrder(['anna'], () => 1).dice.anna, [20]);
  assert.deepEqual(rollDiceOrder(['anna'], () => -0.5).dice.anna, [1]);
  assert.deepEqual(rollDiceOrder(['anna'], () => NaN).dice.anna, [1]);
  const stuck = rollDiceOrder(P4, () => 0.5);
  assert.deepEqual(stuck.order, P4);
  assert.ok(P4.every((pid) => stuck.dice[pid].length === 50 && stuck.dice[pid].every((v) => v === 11)));
});

test('defaultRng: crypto-backed floats in [0, 1) and a valid permutation', () => {
  for (let i = 0; i < 200; i += 1) {
    const r = defaultRng();
    assert.ok(typeof r === 'number' && r >= 0 && r < 1, `rng value ${r}`);
  }
  const res = rollDiceOrder([...P4, 'elena']);
  assert.deepEqual([...res.order].sort(), ['anna', 'bruno', 'carla', 'dario', 'elena']);
  for (const pid of res.order) {
    assert.ok(res.dice[pid].length >= 1 && res.dice[pid].every((v) => Number.isInteger(v) && v >= 1 && v <= 20));
  }
});

test('rollDiceOrder: does not mutate the pids array', () => {
  const pids = deepFreeze([...P4]);
  assert.equal(rollDiceOrder(pids, d20s(1, 2, 3, 4)).order[0], 'dario');
});

// ---------------------------------------------------------------- standings order

test('standingsDraftOrder: fewest drivers points first; a new pilot-only joiner (0 points) picks first', () => {
  const gp1 = completedGp(1, [['anna', 'bruno_1'], ['bruno', 'carla_1'], ['carla', 'anna_2'], ['dario', 'dario_1']]);
  const season = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [gp1] });
  const res = standingsDraftOrder({ pids: [...P4, 'elena'], season, rng: d20s() });
  assert.deepEqual(res, { order: ['elena', 'dario', 'carla', 'bruno', 'anna'], dice: null });
});

test('standingsDraftOrder: equal points → worse placement in the last completed GP picks first', () => {
  const season = {
    drivers: [
      { pid: 'anna', points: 12, lastGpPosition: 1 },
      { pid: 'bruno', points: 12, lastGpPosition: 3 },
      { pid: 'carla', points: 4, lastGpPosition: 2 },
      { pid: 'dario', points: 4, lastGpPosition: 4 },
    ],
  };
  assert.deepEqual(standingsDraftOrder({ pids: P4, season, rng: d20s() }), {
    order: ['dario', 'carla', 'bruno', 'anna'],
    dice: null,
  });
});

test('standingsDraftOrder: no placement in the last GP counts as the worst', () => {
  // franco joined for GP 2 and finished 5th (0 points); elena joins for GP 3 (0 points, no placement):
  // elena picks before franco.
  const gp1 = completedGp(1, [['anna', 'anna_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1'], ['dario', 'dario_1']]);
  const gp2 = completedGp(2, [
    ['anna', 'bruno_2'], ['bruno', 'carla_2'], ['carla', 'dario_2'], ['dario', 'anna_2'], ['franco', 'anna_1'],
  ]);
  const participants = [
    ...PARTICIPANTS.slice(0, 4),
    participant('elena', { isConstructor: false, joinedGp: 3 }),
    participant('franco', { isConstructor: false, joinedGp: 2 }),
  ];
  const season = computeSeason({ settings: {}, participants, decks: DECKS, gps: [gp1, gp2] });
  const franco = season.drivers.find((d) => d.pid === 'franco');
  assert.deepEqual([franco.points, franco.lastGpPosition], [0, 5]);
  const pids = eligiblePilots({ participants, gpNumber: 3 });
  assert.deepEqual(pids, ['anna', 'bruno', 'carla', 'dario', 'elena', 'franco']);
  const res = standingsDraftOrder({ pids, season, rng: d20s() });
  assert.deepEqual(res.order, ['elena', 'franco', 'dario', 'carla', 'bruno', 'anna']);
  assert.equal(res.dice, null);
});

test('standingsDraftOrder: a pilot penalized in the last GP has no placement there (worst)', () => {
  // GP 1: anna 1st (10) bruno 2nd (6) carla 3rd (3) dario 4th (1).
  // GP 2: carla 1st (10) dario 2nd (6) anna 3rd (3, penalized → 0) bruno 4th (1).
  // Points: anna 10, bruno 7, carla 13, dario 7. bruno (4th) vs dario (2nd): bruno first.
  const gp1 = completedGp(1, [['anna', 'anna_1'], ['bruno', 'bruno_1'], ['carla', 'carla_1'], ['dario', 'dario_1']]);
  const gp2 = completedGp(
    2,
    [['carla', 'anna_2'], ['dario', 'bruno_2'], ['anna', 'carla_2'], ['bruno', 'dario_2']],
    { penalties: ['anna'] }
  );
  const participants = PARTICIPANTS.slice(0, 4);
  const season = computeSeason({ settings: {}, participants, decks: DECKS, gps: [gp1, gp2] });
  assert.equal(season.drivers.find((d) => d.pid === 'anna').lastGpPosition, null);
  const res = standingsDraftOrder({ pids: P4, season, rng: d20s() });
  assert.deepEqual(res.order, ['bruno', 'dario', 'anna', 'carla']);
  // Same points as someone placed in the last GP: the penalized pilot picks first.
  const tied = {
    drivers: [
      { pid: 'anna', points: 7, lastGpPosition: null },
      { pid: 'bruno', points: 7, lastGpPosition: 4 },
    ],
  };
  const tiedOrder = standingsDraftOrder({ pids: ['bruno', 'anna'], season: tied, rng: d20s() }).order;
  assert.deepEqual(tiedOrder, ['anna', 'bruno']);
});

test('standingsDraftOrder: remaining ties are decided by dice among the tied pilots only', () => {
  const season = {
    drivers: [
      { pid: 'anna', points: 16, lastGpPosition: 1 },
      { pid: 'bruno', points: 3, lastGpPosition: 2 },
      { pid: 'carla', points: 3, lastGpPosition: 2 },
      { pid: 'dario', points: 20, lastGpPosition: 3 },
    ],
  };
  // elena and franco: 0 points, no placement → tied; bruno and carla: 3 points, both 2nd → tied.
  const rng = d20s(/* elena, franco */ 9, 15, /* bruno, carla */ 4, 4, /* again */ 18, 2);
  const res = standingsDraftOrder({ pids: ['anna', 'bruno', 'carla', 'dario', 'elena', 'franco'], season, rng });
  assert.deepEqual(res.order, ['franco', 'elena', 'bruno', 'carla', 'anna', 'dario']);
  assert.deepEqual(res.dice, { elena: [9], franco: [15], bruno: [4, 18], carla: [4, 2] });
  assert.equal(rng.used(), 6);
});

test('standingsDraftOrder: without a season everybody is level and dice decide', () => {
  const res = standingsDraftOrder({ pids: P4, season: null, rng: d20s(5, 17, 2, 11) });
  assert.deepEqual(res, {
    order: ['bruno', 'dario', 'anna', 'carla'],
    dice: { anna: [5], bruno: [17], carla: [2], dario: [11] },
  });
  assert.deepEqual(standingsDraftOrder({ pids: [], season: null, rng: d20s() }), { order: [], dice: null });
  assert.deepEqual(standingsDraftOrder({ pids: ['anna'], season: null, rng: d20s() }), { order: ['anna'], dice: null });
});

test('standingsDraftOrder: does not mutate its inputs', () => {
  const season = deepFreeze({ drivers: [{ pid: 'anna', points: 3, lastGpPosition: 2 }, { pid: 'bruno', points: 1 }] });
  const pids = deepFreeze(['anna', 'bruno']);
  assert.deepEqual(standingsDraftOrder({ pids, season, rng: d20s() }).order, ['bruno', 'anna']);
});

// ---------------------------------------------------------------- eligibility and turn

test('eligiblePilots: active participants who joined by that GP', () => {
  const participants = [
    ...PARTICIPANTS,
    participant('franco', { active: false }),
    participant('gina', { isConstructor: false, joinedGp: 3 }),
    { id: 'ugo', displayName: 'Ugo', isConstructor: false },
  ];
  assert.deepEqual(eligiblePilots({ participants, gpNumber: 1 }), ['anna', 'bruno', 'carla', 'dario', 'ugo']);
  assert.deepEqual(eligiblePilots({ participants, gpNumber: 2 }), ['anna', 'bruno', 'carla', 'dario', 'elena', 'ugo']);
  assert.deepEqual(eligiblePilots({ participants, gpNumber: '3' }), [
    'anna', 'bruno', 'carla', 'dario', 'elena', 'gina', 'ugo',
  ]);
  assert.deepEqual(eligiblePilots({ participants: [], gpNumber: 1 }), []);
  assert.deepEqual(eligiblePilots({ participants, gpNumber: undefined }), []);
});

test('currentPicker and isDraftComplete follow the picks', () => {
  const order = ['elena', 'dario', 'carla', 'bruno', 'anna'];
  assert.equal(currentPicker(draftGp(2, order)), 'elena');
  assert.equal(currentPicker(draftGp(2, order, [['elena', 'anna_1']])), 'dario');
  const full = draftGp(2, order, [
    ['elena', 'anna_1'], ['dario', 'dario_2'], ['carla', 'bruno_1'], ['bruno', 'anna_2'], ['anna', 'carla_1'],
  ]);
  assert.equal(currentPicker(full), null);
  assert.equal(isDraftComplete(full), true);
  assert.equal(isDraftComplete(draftGp(2, order, [['elena', 'anna_1']])), false);
  assert.equal(isDraftComplete(newGpDoc(2)), false);
  assert.equal(isDraftComplete(null), false);
  assert.equal(currentPicker({ ...draftGp(2, order), status: 'development' }), null);
  assert.equal(currentPicker({ ...full, status: 'racing' }), null);
  assert.equal(isDraftComplete({ ...full, status: 'racing' }), true);
  assert.equal(currentPicker(null), null);
});

test('previousDeckOf: the frozen deckByPilot of the previous GP, else its picks', () => {
  const gp1 = completedGp(1, [['anna', 'bruno_1'], ['bruno', 'carla_1'], ['carla', 'anna_2'], ['dario', 'dario_1']]);
  assert.equal(previousDeckOf(gp1, 'anna'), 'bruno_1');
  assert.equal(previousDeckOf(gp1, 'dario'), 'dario_1');
  assert.equal(previousDeckOf(gp1, 'elena'), null);
  assert.equal(previousDeckOf(null, 'anna'), null);
  assert.equal(previousDeckOf(gp1, null), null);
  const notFrozen = { ...gp1, deckByPilot: {} };
  assert.equal(previousDeckOf(notFrozen, 'carla'), 'anna_2');
});

// ---------------------------------------------------------------- deck availability

// GP 1: anna drove bruno_1, bruno carla_1, carla anna_2, dario his own dario_1.
const GP1 = deepFreeze(
  completedGp(1, [['anna', 'bruno_1'], ['bruno', 'carla_1'], ['carla', 'anna_2'], ['dario', 'dario_1']])
);
// GP 2 draft: elena (new, pilot-only) first; she picked anna_1. carla_2 withdrawn, bruno_2 has no list.
const DECKS_GP2 = deepFreeze(DECKS.map((d) => (d.id === 'carla_2' ? { ...d, active: false } : { ...d })));
const hasListGp2 = (deckId) => deckId !== 'bruno_2';
const ORDER_GP2 = ['elena', 'dario', 'carla', 'bruno', 'anna'];

function reasons(list) {
  return Object.fromEntries(list.map((x) => [x.deck.id, x.available ? 'ok' : x.reason]));
}

test('draftableDecks: picked, withdrawn, no list and previous-GP decks are unavailable; own deck allowed', () => {
  const gp = deepFreeze(draftGp(2, ORDER_GP2, [['elena', 'anna_1']]));
  const list = draftableDecks({ decks: DECKS_GP2, gp, prevGp: GP1, pid: 'dario', hasList: hasListGp2 });
  assert.equal(list.length, 8);
  assert.deepEqual(list.map((x) => x.deck.id), DECKS.map((d) => d.id));
  assert.deepEqual(reasons(list), {
    anna_1: 'Questo mazzo è già stato scelto.',
    anna_2: 'ok',
    bruno_1: 'ok',
    bruno_2: 'Questo mazzo non ha una lista per questo GP.',
    carla_1: 'ok',
    carla_2: 'Questo mazzo è stato ritirato.',
    dario_1: 'Hai giocato questo mazzo nel GP precedente.',
    dario_2: 'ok',
  });
  assert.equal(list.find((x) => x.deck.id === 'anna_2').reason, null);
  assert.equal(list[0].deck, DECKS_GP2[0], 'the deck object is passed through');
});

test('draftableDecks: the previous-GP rule is per pilot; pilot-only pilots may take any other deck', () => {
  const gp = draftGp(2, ORDER_GP2);
  const forElena = reasons(draftableDecks({ decks: DECKS_GP2, gp, prevGp: GP1, pid: 'elena', hasList: hasListGp2 }));
  assert.deepEqual(Object.keys(forElena).filter((id) => forElena[id] === 'ok'), [
    'anna_1', 'anna_2', 'bruno_1', 'carla_1', 'dario_1', 'dario_2',
  ]);
  const forAnna = reasons(draftableDecks({ decks: DECKS_GP2, gp, prevGp: GP1, pid: 'anna', hasList: hasListGp2 }));
  assert.equal(forAnna.bruno_1, 'Hai giocato questo mazzo nel GP precedente.');
  assert.equal(forAnna.dario_1, 'ok');
  assert.equal(forAnna.anna_1, 'ok', 'her own deck');
});

test('draftableDecks: without pid or hasList those rules are skipped; GP 1 has no previous GP', () => {
  const gp = draftGp(2, ORDER_GP2, [['elena', 'anna_1']]);
  const anyone = reasons(draftableDecks({ decks: DECKS_GP2, gp, prevGp: GP1 }));
  assert.equal(anyone.dario_1, 'ok');
  assert.equal(anyone.bruno_2, 'ok');
  assert.equal(anyone.anna_1, 'Questo mazzo è già stato scelto.');
  assert.equal(anyone.carla_2, 'Questo mazzo è stato ritirato.');
  const first = reasons(draftableDecks({ decks: DECKS, gp: draftGp(1, P4), prevGp: null, pid: 'dario' }));
  assert.ok(Object.values(first).every((r) => r === 'ok'));
  assert.deepEqual(draftableDecks({ decks: null, gp: draftGp(1, P4) }), []);
});

// ---------------------------------------------------------------- pick validation

function check(gp, pid, deckId, prevGp = GP1) {
  return validatePick({ gp, prevGp, pid, deckId, decks: DECKS_GP2, hasList: hasListGp2 });
}

test('validatePick: ok for the pilot on turn with an available deck (own deck included)', () => {
  const gp = draftGp(2, ORDER_GP2, [['elena', 'anna_1']]);
  assert.deepEqual(check(gp, 'dario', 'dario_2'), { ok: true, reason: null });
  assert.deepEqual(check(gp, 'dario', 'anna_2'), { ok: true, reason: null });
  assert.deepEqual(check(draftGp(2, ORDER_GP2), 'elena', 'dario_1'), { ok: true, reason: null });
});

test('validatePick: Italian reasons for every rule', () => {
  const gp = draftGp(2, ORDER_GP2, [['elena', 'anna_1']]);
  assert.deepEqual(check(gp, 'carla', 'dario_2'), { ok: false, reason: 'Non è il tuo turno.' });
  assert.deepEqual(check(gp, 'elena', 'dario_2'), { ok: false, reason: 'Non è il tuo turno.' });
  assert.deepEqual(check(gp, undefined, 'dario_2'), { ok: false, reason: 'Non è il tuo turno.' });
  assert.deepEqual(check(gp, 'dario', 'anna_1'), { ok: false, reason: 'Questo mazzo è già stato scelto.' });
  assert.deepEqual(check(gp, 'dario', 'dario_1'), {
    ok: false,
    reason: 'Hai giocato questo mazzo nel GP precedente.',
  });
  assert.deepEqual(check(gp, 'dario', 'bruno_2'), {
    ok: false,
    reason: 'Questo mazzo non ha una lista per questo GP.',
  });
  assert.deepEqual(check(gp, 'dario', 'carla_2'), { ok: false, reason: 'Questo mazzo è stato ritirato.' });
  assert.deepEqual(check(gp, 'dario', 'zeta_9'), { ok: false, reason: 'Mazzo non trovato.' });
  const notRunning = { ...gp, status: 'development' };
  assert.deepEqual(check(notRunning, 'dario', 'dario_2'), { ok: false, reason: 'Il draft non è in corso.' });
  assert.deepEqual(check({ ...gp, status: 'racing' }, 'dario', 'dario_2'), {
    ok: false,
    reason: 'Il draft non è in corso.',
  });
  assert.deepEqual(validatePick({}), { ok: false, reason: 'Il draft non è in corso.' });
  const full = draftGp(2, ['elena', 'dario'], [['elena', 'anna_1'], ['dario', 'dario_2']]);
  assert.deepEqual(check(full, 'dario', 'anna_2'), { ok: false, reason: 'Tutti i piloti hanno già scelto il mazzo.' });
});

test('validatePick: only the immediately previous GP counts', () => {
  // dario drove dario_1 in GP 1 and anna_2 in GP 2: in GP 3 dario_1 is allowed again, anna_2 is not.
  const gp2 = completedGp(2, [['dario', 'anna_2'], ['anna', 'dario_2'], ['bruno', 'bruno_2'], ['carla', 'carla_1']]);
  const gp3 = draftGp(3, ['dario', 'carla', 'bruno', 'anna']);
  const decks = DECKS;
  assert.deepEqual(validatePick({ gp: gp3, prevGp: gp2, pid: 'dario', deckId: 'dario_1', decks }), {
    ok: true,
    reason: null,
  });
  assert.equal(validatePick({ gp: gp3, prevGp: gp2, pid: 'dario', deckId: 'anna_2', decks }).ok, false);
  // GP 1: no previous GP at all.
  assert.equal(validatePick({ gp: draftGp(1, P4), prevGp: null, pid: 'anna', deckId: 'anna_1', decks }).ok, true);
});

test('validatePick: a pilot-only pilot may take any deck except the one played in the previous GP', () => {
  const gp2 = completedGp(2, [
    ['elena', 'anna_1'], ['anna', 'anna_2'], ['bruno', 'dario_2'], ['carla', 'bruno_2'], ['dario', 'carla_2'],
  ]);
  const gp3 = draftGp(3, ['elena', 'dario', 'carla', 'bruno', 'anna']);
  const verdicts = Object.fromEntries(
    DECKS.map((d) => [d.id, validatePick({ gp: gp3, prevGp: gp2, pid: 'elena', deckId: d.id, decks: DECKS }).ok])
  );
  assert.deepEqual(verdicts, {
    anna_1: false, anna_2: true, bruno_1: true, bruno_2: true,
    carla_1: true, carla_2: true, dario_1: true, dario_2: true,
  });
  assert.equal(
    validatePick({ gp: gp3, prevGp: gp2, pid: 'elena', deckId: 'anna_1', decks: DECKS }).reason,
    'Hai giocato questo mazzo nel GP precedente.'
  );
});

test('validatePick: does not mutate its inputs', () => {
  const gp = deepFreeze(draftGp(2, ORDER_GP2, [['elena', 'anna_1']]));
  assert.equal(check(gp, 'dario', 'dario_2').ok, true);
});

// ---------------------------------------------------------------- applying picks

test('applyPick: appends to picks and pickedDeckIds without touching the GP', () => {
  const gp = deepFreeze(draftGp(2, ORDER_GP2, [['elena', 'anna_1']]));
  const next = applyPick(gp, { pid: 'dario', deckId: 'dario_2', at: T + 5, by: 'dario' });
  assert.deepEqual(next, {
    picks: [
      { pid: 'elena', deckId: 'anna_1', at: T, by: 'elena' },
      { pid: 'dario', deckId: 'dario_2', at: T + 5, by: 'dario' },
    ],
    pickedDeckIds: ['anna_1', 'dario_2'],
  });
  assert.equal(gp.picks.length, 1);
  assert.notEqual(next.picks[0], gp.picks[0]);
  // An organizer picking on behalf of the pilot on turn; missing time → null.
  const byOrg = applyPick(gp, { pid: 'dario', deckId: 'dario_2', by: 'org-uid' });
  assert.deepEqual(byOrg.picks[1], { pid: 'dario', deckId: 'dario_2', at: null, by: 'org-uid' });
  assert.equal(applyPick(gp, { pid: 'dario', deckId: 'dario_2' }).picks[1].by, 'dario');
  assert.deepEqual(applyPick(newGpDoc(1), { pid: 'anna', deckId: 'bruno_1', at: T }).pickedDeckIds, ['bruno_1']);
});

test('applyPick: missing pid or deck → Italian error', () => {
  const gp = draftGp(2, ORDER_GP2);
  assert.throws(() => applyPick(gp, { pid: 'elena' }), /Scelta non valida/);
  assert.throws(() => applyPick(gp, { deckId: 'anna_1' }), /Scelta non valida/);
  assert.throws(() => applyPick(gp), /Scelta non valida/);
});

test('undoLastPick: removes the last pick from both arrays; nothing to undo → Italian error', () => {
  const gp = deepFreeze(draftGp(2, ORDER_GP2, [['elena', 'anna_1'], ['dario', 'dario_2']]));
  const back = undoLastPick(gp);
  assert.deepEqual(back, {
    picks: [{ pid: 'elena', deckId: 'anna_1', at: T, by: 'elena' }],
    pickedDeckIds: ['anna_1'],
  });
  assert.equal(gp.picks.length, 2);
  assert.equal(currentPicker({ ...gp, ...back }), 'dario');
  assert.deepEqual(undoLastPick({ ...gp, ...back }), { picks: [], pickedDeckIds: [] });
  assert.throws(() => undoLastPick(draftGp(2, ORDER_GP2)), /Non ci sono scelte da annullare/);
  assert.throws(() => undoLastPick(null), /Non ci sono scelte da annullare/);
});

test('deckByPilotFromPicks: pilot → deck map', () => {
  const picks = [
    { pid: 'elena', deckId: 'anna_1', at: T, by: 'elena' },
    { pid: 'dario', deckId: 'dario_2', at: T, by: 'dario' },
    null,
  ];
  assert.deepEqual(deckByPilotFromPicks(picks), { elena: 'anna_1', dario: 'dario_2' });
  assert.deepEqual(deckByPilotFromPicks([]), {});
  assert.deepEqual(deckByPilotFromPicks(undefined), {});
});

test('a whole GP 2 draft: order from the standings, validated picks, deck map', () => {
  const season = computeSeason({ settings: {}, participants: PARTICIPANTS, decks: DECKS, gps: [GP1] });
  const pids = eligiblePilots({ participants: PARTICIPANTS, gpNumber: 2 });
  const { order, dice } = standingsDraftOrder({ pids, season, rng: d20s() });
  assert.deepEqual(order, ['elena', 'dario', 'carla', 'bruno', 'anna']);
  assert.equal(dice, null);
  let gp = { ...newGpDoc(2), status: 'draft', draftOrder: order, orderMethod: 'standings' };
  const wishes = { elena: 'anna_1', dario: 'dario_2', carla: 'bruno_1', bruno: 'anna_2', anna: 'carla_1' };
  for (const pid of order) {
    const pick = draftableDecks({ decks: DECKS_GP2, gp, prevGp: GP1, pid, hasList: hasListGp2 });
    assert.ok(pick.find((x) => x.deck.id === wishes[pid]).available, `${pid} can take ${wishes[pid]}`);
    const verdict = validatePick({ gp, prevGp: GP1, pid, deckId: wishes[pid], decks: DECKS_GP2, hasList: hasListGp2 });
    assert.deepEqual(verdict, { ok: true, reason: null }, pid);
    gp = { ...gp, ...applyPick(gp, { pid, deckId: wishes[pid], at: T, by: pid }) };
  }
  assert.equal(isDraftComplete(gp), true);
  assert.equal(currentPicker(gp), null);
  assert.deepEqual(deckByPilotFromPicks(gp.picks), wishes);
});
