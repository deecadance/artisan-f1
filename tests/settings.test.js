// Tests for the match points of js/logic/settings.js (the other settings are tested in phases.test.js).
import { test, assert } from './harness.js';
import { DEFAULT_SETTINGS, normalizeMatchPoints, normalizeSettings } from '../js/logic/settings.js';

test('DEFAULT_SETTINGS.matchPoints: 3, 2, 1, 0 and frozen', () => {
  assert.deepEqual(DEFAULT_SETTINGS.matchPoints, [3, 2, 1, 0]);
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS.matchPoints));
  assert.throws(() => {
    DEFAULT_SETTINGS.matchPoints[0] = 9;
  });
});

test('normalizeSettings: matchPoints default is a fresh mutable copy', () => {
  for (const input of [undefined, null, {}, { matchPoints: null }, { matchPoints: 'nope' }]) {
    const s = normalizeSettings(input);
    assert.deepEqual(s.matchPoints, [3, 2, 1, 0]);
    assert.notEqual(s.matchPoints, DEFAULT_SETTINGS.matchPoints);
    assert.ok(!Object.isFrozen(s.matchPoints));
  }
  const s = normalizeSettings({});
  s.matchPoints[0] = 7;
  assert.equal(DEFAULT_SETTINGS.matchPoints[0], 3);
});

test('normalizeMatchPoints: arrays and strings of 4 non-increasing integers ≥ 0', () => {
  assert.deepEqual(normalizeMatchPoints([5, 3, 1, 0]), [5, 3, 1, 0]);
  assert.deepEqual(normalizeMatchPoints(['4', ' 2 ', '1', '0']), [4, 2, 1, 0]);
  assert.deepEqual(normalizeMatchPoints('3-2-1-0'), [3, 2, 1, 0]);
  assert.deepEqual(normalizeMatchPoints('4, 2, 1, 0'), [4, 2, 1, 0]);
  assert.deepEqual(normalizeMatchPoints('3 2 1 1'), [3, 2, 1, 1]);
  assert.deepEqual(normalizeMatchPoints([1, 1, 1, 1]), [1, 1, 1, 1]);
  assert.deepEqual(normalizeMatchPoints([0, 0, 0, 0]), [0, 0, 0, 0]);
  assert.deepEqual(normalizeMatchPoints([1000, 2, 1, 0]), [1000, 2, 1, 0]);
  assert.deepEqual(normalizeMatchPoints(['3.0', 2, 1, 0]), [3, 2, 1, 0]);
});

test('normalizeMatchPoints: anything else falls back to 3, 2, 1, 0', () => {
  const invalid = [
    undefined,
    null,
    42,
    {},
    [],
    [3, 2, 1],
    [3, 2, 1, 0, 0],
    [1, 2, 3, 4],
    [3, 2, 2, 3],
    [3, 2, 1, -1],
    [3, 2.5, 1, 0],
    [3, '2a', 1, 0],
    [3, null, 1, 0],
    [3, NaN, 1, 0],
    [Infinity, 2, 1, 0],
    [1001, 2, 1, 0],
    '3-2-1',
    'tre, due, uno, zero',
  ];
  for (const value of invalid) assert.deepEqual(normalizeMatchPoints(value), [3, 2, 1, 0], JSON.stringify(value));
});

test('normalizeSettings: matchPoints normalized, idempotent, input not mutated', () => {
  const input = Object.freeze({ matchPoints: Object.freeze(['5', '3', '1', '0']), gpCount: '4' });
  const s = normalizeSettings(input);
  assert.deepEqual(s.matchPoints, [5, 3, 1, 0]);
  assert.deepEqual(normalizeSettings(s), s);
  assert.deepEqual(normalizeSettings({ matchPoints: [2, 3, 1, 0] }).matchPoints, [3, 2, 1, 0]);
  // The GP points tables of the previous format are not part of the settings any more.
  assert.ok(!('pointsByPilots' in s));
});
