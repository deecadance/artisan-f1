// League-aware chips: players, decks and status badges. They read names/colours from the league ctx.
import { html } from './preact.js';
import { Avatar, Badge, ColorPips } from './components.js';
import { href, useLeague } from './hooks.js';

/**
 * Player name with team colour; "(tu)" for the signed-in user; a «solo pilota» badge unless `showRole` is false
 * (narrow places such as the sides of a match).
 */
export function PlayerChip({ pid, avatar = false, showMe = true, showRole = true, size = 26 }) {
  const ctx = useLeague();
  const name = ctx ? ctx.nameOf(pid) : pid;
  const color = ctx?.colorById?.[pid];
  const isMe = ctx && pid && pid === ctx.myPid;
  const p = ctx?.participantsById?.[pid];
  return html`<span class="chip" style=${`--team:${color || 'var(--muted)'}`}>
    ${avatar ? html`<${Avatar} name=${name} color=${color} size=${size} />` : html`<span class="team-bar"></span>`}
    <span class="chip-name">${name}</span>
    ${showMe && isMe && html`<span class="chip-me">tu</span>`}
    ${showRole && p && !p.isConstructor && html`<${Badge} tone="outline" title="Partecipa solo al campionato piloti">solo pilota</${Badge}>`}
  </span>`;
}

/**
 * Deck name (+ colours when known) linking to the deck page; owner shown as "di Anna".
 * @param {{ deckId: string, colors?: string|null, showOwner?: boolean, link?: boolean }} props
 */
export function DeckChip({ deckId, colors = null, showOwner = true, link = true }) {
  const ctx = useLeague();
  const deck = ctx?.decksById?.[deckId];
  const name = deck ? deck.name || 'Mazzo senza nome' : 'Mazzo rimosso';
  const owner = deck ? ctx.nameOf(deck.ownerId) : null;
  const color = deck ? ctx.colorById[deck.ownerId] : null;
  const inner = html`<span class="team-bar" style=${`--team:${color || 'var(--muted)'}`}></span>
    <span class="deck-chip-name">${name}</span>
    ${colors != null && html`<${ColorPips} colors=${colors} />`}
    ${showOwner && owner && html`<span class="deck-chip-owner">di ${owner}</span>`}`;
  if (link && deck && ctx) {
    return html`<a class="deck-chip" href=${href('l', ctx.lid, 'mazzi', deck.id)}>${inner}</a>`;
  }
  return html`<span class="deck-chip">${inner}</span>`;
}

const GP_STATUS = {
  development: { label: 'Sviluppo', tone: 'info', icon: 'edit' },
  draft: { label: 'Draft', tone: 'warn', icon: 'dice' },
  racing: { label: 'Gara', tone: 'accent', icon: 'flag' },
  completed: { label: 'Concluso', tone: 'ok', icon: 'check' },
};

// The rulebook's "Sviluppo" starts from GP 2: before GP 1 the decks are delivered.
const GP1_DELIVERY = { label: 'Consegna', tone: 'info', icon: 'upload' };

/** Badge for a GP status; pass the GP `number` so GP 1's development phase reads «Consegna». */
export function GpStatusBadge({ status, number }) {
  const s = status === 'development' && Number(number) === 1 ? GP1_DELIVERY : GP_STATUS[status] || { label: status, tone: 'neutral' };
  return html`<${Badge} tone=${s.tone} icon=${s.icon}>${s.label}</${Badge}>`;
}

const MATCH_STATUS = {
  pending: { label: 'Da giocare', tone: 'neutral' },
  reported: { label: 'Da confermare', tone: 'warn' },
  confirmed: { label: 'Confermato', tone: 'ok' },
  disputed: { label: 'Contestato', tone: 'danger' },
};

// A forfeit ("sconfitta a tavolino") is a confirmed result set by an organizer.
const FORFEIT_STATUS = { label: 'A tavolino', tone: 'danger' };

/** Badge for a match status; `forfeit` = the match was decided by an absence. */
export function MatchStatusBadge({ status, forfeit = false }) {
  const s = forfeit ? FORFEIT_STATUS : MATCH_STATUS[status] || { label: status, tone: 'neutral' };
  return html`<${Badge} tone=${s.tone}>${s.label}</${Badge}>`;
}
