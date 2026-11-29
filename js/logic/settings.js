// League settings: defaults, tolerant normalization and the points table of a GP.
// Pure module: no DOM, no network, no clock, inputs are never mutated.

/**
 * @typedef {Object} Settings
 * @property {number} gpCount              Grand Prix in a season.
 * @property {number} decksPerConstructor  Decks every constructor delivers.
 * @property {number} minMain              Minimum main deck size.
 * @property {number} maxSide              Maximum sideboard size.
 * @property {number} maxCopies            Maximum copies of a card (basic lands exempt).
 * @property {number} maxChanges           Maximum changes per deck between two GPs.
 * @property {string[]} sets               Set codes of the card pool (lowercase).
 * @property {Object<string, number[]>} pointsByPilots  Points by GP position, keyed by number of pilots (string).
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
 * Default league settings, deep-frozen. They follow the rulebook: four GPs, two decks per constructor,
 * Artisan on Duskmourn / Aetherdrift / Edge of Eternities, 60 + 15 cards, 4 copies, 5 changes per deck
 * between GPs, points 10-6-3 (3 pilots), 10-6-3-1 (4 pilots), 10-6-3-1-0 (5 pilots).
 * @type {Readonly<Settings>}
 */
export const DEFAULT_SETTINGS = deepFreeze({
  gpCount: 4,
  decksPerConstructor: 2,
  minMain: 60,
  maxSide: 15,
  maxCopies: 4,
  maxChanges: 5,
  sets: ['dsk', 'dft', 'eoe'],
  pointsByPilots: { '3': [10, 6, 3], '4': [10, 6, 3, 1], '5': [10, 6, 3, 1, 0] },
});

// Integer settings and their minimum accepted value (anything lower falls back to the default).
const INTEGER_FIELDS = Object.freeze({
  gpCount: 1,
  decksPerConstructor: 1,
  minMain: 1,
  maxSide: 0,
  maxCopies: 1,
  maxChanges: 0,
});

// Points tables are accepted for 1..MAX_TABLE_PILOTS pilots.
const MAX_TABLE_PILOTS = 64;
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
 * Parses a points table from an array of numbers/numeric strings or a string such as "10-6-3-1" or
 * "10, 6, 3, 1". Returns null when any entry is not a non-negative number.
 * @param {unknown} value
 * @returns {number[] | null}
 */
function parsePointsTable(value) {
  let items = null;
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,;\/–—-]+/).filter(Boolean);
  if (!items || items.length === 0) return null;
  const out = [];
  for (const item of items) {
    let n = NaN;
    if (typeof item === 'number') n = item;
    else if (typeof item === 'string' && POINTS_TOKEN.test(item.trim())) n = Number(item.trim());
    if (!Number.isFinite(n) || n < 0) return null;
    out.push(n);
  }
  return out;
}

/**
 * Truncates or pads (with 0) a points table to the given length.
 * @param {number[]} table
 * @param {number} length
 * @returns {number[]}
 */
function fitTable(table, length) {
  return Array.from({ length }, (_, i) => (i < table.length ? table[i] : 0));
}

/**
 * Default tables merged with the valid tables of `value` (keys = number of pilots, as strings).
 * @param {unknown} value
 * @returns {Object<string, number[]>}
 */
function normalizePointsByPilots(value) {
  const out = {};
  for (const [key, table] of Object.entries(DEFAULT_SETTINGS.pointsByPilots)) out[key] = [...table];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawKey, rawTable] of Object.entries(value)) {
    const n = Number(String(rawKey).trim());
    if (!Number.isInteger(n) || n < 1 || n > MAX_TABLE_PILOTS) continue;
    const table = parsePointsTable(rawTable);
    if (table) out[String(n)] = fitTable(table, n);
  }
  return out;
}

/**
 * Returns complete, well-typed settings from a partial or loosely typed object (e.g. form values).
 * Missing or invalid values fall back to DEFAULT_SETTINGS; numeric strings are coerced ("4" → 4);
 * `sets` accepts an array or a comma/space separated string; `pointsByPilots` keeps string keys
 * ("4"), accepts tables as arrays or strings ("10-6-3-1"), fits each table to its number of pilots and
 * is merged over the default tables (invalid tables are ignored). Unknown fields are dropped.
 * The result is a new, unfrozen object.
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
  out.pointsByPilots = normalizePointsByPilots(src.pointsByPilots);
  return out;
}

/**
 * Points by GP position for a race with `nPilots` pilots: `settings.pointsByPilots[nPilots]` when
 * defined, otherwise the 4-pilot table truncated or padded with 0. Always `nPilots` long
 * (empty for fewer than one pilot).
 * @param {number} nPilots
 * @param {Partial<Settings>} [settings]
 * @returns {number[]}
 */
export function pointsTableFor(nPilots, settings = DEFAULT_SETTINGS) {
  const n = Number(nPilots);
  if (!Number.isInteger(n) || n < 1) return [];
  const tables = normalizeSettings(settings).pointsByPilots;
  return fitTable(tables[String(n)] || tables['4'], n);
}
