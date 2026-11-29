// Draft room of a GP: pick order (with the dice), whose turn it is, and the deck board where the pilot on
// turn (or an organizer on their behalf) picks the deck to race. Also exports small helpers shared by the
// other GP modules (gp-race.js, gp-admin.js, gp.js), which import from here and never the other way round.
import { html, useState } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Loading, confirmDialog } from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { listColors, useAction, useEffectiveLists, useLeague, usePool, useStore } from '../ui/hooks.js';
import { CopyListButton, DeckSummary, DecklistView } from '../ui/decklist-view.js';
import { Icon } from '../ui/icons.js';
import { plural } from '../ui/format.js';
import { currentPicker, draftableDecks, isDraftComplete, previousDeckOf } from '../logic/draft.js';

/* ---------------------------------------------------------------- shared helpers */

/**
 * Effective lists of `decks` for GP `gpNumber`, the card pool, `reload()` (fetches failed lists again) and two
 * accessors: `listOf(deckId)` → the resolved list or null (missing, still hidden or not loaded),
 * `colorsOf(deckId)` → 'WU' or null.
 */
export function useGpLists(decks, gpNumber) {
  const ctx = useLeague();
  const { pool } = usePool(ctx.settings.sets);
  const { lists, loading, reload } = useEffectiveLists(decks, gpNumber);
  const listOf = (deckId) => {
    const entry = lists[deckId];
    return entry && !entry.hidden && entry.list ? entry.list : null;
  };
  const colorsOf = (deckId) => listColors(listOf(deckId), pool);
  return { pool, lists, loading, reload, listOf, colorsOf };
}

/** Smoothly scrolls to the element with this id (if it is on the page). */
export function scrollToId(id, block = 'start') {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: 'smooth', block });
}

/** Every d20 roll of a pilot, in order (re-rolls after ties included). */
export function DiceRolls({ rolls }) {
  if (!rolls || !rolls.length) return null;
  return html`<span class="row" style="gap:4px;flex-wrap:nowrap" title="Tiri di dado (d20), in ordine">
    ${rolls.map((r, k) => html`<span key=${k} class="dice">${r}</span>`)}
  </span>`;
}

const METHOD_TEXT = {
  dice: 'Ordine deciso dal tiro di dado (d20): chi ha fatto di più sceglie per primo.',
  standings: 'Ordine inverso della classifica piloti: chi ha meno punti sceglie per primo.',
  manual: 'Ordine fissato dall’organizzatore.',
};

/* ---------------------------------------------------------------- pick order */

/** Draft order: pilot number, player, dice and the deck chosen so far. */
export function PickOrder({ gp, colorsOf }) {
  const order = gp.draftOrder || [];
  const picker = currentPicker(gp);
  const deckOf = {};
  for (const p of gp.picks || []) deckOf[p.pid] = p.deckId;
  return html`<ol class="pick-order" style="margin:0;padding:0;list-style:none">
    ${order.map((pid, i) => {
      const deckId = deckOf[pid];
      const isCurrent = pid === picker;
      const cls = ['pick-slot', isCurrent && 'current', deckId && 'done'].filter(Boolean).join(' ');
      return html`<li key=${pid} class=${cls} aria-current=${isCurrent ? 'step' : undefined}>
        <span class="pick-num" title=${`Pilota ${i + 1}`}>${i + 1}</span>
        <div class="stack-sm" style="gap:2px;min-width:0">
          <${PlayerChip} pid=${pid} />
          ${deckId
            ? html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} />`
            : html`<span class="tiny muted">${isCurrent ? 'sta scegliendo…' : 'in attesa'}</span>`}
        </div>
        <${DiceRolls} rolls=${gp.dice ? gp.dice[pid] : null} />
      </li>`;
    })}
  </ol>`;
}

/* ---------------------------------------------------------------- whose turn */

function TurnBanner({ gp, picker, myPrevDeck, listOf }) {
  const ctx = useLeague();
  const n = gp.number;
  const order = gp.draftOrder || [];
  const picks = gp.picks || [];
  const me = ctx.myPid;
  const myPick = me ? picks.find((p) => p.pid === me) : null;
  const myList = myPick ? listOf(myPick.deckId) : null;
  const mineLine =
    myPick &&
    html`<div class="row"><span>Hai scelto</span><${DeckChip} deckId=${myPick.deckId} />${myList &&
      html`<${CopyListButton} list=${myList} label="Copia la lista per Endstep" />`}</div>`;

  if (!picker) {
    if (!isDraftComplete(gp)) {
      return html`<${Alert} tone="info" icon="hourglass" title="In attesa dell’ordine di scelta">
        <p>L’organizzatore sta preparando il draft.</p>
      </${Alert}>`;
    }
    return html`<${Alert} tone="ok" icon="check-circle" title="Draft completo">
      <p>Tutti i piloti hanno scelto il mazzo. La gara comincia quando l’organizzatore la avvia.</p>
      ${mineLine}
    </${Alert}>`;
  }

  const prevNote =
    myPrevDeck &&
    html`<p class="small">Non puoi riprendere <${DeckChip} deckId=${myPrevDeck} showOwner=${false} />: l’hai pilotato nel GP ${n - 1}.</p>`;

  if (picker === me) {
    return html`<div class="card card-highlight">
      <${Alert}
        tone="info"
        icon="dice"
        title="Tocca a te!"
        actions=${html`<${Button} variant="primary" size="lg" icon="cards" onClick=${() => scrollToId('gp-deck-board')}>Scegli il mazzo</${Button}>`}
      >
        <p>Scegli il mazzo che piloterai nel GP ${n}: tocca «Scegli» su uno dei mazzi disponibili qui sotto.</p>
        ${prevNote}
      </${Alert}>
    </div>`;
  }

  const myIndex = me ? order.indexOf(me) : -1;
  const ahead = myIndex - picks.length;
  let mine = null;
  if (myPick) mine = mineLine;
  else if (myIndex >= 0) {
    mine = html`<p>Tu scegli per ${myIndex + 1}°: ${ahead <= 1 ? 'subito dopo tocca a te, preparati!' : `prima di te ancora ${ahead} piloti.`}</p>`;
  }
  const managed = !!(ctx.participantsById[picker] && ctx.participantsById[picker].managed);
  return html`<${Alert} tone="info" icon="hourglass" title=${`Sta scegliendo ${ctx.nameOf(picker)}`}>
    ${managed && !ctx.isAdmin && html`<p class="small">Non ha un account: sceglie un organizzatore al suo posto.</p>`}
    ${mine}
    ${!myPick && prevNote}
    ${ctx.isAdmin &&
    html`<p class="small">Come organizzatore puoi scegliere al posto di ${ctx.nameOf(picker)} con «Scegli per ${ctx.nameOf(picker)}» sul mazzo.</p>`}
  </${Alert}>`;
}

/* ---------------------------------------------------------------- deck board */

function DeckTile({ deck, n, colors, entry, loading, pool, pickedBy, note, dim, open, onToggle, onRetry, pickLabel, onPick, picking, disabled }) {
  const ctx = useLeague();
  const list = entry && !entry.hidden && entry.list ? entry.list : null;
  const failed = !!entry && !!entry.error;
  const team = ctx.colorById[deck.ownerId] || 'var(--border-strong)';
  let devNote = null;
  if (n > 1 && deck.active !== false && ctx.hasList(deck.id, n)) {
    const sub = deck.submissions ? deck.submissions[String(n)] : null;
    if (!sub || sub.changes === 0) devNote = 'invariato rispetto al GP precedente';
    else if (sub.changes == null) devNote = 'lista nuova per questo GP';
    else devNote = `${plural(sub.changes, 'cambio', 'cambi')} rispetto al GP ${n - 1}`;
  }
  let body = null;
  if (open && !failed) {
    if (list) body = html`<${DecklistView} list=${list} pool=${pool} />`;
    else if (entry && entry.hidden) body = html`<p class="small muted mb-0">La lista è nascosta fino alla pubblicazione.</p>`;
    else if (entry === undefined && loading) body = html`<${Loading} label="Caricamento della lista…" />`;
    else body = html`<p class="small muted mb-0">Nessuna lista per questo GP.</p>`;
  }
  // Only the head of a picked or blocked deck is faded: an opacity on the whole tile would also fade the card
  // modal opened from its list (and trap it under the following tiles and the top bar).
  return html`<article class=${`card card-flat deck-card${open ? ' span-2' : ''}`} style=${`--team:${team}`}>
    <div style=${`display:flex;flex-direction:column;gap:inherit;min-width:0${dim ? ';opacity:.62' : ''}`}>
      <${DeckChip} deckId=${deck.id} colors=${colors} />
      ${list && pool && html`<${DeckSummary} list=${list} pool=${pool} />`}
      ${devNote && html`<span class="tiny muted">${devNote}</span>`}
      ${pickedBy &&
      html`<div class="row small"><${Icon} name="check" size=${14} /><span>Scelto da</span><${PlayerChip} pid=${pickedBy} /></div>`}
      ${note &&
      html`<div class="row small muted" style="flex-wrap:nowrap;align-items:flex-start"><${Icon} name="lock" size=${14} /><span>${note}</span></div>`}
      ${failed &&
      html`<div class="row small" style="color:var(--warn)">
        <${Icon} name="alert" size=${14} />
        <span>Lista non caricata.</span>
        ${onRetry && html`<${Button} size="sm" variant="ghost" icon="refresh" onClick=${onRetry}>Riprova</${Button}>`}
      </div>`}
      <div class="row">
        <${Button} size="sm" variant="ghost" icon=${open ? 'eye-off' : 'eye'} aria-expanded=${open ? 'true' : 'false'} onClick=${onToggle}>
          ${open ? 'Nascondi lista' : 'Vedi lista'}
        </${Button}>
        ${pickLabel && html`<${Button} variant="primary" icon="check" loading=${picking} disabled=${disabled} onClick=${onPick}>${pickLabel}</${Button}>`}
      </div>
    </div>
    ${body}
  </article>`;
}

function BoardGroup({ title, count, children }) {
  return html`<section class="stack-sm">
    <h3 class="small muted mb-0" style="text-transform:uppercase;letter-spacing:.06em">${title} (${count})</h3>
    <div class="grid-2">${children}</div>
  </section>`;
}

function DeckBoard({ gp, picker, lists, listsLoading, onRetry, pool, colorsOf }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [openIds, setOpenIds] = useState(() => new Set());
  const [pending, setPending] = useState(null);
  const n = gp.number;
  const prevGp = ctx.gpByNumber[n - 1] || null;
  const hasList = (deckId) => ctx.hasList(deckId, n);
  const entries = draftableDecks({ decks: ctx.decks, gp, prevGp, pid: picker, hasList });
  const complete = isDraftComplete(gp);

  const pickedBy = {};
  const pickIndex = {};
  (gp.picks || []).forEach((p, i) => {
    pickedBy[p.deckId] = p.pid;
    pickIndex[p.deckId] = i;
  });
  const prevDeckId = picker ? previousDeckOf(prevGp, picker) : null;
  const self = !!picker && picker === ctx.myPid;
  const canPick = !!picker && !!ctx.uid && (self || ctx.isAdmin);
  const pickLabel = !canPick ? null : self ? 'Scegli' : `Scegli per ${ctx.nameOf(picker)}`;

  const noteFor = (e) => {
    if (e.available || pickedBy[e.deck.id]) return null;
    if (prevDeckId && e.deck.id === prevDeckId && e.deck.active !== false && hasList(e.deck.id)) {
      return self
        ? 'L’hai pilotato nel GP precedente: questa volta non puoi sceglierlo.'
        : `${ctx.nameOf(picker)} l’ha pilotato nel GP precedente: non può sceglierlo.`;
    }
    return e.reason;
  };

  const toggle = (deckId) =>
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(deckId)) next.delete(deckId);
      else next.add(deckId);
      return next;
    });

  const pick = async (deck) => {
    const who = ctx.nameOf(picker);
    const name = deck.name || 'Mazzo senza nome';
    const owner = ctx.nameOf(deck.ownerId);
    const ownDeck = deck.ownerId === picker;
    const ok = await confirmDialog({
      title: self ? `Scegli «${name}»?` : `«${name}» per ${who}?`,
      message: self
        ? `Piloterai ${name} di ${owner} nel GP ${n}, esattamente come pubblicato, sideboard compresa.${ownDeck ? ' È un tuo mazzo: prendi i punti in entrambe le classifiche.' : ''} La scelta è definitiva.`
        : `${who} piloterà ${name} di ${owner} nel GP ${n}. La scelta è definitiva.`,
      confirmLabel: 'Scegli',
    });
    if (!ok) return;
    setPending(deck.id);
    await run(() => (self ? api.makePick(ctx.lid, n, deck.id) : api.makePick(ctx.lid, n, deck.id, { pid: picker })), {
      success: self ? `Hai scelto ${name}. Buona gara!` : `${who} piloterà ${name}.`,
    });
    setPending(null);
  };

  const available = entries.filter((e) => e.available);
  const picked = entries.filter((e) => pickedBy[e.deck.id]).sort((a, b) => pickIndex[a.deck.id] - pickIndex[b.deck.id]);
  const blocked = entries.filter((e) => !e.available && !pickedBy[e.deck.id]);

  const tile = (e) => html`<${DeckTile}
    key=${e.deck.id}
    deck=${e.deck}
    n=${n}
    colors=${colorsOf(e.deck.id)}
    entry=${lists[e.deck.id]}
    loading=${listsLoading}
    pool=${pool}
    pickedBy=${pickedBy[e.deck.id] || null}
    note=${noteFor(e)}
    dim=${!e.available}
    open=${openIds.has(e.deck.id)}
    onToggle=${() => toggle(e.deck.id)}
    onRetry=${onRetry}
    pickLabel=${e.available ? pickLabel : null}
    onPick=${() => pick(e.deck)}
    picking=${busy && pending === e.deck.id}
    disabled=${busy}
  />`;

  const badge = complete
    ? html`<${Badge} tone="ok">${plural(picked.length, 'scelto', 'scelti')}</${Badge}>`
    : html`<${Badge} tone=${available.length ? 'ok' : 'warn'}>${plural(available.length, 'disponibile', 'disponibili')}</${Badge}>`;

  const availableGroup =
    available.length > 0 &&
    html`<${BoardGroup} title=${complete ? 'Non scelti: non fanno punti in questo GP' : self ? 'Puoi scegliere' : 'Disponibili'} count=${available.length}>
      ${available.map(tile)}
    </${BoardGroup}>`;
  const pickedGroup = picked.length > 0 && html`<${BoardGroup} title="Già scelti" count=${picked.length}>${picked.map(tile)}</${BoardGroup}>`;

  return html`<div id="gp-deck-board" style="scroll-margin-top:72px">
    <${Card} title="Mazzi in gara" icon="cards" actions=${badge}>
      <div class="stack">
        ${!entries.length && html`<p class="muted mb-0">Nessun mazzo in gara.</p>`}
        ${complete ? pickedGroup : availableGroup}
        ${complete ? availableGroup : pickedGroup}
        ${blocked.length > 0 && html`<${BoardGroup} title="Non disponibili" count=${blocked.length}>${blocked.map(tile)}</${BoardGroup}>`}
      </div>
    </${Card}>
  </div>`;
}

/* ---------------------------------------------------------------- rules + section */

function DraftRules() {
  return html`<${Card} title="Regole della scelta" icon="book" tone="flat">
    <ul class="small" style="margin:0;padding-left:20px">
      <li>Puoi scegliere anche un tuo mazzo: in quel caso prendi i punti in entrambe le classifiche.</li>
      <li>Non puoi scegliere il mazzo che hai pilotato nel GP precedente.</li>
      <li>Un mazzo scelto esce dal draft; i mazzi che nessuno sceglie non fanno punti in questo GP.</li>
      <li>Il mazzo si gioca esattamente come pubblicato, sideboard compresa, senza modifiche.</li>
    </ul>
  </${Card}>`;
}

/** Everything everyone sees while the GP is in the draft phase. */
export function DraftSection({ gp }) {
  const ctx = useLeague();
  const n = gp.number;
  const { pool, lists, loading, reload, listOf, colorsOf } = useGpLists(ctx.decks, n);
  const picker = currentPicker(gp);
  const order = gp.draftOrder || [];
  const picks = gp.picks || [];
  const me = ctx.myPid;
  const stillToPick = !!me && order.includes(me) && !picks.some((p) => p.pid === me);
  const myPrevDeck = stillToPick ? previousDeckOf(ctx.gpByNumber[n - 1] || null, me) : null;
  const methodText = METHOD_TEXT[gp.orderMethod];
  return html`
    <${TurnBanner} gp=${gp} picker=${picker} myPrevDeck=${myPrevDeck} listOf=${listOf} />
    <${Card} title="Ordine di scelta" icon="dice" actions=${html`<${Badge} tone="outline">${picks.length} di ${order.length} scelte</${Badge}>`}>
      <div class="stack-sm">
        <p class="small muted mb-0">${methodText ? `${methodText} ` : ''}Il numero è anche il numero di pilota nel girone.</p>
        <${PickOrder} gp=${gp} colorsOf=${colorsOf} />
      </div>
    </${Card}>
    <${DeckBoard}
      gp=${gp}
      picker=${picker}
      lists=${lists}
      listsLoading=${loading}
      onRetry=${reload}
      pool=${pool}
      colorsOf=${colorsOf}
    />
    <${DraftRules} />
  `;
}
