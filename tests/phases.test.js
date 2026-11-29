// Tests for js/logic/settings.js and js/logic/phases.js.
import { test, assert } from './harness.js';
import { DEFAULT_SETTINGS, normalizeSettings, pointsTableFor } from '../js/logic/settings.js';
import {
  GP_STATUS_LABELS,
  newGpDoc,
  isRevealed,
  effectiveVersion,
  canSubmitLists,
} from '../js/logic/phases.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 10, 18, 0); // a fixed "now"

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

// ---------------------------------------------------------------- settings.js

test('DEFAULT_SETTINGS: rulebook values', () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    gpCount: 4,
    decksPerConstructor: 2,
    minMain: 60,
    maxSide: 15,
    maxCopies: 4,
    maxChanges: 5,
    sets: ['dsk', 'dft', 'eoe'],
    pointsByPilots: { '3': [10, 6, 3], '4': [10, 6, 3, 1], '5': [10, 6, 3, 1, 0] },
  });
});

test('DEFAULT_SETTINGS: deep-frozen (object, sets, points tables)', () => {
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.sets));
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.pointsByPilots));
  for (const table of Object.values(DEFAULT_SETTINGS.pointsByPilots)) assert.ok(Object.isFrozen(table));
  assert.throws(() => {
    DEFAULT_SETTINGS.pointsByPilots['4'][0] = 99;
  });
  assert.throws(() => {
    DEFAULT_SETTINGS.gpCount = 7;
  });
  assert.equal(DEFAULT_SETTINGS.pointsByPilots['4'][0], 10);
});

test('normalizeSettings: undefined, null and {} give the defaults as a fresh mutable object', () => {
  for (const input of [undefined, null, {}, 'garbage', 42]) {
    const s = normalizeSettings(input);
    assert.deepEqual(s, DEFAULT_SETTINGS);
    assert.ok(!Object.isFrozen(s));
    assert.notEqual(s.sets, DEFAULT_SETTINGS.sets);
    assert.notEqual(s.pointsByPilots['4'], DEFAULT_SETTINGS.pointsByPilots['4']);
  }
  const s = normalizeSettings();
  s.pointsByPilots['4'][0] = 99;
  assert.equal(DEFAULT_SETTINGS.pointsByPilots['4'][0], 10);
});

test('normalizeSettings: numeric strings are coerced, invalid values fall back to defaults', () => {
  const s = normalizeSettings({
    gpCount: '6',
    decksPerConstructor: ' 3 ',
    minMain: 40,
    maxSide: '0',
    maxCopies: 'abc',
    maxChanges: -2,
  });
  assert.equal(s.gpCount, 6);
  assert.equal(s.decksPerConstructor, 3);
  assert.equal(s.minMain, 40);
  assert.equal(s.maxSide, 0);
  assert.equal(s.maxCopies, 4);
  assert.equal(s.maxChanges, 5);
  const t = normalizeSettings({ gpCount: 0, minMain: '', maxSide: null, maxCopies: true, maxChanges: NaN });
  assert.equal(t.gpCount, 4);
  assert.equal(t.minMain, 60);
  assert.equal(t.maxSide, 15);
  assert.equal(t.maxCopies, 4);
  assert.equal(t.maxChanges, 5);
  assert.equal(normalizeSettings({ gpCount: 5.9 }).gpCount, 5);
  assert.equal(normalizeSettings({ maxChanges: '0' }).maxChanges, 0);
});

test('normalizeSettings: sets from array or string, lowercased and de-duplicated', () => {
  assert.deepEqual(normalizeSettings({ sets: ['DSK', ' dft ', 'dsk', 'eoe'] }).sets, ['dsk', 'dft', 'eoe']);
  assert.deepEqual(normalizeSettings({ sets: 'blb, DSK;fdn  eoe' }).sets, ['blb', 'dsk', 'fdn', 'eoe']);
  assert.deepEqual(normalizeSettings({ sets: [] }).sets, ['dsk', 'dft', 'eoe']);
  assert.deepEqual(normalizeSettings({ sets: '' }).sets, ['dsk', 'dft', 'eoe']);
  // Codes that are not plain alphanumerics are dropped (they end up in Scryfall queries).
  assert.deepEqual(normalizeSettings({ sets: ['dsk', 'a) or (set:x', 42, null] }).sets, ['dsk']);
});

test('normalizeSettings: pointsByPilots keeps string keys, merges defaults, accepts strings', () => {
  const s = normalizeSettings({ pointsByPilots: { 4: ['12', 8, '4', 2], '6': '10-6-3-1-0-0' } });
  assert.deepEqual(Object.keys(s.pointsByPilots), ['3', '4', '5', '6']);
  assert.deepEqual(s.pointsByPilots['4'], [12, 8, 4, 2]);
  assert.deepEqual(s.pointsByPilots['6'], [10, 6, 3, 1, 0, 0]);
  assert.deepEqual(s.pointsByPilots['3'], [10, 6, 3]);
  assert.deepEqual(s.pointsByPilots['5'], [10, 6, 3, 1, 0]);
  assert.deepEqual(normalizeSettings({ pointsByPilots: { '4': '10, 6, 3, 1' } }).pointsByPilots['4'], [10, 6, 3, 1]);
});

test('normalizeSettings: points tables are fitted to their number of pilots; invalid ones ignored', () => {
  const s = normalizeSettings({
    pointsByPilots: {
      '5': [10, 6, 3],
      '3': [10, 6, 3, 1, 0],
      '4': [10, 'x', 3, 1],
      '2': [-1, 0],
      abc: [1, 2],
      '0': [5],
      '7': [],
    },
  });
  assert.deepEqual(s.pointsByPilots['5'], [10, 6, 3, 0, 0]);
  assert.deepEqual(s.pointsByPilots['3'], [10, 6, 3]);
  assert.deepEqual(s.pointsByPilots['4'], [10, 6, 3, 1]);
  assert.deepEqual(Object.keys(s.pointsByPilots), ['3', '4', '5']);
  assert.deepEqual(normalizeSettings({ pointsByPilots: [1, 2, 3] }).pointsByPilots, DEFAULT_SETTINGS.pointsByPilots);
});

test('normalizeSettings: drops unknown fields, does not mutate its input, is idempotent', () => {
  const input = deepFreeze({ gpCount: '5', extra: true, pointsByPilots: { '4': [9, 5, 2, 1] } });
  const s = normalizeSettings(input);
  assert.equal(s.extra, undefined);
  assert.equal(s.gpCount, 5);
  assert.deepEqual(normalizeSettings(s), s);
});

test('pointsTableFor: rulebook tables for 2..8 pilots', () => {
  assert.deepEqual(pointsTableFor(2), [10, 6]);
  assert.deepEqual(pointsTableFor(3), [10, 6, 3]);
  assert.deepEqual(pointsTableFor(4), [10, 6, 3, 1]);
  assert.deepEqual(pointsTableFor(5), [10, 6, 3, 1, 0]);
  assert.deepEqual(pointsTableFor(6), [10, 6, 3, 1, 0, 0]);
  assert.deepEqual(pointsTableFor(7), [10, 6, 3, 1, 0, 0, 0]);
  assert.deepEqual(pointsTableFor(8), [10, 6, 3, 1, 0, 0, 0, 0]);
  for (let n = 2; n <= 8; n += 1) assert.equal(pointsTableFor(n, DEFAULT_SETTINGS).length, n);
});

test('pointsTableFor: league tables, 4-pilot fallback, degenerate sizes', () => {
  const settings = { pointsByPilots: { '4': [12, 8, 4, 2], '6': [15, 10, 6, 3, 1, 0] } };
  assert.deepEqual(pointsTableFor(4, settings), [12, 8, 4, 2]);
  assert.deepEqual(pointsTableFor(6, settings), [15, 10, 6, 3, 1, 0]);
  assert.deepEqual(pointsTableFor(7, settings), [12, 8, 4, 2, 0, 0, 0]);
  assert.deepEqual(pointsTableFor(2, settings), [12, 8]);
  assert.deepEqual(pointsTableFor(5, settings), [10, 6, 3, 1, 0]);
  assert.deepEqual(pointsTableFor(1), [10]);
  assert.deepEqual(pointsTableFor(0), []);
  assert.deepEqual(pointsTableFor(-3), []);
  assert.deepEqual(pointsTableFor(2.5), []);
  assert.deepEqual(pointsTableFor('4'), [10, 6, 3, 1]);
  const t = pointsTableFor(4);
  t[0] = 0;
  assert.deepEqual(pointsTableFor(4), [10, 6, 3, 1]);
});

// ---------------------------------------------------------------- phases.js

test('GP_STATUS_LABELS: Italian labels in phase order', () => {
  assert.deepEqual(GP_STATUS_LABELS, {
    development: 'Sviluppo',
    draft: 'Draft',
    racing: 'Gara',
    completed: 'Concluso',
  });
  assert.deepEqual(Object.keys(GP_STATUS_LABELS), ['development', 'draft', 'racing', 'completed']);
  assert.ok(Object.isFrozen(GP_STATUS_LABELS));
});

test('newGpDoc: every Gp field initialised', () => {
  assert.deepEqual(newGpDoc(1), {
    number: 1,
    status: 'development',
    date: null,
    revealAt: null,
    draftOrder: [],
    dice: null,
    orderMethod: null,
    picks: [],
    pickedDeckIds: [],
    pilots: [],
    deckByPilot: {},
    tiebreaks: [],
    penalties: [],
    final: null,
    startedAt: null,
    completedAt: null,
  });
  assert.equal(newGpDoc('3').number, 3);
  const a = newGpDoc(2);
  const b = newGpDoc(2);
  a.picks.push({ pid: 'anna' });
  assert.deepEqual(b.picks, []);
});

test('newGpDoc: rejects invalid numbers with an Italian error', () => {
  for (const bad of [0, -1, 1.5, 'x', null, undefined]) {
    assert.throws(() => newGpDoc(bad), /Numero del GP non valido/);
  }
});

test('isRevealed: revealAt set and now >= revealAt', () => {
  assert.equal(isRevealed({ revealAt: null }, T0), false);
  assert.equal(isRevealed({}, T0), false);
  assert.equal(isRevealed(null, T0), false);
  assert.equal(isRevealed({ revealAt: T0 + 1 }, T0), false);
  assert.equal(isRevealed({ revealAt: T0 }, T0), true);
  assert.equal(isRevealed({ revealAt: T0 - DAY }, T0), true);
  assert.equal(isRevealed({ revealAt: T0 - DAY }, undefined), false);
});

test('effectiveVersion: highest submitted GP <= gpNumber (string keys)', () => {
  const deck = {
    id: 'anna_1',
    submissions: {
      '1': { fingerprint: 'aa', at: 1, changes: null, mainCount: 60, sideCount: 15, by: 'anna' },
      '3': { fingerprint: 'bb', at: 2, changes: 4, mainCount: 60, sideCount: 15, by: 'anna' },
    },
  };
  assert.equal(effectiveVersion(deck, 1), 1);
  assert.equal(effectiveVersion(deck, 2), 1);
  assert.equal(effectiveVersion(deck, 3), 3);
  assert.equal(effectiveVersion(deck, 4), 3);
  assert.equal(effectiveVersion(deck, '2'), 1);
  assert.equal(effectiveVersion(deck, 0), null);
});

test('effectiveVersion: no submissions, junk keys and empty entries', () => {
  assert.equal(effectiveVersion({ submissions: {} }, 4), null);
  assert.equal(effectiveVersion({}, 4), null);
  assert.equal(effectiveVersion(null, 4), null);
  assert.equal(effectiveVersion({ submissions: { '1': { at: 1 } } }, NaN), null);
  const deck = { submissions: { x: { at: 1 }, '2.5': { at: 1 }, '0': { at: 1 }, '2': { at: 1 }, '4': null } };
  assert.equal(effectiveVersion(deck, 4), 2);
  // Numeric order, not string order ("10" > "9").
  assert.equal(effectiveVersion({ submissions: { '9': {}, '10': {} } }, 12), 10);
});

const LEAGUE = { id: 'lg', status: 'active', currentGp: 2 };

test('canSubmitLists: allowed for the current GP in development before the reveal', () => {
  const gp = { ...newGpDoc(2), revealAt: T0 + DAY };
  assert.deepEqual(canSubmitLists({ league: LEAGUE, gp, now: T0, isAdmin: false }), { ok: true, reason: null });
  const unscheduled = newGpDoc(2);
  assert.deepEqual(canSubmitLists({ league: LEAGUE, gp: unscheduled, now: T0 }), { ok: true, reason: null });
});

test('canSubmitLists: after the reveal only admins', () => {
  const gp = { ...newGpDoc(2), revealAt: T0 - 1 };
  const player = canSubmitLists({ league: LEAGUE, gp, now: T0, isAdmin: false });
  assert.equal(player.ok, false);
  assert.match(player.reason, /già state pubblicate/);
  assert.match(player.reason, /GP 2/);
  assert.deepEqual(canSubmitLists({ league: LEAGUE, gp, now: T0, isAdmin: true }), { ok: true, reason: null });
});

test('canSubmitLists: only for league.currentGp', () => {
  const res = canSubmitLists({ league: LEAGUE, gp: newGpDoc(3), now: T0, isAdmin: true });
  assert.equal(res.ok, false);
  assert.match(res.reason, /solo per il GP in preparazione \(GP 2\)/);
  assert.equal(canSubmitLists({ league: LEAGUE, gp: newGpDoc(1), now: T0, isAdmin: true }).ok, false);
});

test('canSubmitLists: only while the GP is in development (admins too)', () => {
  for (const status of ['draft', 'racing', 'completed']) {
    const gp = { ...newGpDoc(2), status };
    const res = canSubmitLists({ league: LEAGUE, gp, now: T0, isAdmin: true });
    assert.equal(res.ok, false, status);
    assert.match(res.reason, /fase di sviluppo del GP 2 è chiusa/);
  }
});

test('canSubmitLists: league must be active; missing league or GP', () => {
  const finished = { ...LEAGUE, status: 'finished' };
  const res = canSubmitLists({ league: finished, gp: newGpDoc(2), now: T0, isAdmin: true });
  assert.equal(res.ok, false);
  assert.match(res.reason, /campionato è concluso/);
  assert.deepEqual(canSubmitLists({ league: null, gp: newGpDoc(2), now: T0 }), {
    ok: false,
    reason: 'Campionato non trovato.',
  });
  assert.deepEqual(canSubmitLists({ league: LEAGUE, gp: null, now: T0 }), { ok: false, reason: 'GP non trovato.' });
  assert.equal(canSubmitLists().ok, false);
});

test('canSubmitLists: does not mutate its inputs', () => {
  const league = deepFreeze({ ...LEAGUE });
  const gp = deepFreeze({ ...newGpDoc(2), revealAt: T0 + DAY });
  assert.equal(canSubmitLists({ league, gp, now: T0 }).ok, true);
});
