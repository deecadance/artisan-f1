// Decklist display shared by deck pages, the deck editor and the GP pages: grouped by card type, mana costs,
// card preview (mouse hover; a tap or click opens the card modal), mana curve, stats and version diffs.
import { html, useEffect, useMemo, useState } from './preact.js';
import { CATEGORY_LABELS, CATEGORY_ORDER, cardCategory, imageUrl, scryfallSearchUrl } from '../logic/cards.js';
// api.getDecklist already drops malformed entries; the helpers that run during render skip them too (cardEntries).
import { cardEntries, serializeDecklist } from '../logic/decklist.js';
import { Button, ColorPips, CopyButton, ManaCost, Modal } from './components.js';
import { plural } from './format.js';
import { Icon } from './icons.js';

const cx = (...parts) => parts.filter(Boolean).join(' ');

/* ---------------------------------------------------------------- card preview (desktop hover) */

const previewListeners = new Set();
let preview = null; // { card, x, y }
const setPreview = (value) => {
  preview = value;
  previewListeners.forEach((fn) => fn());
};

/** Mounted once at the app root (js/ui/app.js): floating card image that follows the pointer. */
export function CardPreviewLayer() {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    previewListeners.add(fn);
    return () => previewListeners.delete(fn);
  }, []);
  if (!preview || !preview.card?.id) return null;
  const width = 244;
  const height = 340;
  const left = Math.min(preview.x + 18, window.innerWidth - width - 8);
  const top = Math.max(8, Math.min(preview.y - height / 2, window.innerHeight - height - 8));
  return html`<img class="card-preview" src=${imageUrl(preview.card, 'normal')} alt=${preview.card.name} style=${`left:${left}px;top:${top}px`} />`;
}

/** Hides the floating preview when the list that triggered it goes away. */
function useClearPreviewOnUnmount() {
  useEffect(() => () => setPreview(null), []);
}

/* ---------------------------------------------------------------- helpers */

/**
 * Groups resolved entries ({ name, qty }) by card category using the pool; malformed entries are skipped.
 * @returns {{ key: string, label: string, count: number, entries: Array<{ name, qty, card }> }[]}
 */
export function groupEntries(entries, pool) {
  const groups = new Map();
  for (const e of cardEntries(entries)) {
    const card = pool ? pool.lookup(e.name) : null;
    const key = card ? cardCategory(card) : 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...e, card });
  }
  const order = [...CATEGORY_ORDER, ...[...groups.keys()].filter((k) => !CATEGORY_ORDER.includes(k))];
  return order
    .filter((k) => groups.has(k))
    .map((key) => {
      const list = groups.get(key).sort((a, b) => (a.card?.cmc ?? 99) - (b.card?.cmc ?? 99) || a.name.localeCompare(b.name));
      return { key, label: CATEGORY_LABELS[key] || 'Altro', count: list.reduce((s, e) => s + e.qty, 0), entries: list };
    });
}

/** Mana curve buckets of the non-land main deck: [{ label, count }] for 0..6 and 7+ (malformed entries skipped). */
export function manaCurve(main, pool) {
  const buckets = Array.from({ length: 8 }, (_, i) => ({ label: i === 7 ? '7+' : String(i), count: 0 }));
  for (const e of cardEntries(main)) {
    const card = pool?.lookup(e.name);
    if (!card || cardCategory(card) === 'land') continue;
    const cmc = Math.min(7, Math.max(0, Math.floor(card.cmc || 0)));
    buckets[cmc].count += e.qty;
  }
  return buckets;
}

/** Quick stats of a list: { creatures, spells, lands, mainCount, sideCount, colors } (malformed entries skipped). */
export function deckStats(list, pool) {
  let creatures = 0;
  let lands = 0;
  let spells = 0;
  const colors = new Set();
  for (const e of cardEntries(list?.main)) {
    const card = pool?.lookup(e.name);
    const cat = card ? cardCategory(card) : 'other';
    if (cat === 'land') lands += e.qty;
    else if (cat === 'creature') creatures += e.qty;
    else spells += e.qty;
    if (card && !card.basic) for (const c of card.colors || '') colors.add(c);
  }
  const count = (arr) => cardEntries(arr).reduce((s, e) => s + e.qty, 0);
  return {
    creatures,
    spells,
    lands,
    mainCount: count(list?.main),
    sideCount: count(list?.side),
    colors: 'WUBRG'.split('').filter((c) => colors.has(c)).join(''),
  };
}

/* ---------------------------------------------------------------- components */

function CardLine({ entry, mark, onOpen }) {
  const { card } = entry;
  // The floating preview follows real mouse pointers only: a tap on a phone also fires compatibility mouse
  // events, and the preview would then cover the card modal that the same tap opens.
  const showPreview = (e) => {
    if (card && e.pointerType === 'mouse') setPreview({ card, x: e.clientX, y: e.clientY });
  };
  const open = () => {
    setPreview(null);
    onOpen(entry);
  };
  return html`<div
    class=${cx('card-line', mark)}
    onPointerEnter=${showPreview}
    onPointerMove=${(e) => preview && showPreview(e)}
    onPointerLeave=${() => setPreview(null)}
    onClick=${open}
    role="button"
    tabindex="0"
    onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open())}
    title=${card ? `${card.name} — ${card.type}` : `${entry.name} (non trovata nel pool)`}
  >
    <span class="qty">${mark === 'removed' ? '−' : mark === 'added' ? '+' : ''}${entry.qty}</span>
    <span class="name">${entry.name}</span>
    ${card && html`<${ManaCost} cost=${card.cost} />`}
    ${!card && html`<${Icon} name="alert" size=${14} title="Carta non riconosciuta" />`}
  </div>`;
}

function CardModal({ entry, onClose }) {
  if (!entry) return null;
  const { card } = entry;
  return html`<${Modal}
    title=${entry.name}
    onClose=${onClose}
    footer=${html`<${Button} size="sm" variant="secondary" icon="external" href=${scryfallSearchUrl(entry.name)} target="_blank" rel="noopener">Apri su Scryfall</${Button}>
      <${Button} size="sm" variant="primary" onClick=${onClose}>Chiudi</${Button}>`}
  >
    ${card
      ? html`<div class="stack-sm" style="align-items:center">
          <img src=${imageUrl(card, 'large')} alt=${card.name} style="width:min(340px,100%);border-radius:14px" />
          <div class="small muted center">${card.type} · ${card.rarity === 'common' ? 'Comune' : 'Non comune'} · ${card.set.toUpperCase()}</div>
        </div>`
      : html`<p>Questa carta non è nel pool Artisan (comuni e non comuni dei set del campionato).</p>`}
  </${Modal}>`;
}

/**
 * Grouped decklist.
 * @param {{ list: { main, side }, pool, wide?: boolean, removed?: Array<{name, qty}>, added?: Set<string>, showSide?: boolean }} props
 *   added: names to highlight as new; removed: entries to show struck through (version diff).
 */
export function DecklistView({ list, pool, wide = false, added = null, removed = null, showSide = true }) {
  useClearPreviewOnUnmount();
  const [open, setOpen] = useState(null);
  const mainGroups = useMemo(() => groupEntries(list?.main, pool), [list, pool]);
  const sideGroups = useMemo(() => groupEntries(list?.side, pool), [list, pool]);
  const removedEntries = useMemo(() => (removed || []).map((e) => ({ ...e, card: pool?.lookup(e.name) || null })), [removed, pool]);
  const count = (groups) => groups.reduce((s, g) => s + g.count, 0);
  if (!list) return null;
  const markOf = (name) => (added && added.has(name) ? 'added' : null);
  return html`<div class="stack-sm">
    <div class=${cx('decklist', wide && 'decklist-wide')}>
      ${mainGroups.map(
        (g) => html`<div class="decklist-group" key=${g.key}>
          <h4><span>${g.label}</span><span class="num">${g.count}</span></h4>
          ${g.entries.map((e) => html`<${CardLine} key=${e.name} entry=${e} mark=${markOf(e.name)} onOpen=${setOpen} />`)}
        </div>`
      )}
      ${showSide &&
      sideGroups.length > 0 &&
      html`<div class="decklist-group">
        <h4><span>Sideboard</span><span class="num">${count(sideGroups)}</span></h4>
        ${sideGroups.flatMap((g) => g.entries).map((e) => html`<${CardLine} key=${`sb-${e.name}`} entry=${e} mark=${markOf(e.name)} onOpen=${setOpen} />`)}
      </div>`}
      ${removedEntries.length > 0 &&
      html`<div class="decklist-group">
        <h4><span>Tolte rispetto al GP precedente</span><span class="num">${removedEntries.reduce((s, e) => s + e.qty, 0)}</span></h4>
        ${removedEntries.map((e) => html`<${CardLine} key=${`rm-${e.name}`} entry=${e} mark="removed" onOpen=${setOpen} />`)}
      </div>`}
    </div>
    ${open && html`<${CardModal} entry=${open} onClose=${() => setOpen(null)} />`}
  </div>`;
}

/** Bar chart of the mana curve (non-land main deck). */
export function ManaCurve({ list, pool }) {
  const buckets = useMemo(() => manaCurve(list?.main, pool), [list, pool]);
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return html`<div class="curve" role="img" aria-label=${`Curva di mana: ${buckets.map((b) => `${b.label}: ${b.count}`).join(', ')}`}>
    ${buckets.map(
      (b) => html`<div class="curve-bar" key=${b.label}>
        <span class="num">${b.count || ''}</span>
        <div class="curve-fill" style=${`height:${(b.count / max) * 100}%`}></div>
        <span>${b.label}</span>
      </div>`
    )}
  </div>`;
}

/** One-line summary: colours, creatures/spells/lands, main/side counts. */
export function DeckSummary({ list, pool }) {
  const s = useMemo(() => deckStats(list, pool), [list, pool]);
  return html`<div class="row small">
    <${ColorPips} colors=${s.colors} />
    <span><strong class="num">${s.mainCount}</strong> main</span>
    <span class="muted">·</span>
    <span><strong class="num">${s.sideCount}</strong> side</span>
    <span class="muted">·</span>
    <span>
      ${`${plural(s.creatures, 'creatura', 'creature')}, ${plural(s.spells, 'altra magia', 'altre magie')}, ${plural(s.lands, 'terra', 'terre')}`}
    </span>
  </div>`;
}

/** "Copia lista" button producing an Arena/Endstep style text export (the entries DecklistView shows). */
export function CopyListButton({ list, label = 'Copia lista per Endstep', size = 'sm' }) {
  if (!list) return null;
  const text = serializeDecklist({ main: cardEntries(list.main), side: cardEntries(list.side) });
  return html`<${CopyButton} text=${text} label=${label} copiedLabel="Lista copiata!" size=${size} />`;
}

/**
 * Changes between two versions (output of diffDecklists from js/logic/changes.js).
 * @param {{ diff: { added, removed, changes, toMain, toSide }, max?: number }} props
 */
export function DiffView({ diff, max }) {
  if (!diff) return null;
  const line = (e, sign) => html`<li key=${sign + e.name}><span class="num strong">${sign}${e.qty}</span> ${e.name}</li>`;
  const over = max != null && diff.changes > max;
  return html`<div class="stack-sm">
    <div class="row">
      <span class=${cx('badge', over ? 'badge-danger' : diff.changes ? 'badge-info' : 'badge-ok')}>
        ${diff.changes} ${diff.changes === 1 ? 'cambio' : 'cambi'}${max != null ? ` su ${max}` : ''}
      </span>
      ${(diff.toMain?.length || diff.toSide?.length) > 0 && html`<span class="small muted">Gli spostamenti tra main e sideboard non contano.</span>`}
    </div>
    ${(diff.added?.length > 0 || diff.removed?.length > 0) &&
    html`<div class="grid-2">
      <div>
        <div class="small strong" style="color:var(--ok)">Entrano</div>
        <ul class="small" style="margin:4px 0 0;padding-left:18px">${(diff.added || []).map((e) => line(e, '+'))}</ul>
      </div>
      <div>
        <div class="small strong" style="color:var(--danger)">Escono</div>
        <ul class="small" style="margin:4px 0 0;padding-left:18px">${(diff.removed || []).map((e) => line(e, '−'))}</ul>
      </div>
    </div>`}
    ${(diff.toMain?.length > 0 || diff.toSide?.length > 0) &&
    html`<div class="small muted">
      ${diff.toMain?.length > 0 && html`<div>Dalla sideboard al main: ${diff.toMain.map((e) => `${e.qty} ${e.name}`).join(', ')}</div>`}
      ${diff.toSide?.length > 0 && html`<div>Dal main alla sideboard: ${diff.toSide.map((e) => `${e.qty} ${e.name}`).join(', ')}</div>`}
    </div>`}
  </div>`;
}
