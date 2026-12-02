// Tests for js/logic/draft.js (pick order, eligibility, the decks a pilot may pick, pick validation).
import { test, assert } from './harness.js';
import {
  defaultRng,
  rollDiceOrder,
  standingsDraftOrder,
  eligiblePilots,
  drivenByPilot,
  currentPicker,
  isDraftComplete,
  allowedDecks,
  draftableDecks,
  validatePick,
  applyPick,
  undoLastPick,
  deckByPilotFromPicks,
} from '../js/logic/draft.js';
import { newGpDoc } from '../js/logic/phases.js';

const P4 = ['anna', 'bruno', 'carla', 'dario'];
const T = 1767000000000;
const ALL_DECKS = ['anna_1', 'anna_2', 'bruno_1', 'bruno_2', 'carla_1', 'carla_2', 'dario_1', 'dario_2'];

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

/** GP in the draft phase with the given order, picks ([pid, deckId] pairs) and earlier decks per pilot. */
function draftGp(number, order, picks = [], { driven = {}, draftDecks = ALL_DECKS } = {}) {
  return {
    ...newGpDoc(number),
    status: 'draft',
    draftOrder: [...order],
    orderMethod: 'standings',
    draftDecks: [...draftDecks],
    driven: Object.fromEntries(order.map((pid) => [pid, driven[pid] || []])),
    picks: picks.map(([pid, deckId]) => ({ pid, deckId, at: T, by: pid })),
    pickedDeckIds: picks.map(([, deckId]) => deckId),
  };
}

const ORDER_GP2 = ['elena', 'dario', 'carla', 'bruno', 'anna'];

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
  const rng = d20s(10, 10, 4, 4, /* anna, bruno */ 2, 9, /* carla, dario */ 15, 11);
  const res = rollDiceOrder(P4, rng);
  assert.deepEqual(res.order, ['bruno', 'anna', 'carla', 'dario']);
  assert.deepEqual(res.dice, { anna: [10, 2], bruno: [10, 9], carla: [4, 15], dario: [4, 11] });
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

test('standingsDraftOrder: the last in the standings picks first; no position counts as the last of all', () => {
  const season = deepFreeze({
    drivers: [
      { pid: 'bruno', position: 1 },
      { pid: 'anna', position: 2 },
      { pid: 'dario', position: 3 },
      { pid: 'carla', position: 4 },
    ],
  });
  const res = standingsDraftOrder({ pids: [...P4, 'elena'], season, rng: d20s() });
  assert.deepEqual(res, { order: ['elena', 'carla', 'dario', 'anna', 'bruno'], dice: null });
});

test('standingsDraftOrder: shared positions roll the dice among the tied pilots only', () => {
  const season = {
    drivers: [
      { pid: 'bruno', position: 1 },
      { pid: 'anna', position: 2 },
      { pid: 'dario', position: 2 },
      { pid: 'carla', position: 4 },
    ],
  };
  const res = standingsDraftOrder({ pids: P4, season, rng: d20s(/* anna, dario */ 5, 17) });
  assert.deepEqual(res.order, ['carla', 'dario', 'anna', 'bruno']);
  assert.deepEqual(res.dice, { anna: [5], dario: [17] });
});

test('standingsDraftOrder: without a season everybody is level and dice decide', () => {
  const res = standingsDraftOrder({ pids: P4, season: null, rng: d20s(1, 2, 3, 4) });
  assert.deepEqual(res.order, ['dario', 'carla', 'bruno', 'anna']);
  assert.deepEqual(Object.keys(res.dice).sort(), P4);
});

// ---------------------------------------------------------------- eligibility and earlier decks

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

test('drivenByPilot: the decks of every earlier GP that raced, sorted, an entry for every pilot', () => {
  const gps = deepFreeze([
    { ...newGpDoc(1), status: 'completed', deckByPilot: { anna: 'bruno_1', bruno: 'anna_2' } },
    { ...newGpDoc(2), status: 'completed', deckByPilot: { anna: 'anna_1', bruno: 'anna_2', elena: 'carla_1' } },
    { ...newGpDoc(3), status: 'racing', deckByPilot: { anna: 'dario_2' } },
    { ...newGpDoc(4), status: 'draft', deckByPilot: { anna: 'carla_2' } },
  ]);
  assert.deepEqual(drivenByPilot({ gps, pids: ['anna', 'bruno', 'elena', 'carla'], gpNumber: 4 }), {
    anna: ['anna_1', 'bruno_1', 'dario_2'],
    bruno: ['anna_2'],
    elena: ['carla_1'],
    carla: [],
  });
  assert.deepEqual(drivenByPilot({ gps, pids: ['anna'], gpNumber: 2 }), { anna: ['bruno_1'] });
  assert.deepEqual(drivenByPilot({ gps, pids: ['anna'], gpNumber: 1 }), { anna: [] });
  assert.deepEqual(drivenByPilot({ gps: null, pids: null, gpNumber: 3 }), {});
});

// ---------------------------------------------------------------- turn

test('currentPicker and isDraftComplete follow the picks', () => {
  assert.equal(currentPicker(draftGp(2, ORDER_GP2)), 'elena');
  assert.equal(currentPicker(draftGp(2, ORDER_GP2, [['elena', 'anna_1']])), 'dario');
  const full = draftGp(2, ORDER_GP2, [
    ['elena', 'anna_1'], ['dario', 'dario_2'], ['carla', 'bruno_1'], ['bruno', 'anna_2'], ['anna', 'carla_1'],
  ]);
  assert.equal(currentPicker(full), null);
  assert.equal(isDraftComplete(full), true);
  assert.equal(isDraftComplete(draftGp(2, ORDER_GP2, [['elena', 'anna_1']])), false);
  assert.equal(isDraftComplete(newGpDoc(2)), false);
  assert.equal(isDraftComplete(null), false);
  assert.equal(currentPicker({ ...draftGp(2, ORDER_GP2), status: 'development' }), null);
  assert.equal(currentPicker({ ...full, status: 'racing' }), null);
  assert.equal(currentPicker(null), null);
});

// ---------------------------------------------------------------- availability

test('allowedDecks: free decks the pilot never drove; all the free ones when every free deck was driven', () => {
  const gp = deepFreeze(
    draftGp(3, ['anna', 'bruno'], [], {
      driven: { anna: ['anna_1', 'bruno_1'], bruno: [] },
      draftDecks: ['anna_1', 'bruno_1', 'carla_1'],
    })
  );
  assert.deepEqual(allowedDecks(gp, 'anna'), { decks: ['carla_1'], repeat: false });
  assert.deepEqual(allowedDecks(gp, 'bruno'), { decks: ['anna_1', 'bruno_1', 'carla_1'], repeat: false });
  // carla_1 taken: anna drove both the free decks, so she may take either.
  const later = { ...gp, picks: [{ pid: 'bruno', deckId: 'carla_1', at: T, by: 'bruno' }], pickedDeckIds: ['carla_1'] };
  assert.deepEqual(allowedDecks(later, 'anna'), { decks: ['anna_1', 'bruno_1'], repeat: true });
  // Nothing free at all; no pilot → the earlier-GP rule does not apply.
  assert.deepEqual(allowedDecks({ ...gp, pickedDeckIds: ['anna_1', 'bruno_1', 'carla_1'] }, 'anna'), {
    decks: [],
    repeat: false,
  });
  assert.deepEqual(allowedDecks(gp, null).decks, ['anna_1', 'bruno_1', 'carla_1']);
  assert.deepEqual(allowedDecks(null, 'anna'), { decks: [], repeat: false });
});

test('draftableDecks: picked, not in the draft (withdrawn or without a list) and driven decks are unavailable', () => {
  const decks = [
    { id: 'anna_1', active: true },
    { id: 'anna_2', active: false },
    { id: 'bruno_1', active: true },
    { id: 'bruno_2', active: true },
    { id: 'carla_1', active: true },
  ];
  const gp = draftGp(2, ['carla', 'anna'], [['carla', 'bruno_1']], {
    driven: { anna: ['anna_1'] },
    draftDecks: ['anna_1', 'bruno_1', 'carla_1'],
  });
  const reasons = Object.fromEntries(draftableDecks({ decks, gp, pid: 'anna' }).map((x) => [x.deck.id, x.reason]));
  assert.deepEqual(reasons, {
    anna_1: 'Hai già guidato questo mazzo in un GP precedente.',
    anna_2: 'Questo mazzo è stato ritirato.',
    bruno_1: 'Questo mazzo è già stato scelto.',
    bruno_2: 'Questo mazzo non ha una lista per questo GP.',
    carla_1: null,
  });
  // Without a pilot (a spectator) the earlier-GP rule is not applied.
  assert.deepEqual(
    draftableDecks({ decks, gp }).filter((x) => x.available).map((x) => x.deck.id),
    ['anna_1', 'carla_1']
  );
});

test('validatePick: the pilot on turn with an allowed deck, own deck included; Italian reasons otherwise', () => {
  const gp = deepFreeze(
    draftGp(2, ORDER_GP2, [['elena', 'anna_1']], { driven: { dario: ['dario_1', 'carla_2'] } })
  );
  assert.deepEqual(validatePick({ gp, pid: 'dario', deckId: 'dario_2' }), { ok: true, reason: null });
  assert.deepEqual(validatePick({ gp, pid: 'dario', deckId: 'dario_1' }), {
    ok: false,
    reason: 'Hai già guidato questo mazzo in un GP precedente.',
  });
  assert.equal(validatePick({ gp, pid: 'dario', deckId: 'anna_1' }).reason, 'Questo mazzo è già stato scelto.');
  assert.equal(validatePick({ gp, pid: 'carla', deckId: 'carla_1' }).reason, 'Non è il tuo turno.');
  assert.equal(validatePick({ gp, pid: 'dario', deckId: 'zeno_1' }).reason, 'Questo mazzo non ha una lista per questo GP.');
  const withdrawn = { id: 'zeno_1', active: false };
  assert.equal(validatePick({ gp, pid: 'dario', deckId: 'zeno_1', deck: withdrawn }).reason, 'Questo mazzo è stato ritirato.');
  assert.equal(validatePick({ gp, pid: 'dario', deckId: '' }).reason, 'Mazzo non trovato.');
  assert.equal(validatePick({ gp: { ...gp, status: 'racing' }, pid: 'dario', deckId: 'dario_2' }).reason, 'Il draft non è in corso.');
  const full = draftGp(2, ['anna'], [['anna', 'anna_1']]);
  assert.equal(validatePick({ gp: full, pid: 'anna', deckId: 'anna_2' }).reason, 'Tutti i piloti hanno già scelto il mazzo.');
  assert.equal(validatePick({}).reason, 'Il draft non è in corso.');
});

test('validatePick: a pilot who drove every free deck may repeat one', () => {
  const gp = draftGp(4, ['anna', 'bruno'], [['anna', 'carla_1']], {
    driven: { bruno: ['anna_1', 'bruno_1'] },
    draftDecks: ['anna_1', 'bruno_1', 'carla_1'],
  });
  assert.deepEqual(validatePick({ gp, pid: 'bruno', deckId: 'bruno_1' }), { ok: true, reason: null });
});

// ---------------------------------------------------------------- picks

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
  const byOrg = applyPick(gp, { pid: 'dario', deckId: 'dario_2', by: 'org-uid' });
  assert.deepEqual(byOrg.picks[1], { pid: 'dario', deckId: 'dario_2', at: null, by: 'org-uid' });
  assert.equal(applyPick(gp, { pid: 'dario', deckId: 'dario_2' }).picks[1].by, 'dario');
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
  assert.deepEqual(deckByPilotFromPicks(undefined), {});
});
