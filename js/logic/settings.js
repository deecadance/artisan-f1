// League settings: defaults and tolerant normalization, match points included.
// Pure module: no DOM, no network, no clock, inputs are never mutated.

/**
 * @typedef {Object} Settings
 * @property {number} gpCount              Grand Prix in a season.
 * @property {number} decksPerConstructor  Decks every constructor delivers.
 * @property {number} roundsPerGp          Swiss rounds of every GP.
 * @property {number} minMain              Minimum main deck size.
 * @property {number} maxSide              Maximum sideboard size.
 * @property {number} maxCopies            Maximum copies of a card (basic lands exempt).
 * @property {number} maxChanges           Maximum changes per deck between two GPs.
 * @property {string[]} sets               Set codes of the card pool (lowercase).
 * @property {number[]} matchPoints        Points of a match won 2-0, won 2-1, lost 1-2, lost 0-2.
 */

/**
 * Recursively freezes a plain object/array graph.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * Default league settings, deep-frozen. They follow the rulebook: four GPs, two decks per constructor, three rounds
 * per GP, Artisan on Duskmourn / Aetherdrift / Edge of Eternities, 60 + 15 cards, 4 copies, 5 changes per deck
 * between GPs, match points 3 (won 2-0), 2 (won 2-1), 1 (lost 1-2), 0 (lost 0-2).
 * @type {Readonly<Settings>}
 */
export const DEFAULT_SETTINGS = deepFreeze({
  gpCount: 4,
  decksPerConstructor: 2,
  roundsPerGp: 3,
  minMain: 60,
  maxSide: 15,
  maxCopies: 4,
  maxChanges: 5,
  sets: ['dsk', 'dft', 'eoe'],
  matchPoints: [3, 2, 1, 0],
});

// Match points: 4 integers (won 2-0, won 2-1, lost 1-2, lost 0-2), each 0..MAX_MATCH_POINTS, non-increasing.
const MAX_MATCH_POINTS = 1000;

// Integer settings and their minimum accepted value (anything lower falls back to the default).
const INTEGER_FIELDS = Object.freeze({
  gpCount: 1,
  decksPerConstructor: 1,
  roundsPerGp: 1,
  minMain: 1,
  maxSide: 0,
  maxCopies: 1,
  maxChanges: 0,
});

const SET_CODE = /^[a-z0-9]{2,8}$/;
const POINTS_TOKEN = /^\d+(\.\d+)?$/;

/**
 * Coerces a number or a numeric string to an integer (truncating decimals); anything else gives NaN.
 * @param {unknown} value
 * @returns {number}
 */
function toInteger(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value.trim().replace(',', '.'));
  return Number.isFinite(n) ? Math.trunc(n) : NaN;
}

/**
 * Set codes from an array or a "dsk, dft eoe" string: lowercase, alphanumeric, de-duplicated.
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeSets(value) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,;]+/);
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const code = item.trim().toLowerCase();
    if (SET_CODE.test(code) && !out.includes(code)) out.push(code);
  }
  return out.length ? out : [...DEFAULT_SETTINGS.sets];
}

/**
 * Match points from an array of numbers / numeric strings or a string such as "3-2-1-0" or "3, 2, 1, 0":
 * exactly 4 integers (won 2-0, won 2-1, lost 1-2, lost 0-2), each from 0 to 1000, non-increasing. Anything else
 * gives a fresh copy of the default [3, 2, 1, 0].
 * @param {unknown} value
 * @returns {number[]}
 */
export function normalizeMatchPoints(value) {
  let items = null;
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,;\/–—-]+/).filter(Boolean);
  const fallback = () => [...DEFAULT_SETTINGS.matchPoints];
  if (!items || items.length !== 4) return fallback();
  const out = [];
  for (const item of items) {
    let n = NaN;
    if (typeof item === 'number') n = item;
    else if (typeof item === 'string' && POINTS_TOKEN.test(item.trim())) n = Number(item.trim());
    if (!Number.isInteger(n) || n < 0 || n > MAX_MATCH_POINTS) return fallback();
    if (out.length > 0 && n > out[out.length - 1]) return fallback();
    out.push(n);
  }
  return out;
}

/**
 * Returns complete, well-typed settings from a partial or loosely typed object (e.g. form values or a stored
 * league). Missing or invalid values fall back to DEFAULT_SETTINGS; numeric strings are coerced ("4" → 4);
 * `sets` accepts an array or a comma/space separated string; `matchPoints` as in normalizeMatchPoints (leagues
 * created before match points get the default). Unknown fields are dropped, among them the GP points tables
 * (`pointsByPilots`) that leagues of the previous format may still store. The result is a new, unfrozen object.
 * @param {Partial<Settings> | null | undefined} partial
 * @returns {Settings}
 */
export function normalizeSettings(partial) {
  const src = partial && typeof partial === 'object' ? partial : {};
  const out = {};
  for (const [field, min] of Object.entries(INTEGER_FIELDS)) {
    const n = toInteger(src[field]);
    out[field] = Number.isInteger(n) && n >= min ? n : DEFAULT_SETTINGS[field];
  }
  out.sets = normalizeSets(src.sets);
  out.matchPoints = normalizeMatchPoints(src.matchPoints);
  return out;
}
