// Deck development between Grand Prix: changes are counted on the combined 75 (main + sideboard).
// Organizer's decision (REGOLAMENTO.md, "Interpretazioni adottate dall'app"): moving cards between
// main and sideboard is free; only what enters or leaves the 75 counts, changes = max(Σadded, Σremoved).
import { normalizeName } from './cards.js';
import { countCards } from './decklist.js';

/**
 * @typedef {import('./decklist.js').CardEntry} CardEntry
 * @typedef {{ main?: CardEntry[], side?: CardEntry[] }} ListLike
 * @typedef {{
 *   added: CardEntry[], removed: CardEntry[], changes: number,
 *   toMain: CardEntry[], toSide: CardEntry[],
 *   main: { added: CardEntry[], removed: CardEntry[] }, side: { added: CardEntry[], removed: CardEntry[] }
 * }} DecklistDiff
 */

const DEFAULT_MAX_CHANGES = 5;

function positiveQty(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Normalised name → { name, qty }, duplicates merged.
function zoneTotals(entries) {
  const totals = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const qty = positiveQty(entry && entry.qty);
    if (!qty) continue;
    const name = String(entry.name ?? '').trim();
    const key = normalizeName(name);
    const current = totals.get(key);
    totals.set(key, { name: current ? current.name : name, qty: (current ? current.qty : 0) + qty });
  }
  return totals;
}

const qtyIn = (totals, key) => (totals.has(key) ? totals.get(key).qty : 0);

function byName(a, b) {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

/**
 * Differences between two versions of a decklist.
 * `added` / `removed` / `changes` are computed on the combined 75 (main + sideboard merged);
 * `toMain` / `toSide` are the cards that only moved zone; `main` / `side` are the per-zone deltas
 * (for display). A missing `prev` counts as an empty list. Inputs are not modified.
 * @param {ListLike|null} prev
 * @param {ListLike|null} next
 * @returns {DecklistDiff}
 */
export function diffDecklists(prev, next) {
  const before = { main: zoneTotals(prev && prev.main), side: zoneTotals(prev && prev.side) };
  const after = { main: zoneTotals(next && next.main), side: zoneTotals(next && next.side) };
  const keys = new Set([
    ...after.main.keys(), ...after.side.keys(), ...before.main.keys(), ...before.side.keys(),
  ]);

  const added = [];
  const removed = [];
  const toMain = [];
  const toSide = [];
  const main = { added: [], removed: [] };
  const side = { added: [], removed: [] };
  const push = (list, name, qty) => {
    if (qty > 0) list.push({ name, qty });
  };

  for (const key of keys) {
    const name = (after.main.get(key) || after.side.get(key) || before.main.get(key) || before.side.get(key)).name;
    const pm = qtyIn(before.main, key);
    const ps = qtyIn(before.side, key);
    const nm = qtyIn(after.main, key);
    const ns = qtyIn(after.side, key);
    push(added, name, nm + ns - (pm + ps));
    push(removed, name, pm + ps - (nm + ns));
    push(main.added, name, nm - pm);
    push(main.removed, name, pm - nm);
    push(side.added, name, ns - ps);
    push(side.removed, name, ps - ns);
    push(toMain, name, Math.min(nm - pm, ps - ns));
    push(toSide, name, Math.min(ns - ps, pm - nm));
  }

  for (const list of [added, removed, toMain, toSide, main.added, main.removed, side.added, side.removed]) {
    list.sort(byName);
  }
  const changes = Math.max(countCards(added), countCards(removed));
  return { added, removed, changes, toMain, toSide, main, side };
}

const changesWord = (n) => (n === 1 ? 'cambio' : 'cambi');

/**
 * Checks the development limit: at most `settings.maxChanges` (default 5) changes per deck per GP,
 * measured against the previous GP's list. Without a previous list (first version) nothing is
 * counted and `changes` is null.
 * @param {ListLike|null} prev
 * @param {ListLike} next
 * @param {{ maxChanges?: number }} [settings]
 * @returns {{ ok: boolean, changes: number|null, max: number, message: string }}
 */
export function checkChanges(prev, next, settings) {
  const raw = settings && typeof settings === 'object' ? settings.maxChanges : undefined;
  const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  const max = typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : DEFAULT_MAX_CHANGES;
  if (!prev) {
    return { ok: true, changes: null, max, message: 'Prima versione della lista: i cambi non si contano.' };
  }
  const { changes } = diffDecklists(prev, next);
  const ok = changes <= max;
  let message;
  if (!ok) message = `${changes} ${changesWord(changes)}: il massimo è ${max}.`;
  else if (changes === 0) message = 'Nessun cambio rispetto alla lista precedente.';
  else message = `${changes} ${changesWord(changes)} su ${max} consentiti.`;
  return { ok, changes, max, message };
}
