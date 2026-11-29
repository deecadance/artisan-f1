// Artisan legality of a decklist (see REGOLAMENTO.md, "Formato dei mazzi").
import { normalizeName } from './cards.js';

/**
 * @typedef {{ code: string, message: string, card?: string }} Issue
 * @typedef {{ ok: boolean, errors: Issue[], warnings: Issue[], mainCount: number, sideCount: number }} Validation
 */

const DEFAULT_LIMITS = Object.freeze({ minMain: 60, maxSide: 15, maxCopies: 4 });

function limitFrom(settings, key) {
  const raw = settings && typeof settings === 'object' ? settings[key] : undefined;
  let n = Number.NaN;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && raw.trim() !== '') n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_LIMITS[key];
}

function positiveQty(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const cardsWord = (n) => (n === 1 ? 'carta' : 'carte');

function byCardName(a, b) {
  if (a.card.name < b.card.name) return -1;
  return a.card.name > b.card.name ? 1 : 0;
}

function setListText(pool) {
  const codes = Array.isArray(pool.sets) ? pool.sets : [];
  const names = pool.setNames || {};
  return codes.map((code) => names[code] || String(code).toUpperCase()).join(', ');
}

/**
 * Checks a decklist against the Artisan rules of the league:
 * - MAIN_TOO_SMALL: fewer than `settings.minMain` main-deck cards (default 60);
 * - SIDE_TOO_LARGE: more than `settings.maxSide` sideboard cards (default 15);
 * - TOO_MANY_COPIES: more than `settings.maxCopies` copies (default 4) counting main and sideboard
 *   together; basic lands and "any number" cards are exempt;
 * - UNKNOWN_CARD: one error per unknown name (from `unknown`, or a main/side name the pool does
 *   not know), naming the legal sets via `pool.setNames`;
 * - EMPTY: no cards at all (reported alone).
 * Unknown cards count toward the main/sideboard totals. Warning MAIN_LARGE: main deck above the
 * minimum (legal, but often a sideboard that was not separated).
 * @param {{ main?: import('./decklist.js').CardEntry[], side?: import('./decklist.js').CardEntry[],
 *   unknown?: import('./decklist.js').UnknownEntry[] }} list  Usually the resolveDecklist() result.
 * @param {import('./cards.js').Pool} pool
 * @param {{ minMain?: number, maxSide?: number, maxCopies?: number }} [settings]
 * @returns {Validation}
 */
export function validateDeck(list, pool, settings) {
  if (!pool || typeof pool.lookup !== 'function') {
    throw new TypeError('Elenco delle carte non disponibile: impossibile controllare il mazzo.');
  }
  const { main, side, unknown = [] } = list || {};
  const minMain = limitFrom(settings, 'minMain');
  const maxSide = limitFrom(settings, 'maxSide');
  const maxCopies = limitFrom(settings, 'maxCopies');

  let mainCount = 0;
  let sideCount = 0;
  const copies = new Map(); // canonical name → { card, qty } over main + side
  const unknownNames = new Map(); // normalised name → { name, lines }

  const addCount = (zone, qty) => {
    if (zone === 'side') sideCount += qty;
    else mainCount += qty;
  };
  const addUnknown = (rawName, line) => {
    const name = String(rawName ?? '').trim();
    const key = normalizeName(name);
    if (!unknownNames.has(key)) unknownNames.set(key, { name, lines: [] });
    const item = unknownNames.get(key);
    if (Number.isInteger(line) && !item.lines.includes(line)) item.lines.push(line);
  };

  for (const [zone, entries] of [['main', main], ['side', side]]) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const qty = positiveQty(entry && entry.qty);
      if (!qty) continue;
      addCount(zone, qty);
      const card = pool.lookup(String(entry.name ?? ''));
      if (!card) {
        addUnknown(entry.name, entry.line);
        continue;
      }
      const item = copies.get(card.name) || { card, qty: 0 };
      copies.set(card.name, { card, qty: item.qty + qty });
    }
  }
  for (const entry of Array.isArray(unknown) ? unknown : []) {
    const qty = positiveQty(entry && entry.qty);
    if (!qty) continue;
    addCount(entry.zone === 'side' ? 'side' : 'main', qty);
    addUnknown(entry.name, entry.line);
  }

  const errors = [];
  const warnings = [];
  if (mainCount + sideCount === 0) {
    errors.push({ code: 'EMPTY', message: 'La lista è vuota: incolla il main deck e la sideboard.' });
    return { ok: false, errors, warnings, mainCount, sideCount };
  }

  if (mainCount < minMain) {
    errors.push({
      code: 'MAIN_TOO_SMALL',
      message: `Il main deck ha ${mainCount} ${cardsWord(mainCount)}: ne servono almeno ${minMain}.`,
    });
  }
  if (sideCount > maxSide) {
    errors.push({
      code: 'SIDE_TOO_LARGE',
      message: `La sideboard ha ${sideCount} ${cardsWord(sideCount)}: il massimo è ${maxSide}.`,
    });
  }

  const overLimit = [...copies.values()]
    .filter(({ card, qty }) => !card.basic && !card.anyNumber && qty > maxCopies)
    .sort(byCardName);
  for (const { card, qty } of overLimit) {
    errors.push({
      code: 'TOO_MANY_COPIES',
      card: card.name,
      message: `${card.name}: ${qty} copie tra main e sideboard, il massimo è ${maxCopies}.`,
    });
  }

  const sets = setListText(pool);
  for (const { name, lines } of unknownNames.values()) {
    const sorted = lines.slice().sort((a, b) => a - b);
    const where = sorted.length === 0 ? '' : `${sorted.length === 1 ? 'Riga' : 'Righe'} ${sorted.join(', ')}: `;
    errors.push({
      code: 'UNKNOWN_CARD',
      card: name,
      message: `${where}"${name}" non è tra le comuni e non comuni di ${sets}.`,
    });
  }

  if (mainCount > minMain) {
    warnings.push({
      code: 'MAIN_LARGE',
      message: sideCount === 0
        ? `Il main deck ha ${mainCount} carte e la sideboard è vuota: se il mazzo ha una sideboard, separala con una riga vuota o con la riga "Sideboard".`
        : `Il main deck ha ${mainCount} carte, oltre il minimo di ${minMain}: è legale, ma controlla che sia voluto.`,
    });
  }

  return { ok: errors.length === 0, errors, warnings, mainCount, sideCount };
}
