// Card pool: name normalisation, pool lookups, Scryfall URLs, card categories and pool loading.
// Everything here is pure except loadPool(), which (by design) reads the network and localStorage
// when the league uses sets other than the bundled ones.
import bundled from '../../data/cardpool.js';

/**
 * @typedef {Object} PoolCard
 * @property {string} name        Canonical (Scryfall) name; multi-face cards use " // " ("Front // Back").
 * @property {string[]} [faces]   Face names of a multi-face card (e.g. both doors of a Room).
 * @property {string} set         Lower-case set code of the printing that decides legality.
 * @property {string} rarity      'common' | 'uncommon'.
 * @property {number} cmc
 * @property {string} colors      Colour letters in WUBRG order, '' for colourless (e.g. 'WU').
 * @property {string} type        Type line (multi-face: "Front type // Back type").
 * @property {string} cost        Mana cost of the card or of its front face, '' if none.
 * @property {string} id          Scryfall id (used for image URLs).
 * @property {boolean} basic      Basic land (exempt from the copy limit).
 * @property {boolean} anyNumber  "A deck can have any number of cards named ..." (exempt from the copy limit).
 */

/**
 * @typedef {Object} PoolData  Shape of the data/cardpool.js default export.
 * @property {string[]} sets
 * @property {Object<string, string>} setNames
 * @property {string[]} [rarities]
 * @property {string} [generatedAt]
 * @property {PoolCard[]} cards
 */

/**
 * @typedef {Object} Pool
 * @property {string[]} sets                     Lower-case set codes, in league order.
 * @property {Object<string, string>} setNames   Set code → full English set name.
 * @property {number} size                       Number of distinct cards.
 * @property {(name: string) => (PoolCard|null)} lookup  Finds a card by full name or face name.
 * @property {(name: string) => boolean} has
 * @property {() => PoolCard[]} all              A fresh array with every card, in data order.
 */

// ---------------------------------------------------------------------------------------------
// Name normalisation

// ‘ ’ ‚ ‛ prime, modifier apostrophe, acute accent, backtick.
const SINGLE_QUOTES = /[\u{2018}\u{2019}\u{201A}\u{201B}\u{2032}\u{2BC}\xB4\x60]/gu;
// “ ” „ ‟ double prime, « ».
const DOUBLE_QUOTES = /[\u{201C}\u{201D}\u{201E}\u{201F}\u{2033}\xAB\xBB]/gu;
// Unicode hyphens and dashes (en dash, em dash...) and the minus sign.
const DASHES = /[\u{2010}-\u{2015}\u{2212}]/gu;
const COMBINING_MARKS = /\p{M}+/gu;

/**
 * Normalises a card name for comparisons: NFKD with diacritics stripped, "æ" → "ae", lower case,
 * curly quotes → straight quotes, en/em dashes → "-", any "/" or "//" face separator → " // ",
 * whitespace collapsed and trimmed.
 * @param {string} name
 * @returns {string}
 */
export function normalizeName(name) {
  if (name === null || name === undefined) return '';
  return String(name)
    // Acute accents and primes are mapped before NFKD, which would turn "´" into a space + accent.
    .replace(SINGLE_QUOTES, "'")
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(/\xE6/g, 'ae') // æ
    .replace(/\u{153}/gu, 'oe') // œ
    .replace(SINGLE_QUOTES, "'")
    .replace(DOUBLE_QUOTES, '"')
    .replace(DASHES, '-')
    .replace(/\s*\/+\s*/g, ' // ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Last-resort key that ignores punctuation and spacing ("Widows Walk" → "widowswalk").
function looseKey(normalized) {
  return normalized.replace(/[^a-z0-9]+/g, '');
}

// ---------------------------------------------------------------------------------------------
// Pool

function faceNamesOf(card) {
  if (Array.isArray(card.faces) && card.faces.length > 0) return card.faces.map((f) => String(f));
  return card.name.includes('//') ? card.name.split('//').map((f) => f.trim()).filter(Boolean) : [];
}

function freezeCard(card) {
  const copy = { ...card };
  if (Array.isArray(card.faces)) copy.faces = Object.freeze(card.faces.map((f) => String(f)));
  return Object.freeze(copy);
}

/**
 * Builds a lookup structure over a card pool.
 * Lookup matches the full name and every face name; on collisions full names win over face names
 * and front faces win over the other faces. As a fallback it ignores punctuation and spacing
 * (only when that is unambiguous) and accepts the faces of a multi-face card in any order.
 * The input is not modified: the pool holds frozen copies of the cards.
 * @param {PoolData} data  The data/cardpool.js default export (or the same shape).
 * @returns {Pool}
 */
export function createPool(data) {
  if (!data || !Array.isArray(data.cards)) {
    throw new TypeError('Elenco delle carte non valido.');
  }
  const cards = Object.freeze(
    data.cards
      .filter((c) => c && typeof c.name === 'string' && c.name.trim() !== '')
      .map(freezeCard)
  );

  const declaredSets = Array.isArray(data.sets) && data.sets.length > 0
    ? data.sets
    : cards.map((c) => c.set).filter(Boolean);
  const sets = Object.freeze([...new Set(declaredSets.map((s) => String(s).toLowerCase()))]);
  const names = data.setNames || {};
  const setNames = {};
  for (const code of sets) {
    const name = names[code] || names[code.toUpperCase()];
    setNames[code] = name ? String(name) : code.toUpperCase();
  }
  Object.freeze(setNames);

  // Index levels by priority: full names, then front faces, then the other faces.
  const levels = [
    cards.map((c) => [c, c.name]),
    cards.flatMap((c) => {
      const faces = faceNamesOf(c);
      return faces.length > 0 ? [[c, faces[0]]] : [];
    }),
    cards.flatMap((c) => faceNamesOf(c).slice(1).map((f) => [c, f])),
  ];
  const exact = new Map();
  const loose = new Map(); // loose key → card, or null when ambiguous
  for (const level of levels) {
    const looseHere = new Map();
    for (const [card, name] of level) {
      const key = normalizeName(name);
      if (!key) continue;
      if (!exact.has(key)) exact.set(key, card);
      const lk = looseKey(key);
      if (!lk || loose.has(lk)) continue;
      if (!looseHere.has(lk)) looseHere.set(lk, card);
      else if (looseHere.get(lk) !== card) looseHere.set(lk, null);
    }
    for (const [lk, card] of looseHere) loose.set(lk, card);
  }

  function findSingle(key) {
    const hit = exact.get(key);
    if (hit) return hit;
    const lk = looseKey(key);
    return (lk && loose.get(lk)) || null;
  }

  function lookup(name) {
    if (typeof name !== 'string') return null;
    const key = normalizeName(name);
    if (!key) return null;
    const hit = findSingle(key);
    if (hit) return hit;
    // "Locker Room // Bottomless Pool": every part must point to the same multi-face card.
    if (key.includes(' // ')) {
      const parts = key.split(' // ').filter(Boolean);
      const found = parts.map(findSingle);
      const card = found[0];
      if (parts.length > 1 && card && faceNamesOf(card).length > 1 && found.every((c) => c === card)) return card;
    }
    return null;
  }

  return Object.freeze({
    sets,
    setNames,
    size: cards.length,
    lookup,
    has: (name) => lookup(name) !== null,
    all: () => cards.slice(),
  });
}

// ---------------------------------------------------------------------------------------------
// Scryfall URLs

/**
 * Scryfall CDN image of the card's front face.
 * @param {PoolCard} card
 * @param {string} [version='normal']  'small' | 'normal' | 'large' | 'png' | 'art_crop' | 'border_crop'.
 * @returns {string} '' when the card has no id.
 */
export function imageUrl(card, version = 'normal') {
  const id = card && card.id ? String(card.id) : '';
  if (id.length < 2) return '';
  const ext = version === 'png' ? 'png' : 'jpg';
  return `https://cards.scryfall.io/${version}/front/${id[0]}/${id[1]}/${id}.${ext}`;
}

/**
 * Scryfall exact-name search page for a card.
 * @param {string|PoolCard} name  A card name (or a card object).
 * @returns {string}
 */
export function scryfallSearchUrl(name) {
  const value = name && typeof name === 'object' ? name.name : name;
  const clean = String(value ?? '').replace(/"/g, '').trim();
  return `https://scryfall.com/search?q=${encodeURIComponent(`!"${clean}"`)}`;
}

// ---------------------------------------------------------------------------------------------
// Categories

/** Display order of card categories. */
export const CATEGORY_ORDER = Object.freeze([
  'creature', 'planeswalker', 'battle', 'instant', 'sorcery', 'artifact', 'enchantment', 'land', 'other',
]);

/** Italian (plural) labels of the card categories. */
export const CATEGORY_LABELS = Object.freeze({
  creature: 'Creature',
  planeswalker: 'Planeswalker',
  battle: 'Battaglie',
  instant: 'Istantanei',
  sorcery: 'Stregonerie',
  artifact: 'Artefatti',
  enchantment: 'Incantesimi',
  land: 'Terre',
  other: 'Altro',
});

const CATEGORY_PRIORITY = ['land', 'creature', 'planeswalker', 'battle', 'instant', 'sorcery', 'artifact', 'enchantment'];

/**
 * Category of a card from its front-face type line. Precedence: Land, Creature, Planeswalker,
 * Battle, Instant, Sorcery, Artifact, Enchantment; anything else is 'other'.
 * @param {PoolCard|string} card  A card (or directly a type line).
 * @returns {'creature'|'planeswalker'|'battle'|'instant'|'sorcery'|'artifact'|'enchantment'|'land'|'other'}
 */
export function cardCategory(card) {
  const type = typeof card === 'string' ? card : (card && typeof card.type === 'string' ? card.type : '');
  const front = type.split('//')[0];
  // Only supertypes and card types count: subtypes follow the dash ("Creature — Sorcerer").
  const types = front.split(/\s[\u{2014}\u{2013}-]\s/u)[0].toLowerCase().split(/\s+/);
  return CATEGORY_PRIORITY.find((t) => types.includes(t)) || 'other';
}

// ---------------------------------------------------------------------------------------------
// Pool loading

const SCRYFALL_SEARCH_API = 'https://api.scryfall.com/cards/search';
const SCRYFALL_API_PREFIX = 'https://api.scryfall.com/';
const CACHE_PREFIX = 'af1.pool.';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_DELAY_MS = 120;
const MAX_PAGES = 60;
const ANY_NUMBER_TEXT = 'A deck can have any number of cards named';

let bundledPool = null;
const remotePools = new Map(); // cache key → Promise<Pool> (only for the real network/storage)

// ['DSK', ' dft '] or 'dsk, dft' → ['dsk', 'dft'] (deduplicated, order kept).
function normalizeSetCodes(sets) {
  let list = [];
  if (typeof sets === 'string') list = sets.split(/[\s,;]+/);
  else if (Array.isArray(sets)) list = sets;
  const codes = [];
  for (const raw of list) {
    const code = String(raw ?? '').trim().toLowerCase();
    if (!code) continue;
    if (!/^[a-z0-9]{2,8}$/.test(code)) throw new Error(`Codice set non valido: "${String(raw).trim()}".`);
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

function sameSets(a, b) {
  return a.length === b.length && a.every((code) => b.includes(code));
}

function getBundledPool() {
  if (!bundledPool) bundledPool = createPool(bundled);
  return bundledPool;
}

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null; // storage disabled (privacy settings, sandboxed frame...)
  }
}

function defaultFetch() {
  return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readCache(storage, key, now) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || typeof entry.savedAt !== 'number' || !entry.data
      || !Array.isArray(entry.data.cards) || entry.data.cards.length === 0) return null;
    const age = now - entry.savedAt;
    return { data: entry.data, fresh: age >= 0 && age < CACHE_TTL_MS };
  } catch {
    return null;
  }
}

function writeCache(storage, key, entry) {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(entry));
  } catch {
    // Quota exceeded or storage disabled: the pool simply is not cached.
  }
}

async function fetchJson(fetchFn, url, { firstPage }) {
  let response;
  try {
    response = await fetchFn(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw new Error('Impossibile contattare Scryfall: controlla la connessione e riprova.');
  }
  // Scryfall answers 404 to the first page when no card matches the query.
  if (response.status === 404 && firstPage) return { data: [], has_more: false };
  if (!response.ok) {
    if (response.status === 429) throw new Error('Troppe richieste a Scryfall: riprova tra qualche minuto.');
    if (response.status === 400) throw new Error('Scryfall non ha accettato la ricerca: controlla i codici dei set.');
    throw new Error(`Scryfall ha risposto con un errore (${response.status}): riprova più tardi.`);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('Risposta di Scryfall non leggibile: riprova più tardi.');
  }
  if (!body || typeof body !== 'object' || body.object === 'error') {
    throw new Error('Risposta di Scryfall non valida: riprova più tardi.');
  }
  return body;
}

function colorString(printing) {
  let colors = [];
  if (Array.isArray(printing.colors)) colors = printing.colors;
  else if (Array.isArray(printing.card_faces)) {
    colors = printing.card_faces.flatMap((f) => (f && Array.isArray(f.colors) ? f.colors : []));
  }
  return [...'WUBRG'].filter((c) => colors.includes(c)).join('');
}

// Same mapping as scripts/build-cardpool.ps1.
function toPoolCard(printing) {
  const name = String(printing.name);
  const faces = Array.isArray(printing.card_faces) ? printing.card_faces.filter(Boolean) : [];
  const type = printing.type_line
    ? String(printing.type_line)
    : faces.map((f) => f.type_line || '').join(' // ');
  let cost = '';
  if (printing.mana_cost) cost = String(printing.mana_cost);
  else if (faces[0] && faces[0].mana_cost) cost = String(faces[0].mana_cost);
  const oracle = printing.oracle_text
    ? String(printing.oracle_text)
    : faces.map((f) => f.oracle_text || '').join('\n');
  const card = { name };
  if (faces.length > 0 && name.includes(' // ')) card.faces = faces.map((f) => String(f.name || ''));
  return Object.assign(card, {
    set: String(printing.set || '').toLowerCase(),
    rarity: String(printing.rarity || ''),
    cmc: Number(printing.cmc) || 0,
    colors: colorString(printing),
    type,
    cost,
    id: String(printing.id || ''),
    basic: type.startsWith('Basic Land'),
    anyNumber: oracle.includes(ANY_NUMBER_TEXT),
  });
}

function buildPoolData(codes, printings, now) {
  const setOrder = new Map(codes.map((code, i) => [code, i]));
  const best = new Map(); // name → { rank, setIndex, card }
  const foundNames = {};
  for (const p of printings) {
    if (!p || p.booster !== true) continue; // promo / showcase / starter-kit printings never decide legality
    const set = String(p.set || '').toLowerCase();
    const rarity = String(p.rarity || '');
    const name = String(p.name || '').trim();
    if (!setOrder.has(set) || (rarity !== 'common' && rarity !== 'uncommon') || !name) continue;
    if (!foundNames[set] && p.set_name) foundNames[set] = String(p.set_name);
    const rank = rarity === 'common' ? 0 : 1;
    const setIndex = setOrder.get(set);
    const prev = best.get(name);
    if (prev && (prev.rank < rank || (prev.rank === rank && prev.setIndex <= setIndex))) continue;
    best.set(name, { rank, setIndex, card: toPoolCard({ ...p, name }) });
  }
  const cards = [...best.values()].map((v) => v.card);
  const missing = codes.filter((code) => !cards.some((c) => c.set === code));
  if (missing.length > 0) {
    const list = missing.map((c) => c.toUpperCase()).join(', ');
    throw new Error(`Nessuna carta comune o non comune trovata per ${list}: controlla i codici dei set.`);
  }
  const setNames = {};
  for (const code of codes) setNames[code] = foundNames[code] || code.toUpperCase();
  return {
    sets: codes.slice(),
    setNames,
    rarities: ['common', 'uncommon'],
    generatedAt: new Date(now).toISOString().slice(0, 10),
    cards,
  };
}

async function downloadPoolData(codes, fetchFn, sleep, now) {
  if (typeof fetchFn !== 'function') {
    throw new Error('Impossibile scaricare le carte: questo browser non permette richieste di rete.');
  }
  const query = `(${codes.map((c) => `set:${c}`).join(' or ')}) (rarity:common or rarity:uncommon) game:paper`;
  // unique=prints (not unique=cards): the booster printing must be found even when the card also
  // has promo or showcase printings in the same set, exactly like scripts/build-cardpool.ps1.
  let url = `${SCRYFALL_SEARCH_API}?unique=prints&order=name&q=${encodeURIComponent(query)}`;
  const printings = [];
  for (let page = 0; url; page += 1) {
    if (page >= MAX_PAGES) throw new Error('Scryfall ha restituito troppi risultati: riprova più tardi.');
    if (page > 0) await sleep(PAGE_DELAY_MS); // Scryfall asks for 50-100 ms between requests
    const body = await fetchJson(fetchFn, url, { firstPage: page === 0 });
    if (Array.isArray(body.data)) printings.push(...body.data);
    const next = body.has_more && typeof body.next_page === 'string' ? body.next_page : null;
    url = next && next.startsWith(SCRYFALL_API_PREFIX) ? next : null;
  }
  return buildPoolData(codes, printings, now);
}

async function loadRemotePool(codes, options) {
  const {
    fetch: fetchFn = defaultFetch(),
    storage = defaultStorage(),
    now = Date.now(),
    sleep = defaultSleep,
  } = options;
  const cacheKey = CACHE_PREFIX + [...codes].sort().join(',');
  const cached = readCache(storage, cacheKey, now);
  if (cached && cached.fresh) return createPool({ ...cached.data, sets: codes });
  let data;
  try {
    data = await downloadPoolData(codes, fetchFn, sleep, now);
  } catch (err) {
    if (cached) return createPool({ ...cached.data, sets: codes }); // stale copy beats no pool at all
    throw err;
  }
  writeCache(storage, cacheKey, { savedAt: now, data });
  return createPool(data);
}

/**
 * Loads the legal card pool for the given sets.
 * - The bundled sets (data/cardpool.js, compared ignoring order and case), or no sets at all,
 *   resolve to the bundled pool, created once and memoised.
 * - Other sets are downloaded from Scryfall (commons and uncommons, paper, booster printings only,
 *   one entry per name preferring the common printing) and cached in localStorage under
 *   "af1.pool.<codes>" for 7 days; an expired copy is still used if Scryfall cannot be reached.
 * @param {string[]|string} [sets]  Set codes, e.g. ['dsk', 'dft', 'eoe'].
 * @param {Object} [options]  Injection points for tests: { fetch, storage, now (ms), sleep(ms) }.
 *   When any is given, nothing is memoised in memory.
 * @returns {Promise<Pool>}
 * @throws {Error} Italian message when the pool cannot be downloaded or a set code is invalid.
 */
export async function loadPool(sets, options = {}) {
  const codes = normalizeSetCodes(sets);
  if (codes.length === 0 || sameSets(codes, normalizeSetCodes(bundled.sets))) return getBundledPool();
  const opts = options || {};
  const injected = ['fetch', 'storage', 'now', 'sleep'].some((k) => opts[k] !== undefined);
  if (injected) return loadRemotePool(codes, opts);
  const key = [...codes].sort().join(',');
  if (!remotePools.has(key)) {
    const promise = loadRemotePool(codes, opts);
    remotePools.set(key, promise);
    promise.catch(() => remotePools.delete(key)); // allow a retry after a failure
  }
  return remotePools.get(key);
}
