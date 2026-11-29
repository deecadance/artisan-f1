// Grand Prix page (#/l/:lid/gp/:n): header with the phase stepper, then the content of the current phase
// (development here; draft in gp-draft.js; race and results in gp-race.js) and, for organizers, the GP
// controls (gp-admin.js).
import { html } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Countdown, EmptyState, Fingerprint, Stepper } from '../ui/components.js';
import { DeckChip, GpStatusBadge, PlayerChip } from '../ui/chips.js';
import { href, useLeague } from '../ui/hooks.js';
import { listProgress } from '../ui/derive.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, plural } from '../ui/format.js';
import { eligiblePilots } from '../logic/draft.js';
import { effectiveVersion } from '../logic/phases.js';
import { roundRobin } from '../logic/schedule.js';
import { pointsTableFor } from '../logic/settings.js';
import { gpSteps } from './overview.js';
import { DraftSection, scrollToId } from './gp-draft.js';
import { CompletedSection, RaceSection } from './gp-race.js';
import { AdminPanel } from './gp-admin.js';

/** Planned date of the GP (local 'YYYY-MM-DDTHH:mm') in ms, or null. */
function gpDateMs(gp) {
  if (!gp || !gp.date) return null;
  const ms = new Date(gp.date).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/* ---------------------------------------------------------------- header */

function GpHeader({ gp }) {
  const ctx = useLeague();
  const n = gp.number;
  const prev = ctx.gpByNumber[n - 1];
  const next = ctx.gpByNumber[n + 1];
  const dateMs = gpDateMs(gp);
  const upcoming = dateMs != null && dateMs > ctx.now && (gp.status === 'development' || gp.status === 'draft');
  return html`<${Card} tone="accent">
    <div class="stack">
      <div class="row-between" style="align-items:flex-start">
        <div class="stack-sm" style="gap:6px;min-width:0">
          <div class="row">
            <h2 class="mb-0">Gran Premio ${n}</h2>
            <${GpStatusBadge} status=${gp.status} number=${n} />
          </div>
          <div class="row small">
            <${Icon} name="calendar" size=${16} />
            ${dateMs != null
              ? html`<span><strong>${formatDateTime(dateMs)}</strong>${upcoming && html` · <${Countdown} to=${dateMs} />`}</span>`
              : html`<span class="muted">Data da fissare</span>`}
          </div>
        </div>
        <div class="row">
          ${prev && html`<${Button} size="sm" variant="ghost" icon="chevron-left" href=${href('l', ctx.lid, 'gp', n - 1)}>GP ${n - 1}</${Button}>`}
          ${next && html`<${Button} size="sm" variant="ghost" href=${href('l', ctx.lid, 'gp', n + 1)}>GP ${n + 1}<${Icon} name="chevron-right" size=${16} /></${Button}>`}
          ${ctx.isAdmin && html`<${Button} size="sm" variant="ghost" icon="crown" onClick=${() => scrollToId('gp-admin')}>Organizzatore</${Button}>`}
        </div>
      </div>
      <${Stepper} steps=${gpSteps(n)} current=${gp.status} completed=${gp.status === 'completed'} />
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- development */

/** Public receipt of a deck's list for GP n: status label, badge tone and the submission it refers to. */
function listStatus(deck, n) {
  if (deck.active === false) return { label: 'ritirato', tone: 'danger', sub: null, note: 'non entra nel draft' };
  const subs = deck.submissions || {};
  const own = subs[String(n)];
  if (n === 1) return own ? { label: 'consegnato', tone: 'ok', sub: own } : { label: 'mancante', tone: 'warn', sub: null };
  if (own) {
    if (own.changes == null) return { label: 'nuova lista', tone: 'info', sub: own };
    if (own.changes === 0) return { label: 'invariato', tone: 'neutral', sub: own };
    return { label: `aggiornato con ${plural(own.changes, 'cambio', 'cambi')}`, tone: 'info', sub: own };
  }
  const version = effectiveVersion(deck, n);
  if (version != null) return { label: 'invariato', tone: 'neutral', sub: subs[String(version)], note: `lista del GP ${version}` };
  return { label: 'mancante', tone: 'warn', sub: null };
}

/** Rows of the list-status card, grouped by constructor; in GP 1 also the decks still to be created. */
function deckRows(ctx, n) {
  const owners = [];
  for (const id of [...ctx.constructors.map((p) => p.id), ...ctx.decks.map((d) => d.ownerId)]) {
    if (!owners.includes(id)) owners.push(id);
  }
  const rows = [];
  for (const ownerId of owners) {
    const decks = ctx.decksByOwner[ownerId] || [];
    for (const deck of decks) rows.push({ key: deck.id, deck, status: listStatus(deck, n) });
    const p = ctx.participantsById[ownerId];
    if (n === 1 && p && p.isConstructor && p.active !== false) {
      for (let slot = decks.length + 1; slot <= ctx.settings.decksPerConstructor; slot += 1) {
        rows.push({ key: `${ownerId}#${slot}`, deck: null, ownerId, slot, status: { label: 'da creare', tone: 'warn', sub: null } });
      }
    }
  }
  return rows;
}

function PublicationCard({ gp }) {
  const ctx = useLeague();
  const n = gp.number;
  const s = ctx.settings;
  const revealed = ctx.isRevealed(gp);
  const me = ctx.me;
  const builds = !!me && me.isConstructor && me.active !== false;
  const isCurrent = n === ctx.league.currentGp;
  const decksHref = href('l', ctx.lid, 'mazzi');
  const intro =
    n === 1
      ? `Ogni costruttore consegna ${plural(s.decksPerConstructor, 'mazzo', 'mazzi')}, ognuno con un nome e la lista esportata da Endstep o Moxfield (il link Moxfield è facoltativo e si pubblica insieme alla lista). Nessuno vede le liste degli altri prima della pubblicazione, che avviene per tutti insieme.`
      : `Ogni costruttore può cambiare fino a ${plural(s.maxChanges, 'carta', 'carte')} per mazzo, tra main e sideboard. I cambi non usati non si accumulano e i mazzi non aggiornati restano come nel GP precedente.`;
  return html`<${Card} title=${n === 1 ? 'Consegna dei mazzi' : `Sviluppo verso il GP ${n}`} icon=${n === 1 ? 'upload' : 'edit'}>
    <div class="stack">
      <p class="mb-0">${intro}</p>
      <div class="row">
        <${Icon} name=${revealed ? 'eye' : 'eye-off'} size=${16} />
        <span>Pubblicazione delle liste: ${gp.revealAt ? html`<strong>${formatDateTime(gp.revealAt)}</strong>` : html`<strong>da fissare</strong>`}${gp.revealAt && !revealed && html` · <${Countdown} to=${gp.revealAt} />`}</span>
      </div>
      ${!isCurrent &&
      html`<${Alert} tone="info" icon="hourglass">Questo GP si prepara dopo la conclusione del GP ${ctx.league.currentGp}.</${Alert}>`}
      ${revealed
        ? html`<${Alert} tone="ok" icon="eye" title="Le liste sono pubbliche" actions=${html`<${Button} variant="primary" icon="cards" href=${decksHref}>Guarda i mazzi</${Button}>`}>
            <p>Studia i mazzi in gara: il draft comincia quando l’organizzatore lo avvia.</p>
          </${Alert}>`
        : builds &&
          isCurrent &&
          html`<${Alert}
            tone="info"
            icon="cards"
            title=${n === 1 ? 'Consegna i tuoi mazzi' : 'Sviluppa i tuoi mazzi'}
            actions=${html`<${Button} variant="primary" icon=${n === 1 ? 'upload' : 'edit'} href=${decksHref}>I miei mazzi</${Button}>`}
          >
            <p>${n === 1 ? 'Puoi modificarli fino alla pubblicazione delle liste.' : 'Le liste aggiornate si pubblicano tutte insieme, almeno 24 ore prima del GP.'}</p>
          </${Alert}>`}
    </div>
  </${Card}>`;
}

function ListStatusCard({ gp }) {
  const ctx = useLeague();
  const n = gp.number;
  const rows = deckRows(ctx, n);
  // Same counts as the overview and the Mazzi page: GP 1 lists handed in; later GPs lists really changed (a
  // re-submission with 0 changes, e.g. only a new Moxfield link, is "invariato").
  const { done, expected } = listProgress(ctx, n);
  const summary = n === 1 ? `${done} di ${expected} consegnate` : `${done} di ${expected} aggiornate`;
  return html`<${Card} title=${n === 1 ? 'Liste consegnate' : 'Liste per questo GP'} icon="fingerprint" actions=${html`<${Badge} tone="outline">${summary}</${Badge}>`}>
    ${rows.length === 0
      ? html`<p class="muted mb-0">Ancora nessun mazzo.</p>`
      : html`<div class="stack-sm">
          ${rows.map((r) => {
            const sub = r.status.sub;
            const faded = r.deck && r.deck.active === false;
            return html`<div key=${r.key} class="row-between" style=${`padding:6px 0;border-bottom:1px solid var(--border)${faded ? ';opacity:.6' : ''}`}>
              ${r.deck
                ? html`<${DeckChip} deckId=${r.deck.id} />`
                : html`<span class="small"><span class="muted">Mazzo ${r.slot} di </span><strong>${ctx.nameOf(r.ownerId)}</strong></span>`}
              <div class="row">
                <${Badge} tone=${r.status.tone} title=${sub && sub.at ? `Consegnata ${formatDateTime(sub.at)}` : undefined}>${r.status.label}</${Badge}>
                ${sub && html`<${Fingerprint} value=${sub.fingerprint} />`}
                ${r.status.note && html`<span class="tiny muted">${r.status.note}</span>`}
              </div>
            </div>`;
          })}
        </div>`}
    <p class="tiny muted" style="margin:10px 0 0">
      L’impronta è un codice calcolato dalla lista: dimostra che è stata consegnata e che non cambia fino alla pubblicazione. Dopo la pubblicazione chiunque può verificarla.
    </p>
  </${Card}>`;
}

function PilotsAtStartCard({ gp }) {
  const ctx = useLeague();
  const n = gp.number;
  const pilots = eligiblePilots({ participants: ctx.participants, gpNumber: n });
  const count = pilots.length;
  const rounds = roundRobin(count).length;
  const points = pointsTableFor(count, ctx.settings);
  const format =
    count >= 2
      ? `${count} piloti: girone all’italiana di ${plural(rounds, 'turno', 'turni')}${count % 2 ? ', a ogni turno uno riposa' : ''}. Punti: ${points.join('-')}.`
      : 'Servono almeno due piloti per correre.';
  const orderRule =
    n === 1
      ? 'L’ordine di scelta dei mazzi si decide con un tiro di dado (d20).'
      : 'Nel draft sceglie per primo chi ha meno punti nel campionato piloti; a pari punti chi si è piazzato peggio nell’ultimo GP.';
  return html`<${Card} title=${`Piloti al via (${count})`} icon="users">
    <div class="stack-sm">
      ${count > 0
        ? html`<div class="row">${pilots.map((pid) => html`<${PlayerChip} key=${pid} pid=${pid} avatar />`)}</div>`
        : html`<p class="muted mb-0">Ancora nessun pilota.</p>`}
      <p class="small muted mb-0">${format}</p>
      <p class="small muted mb-0">${orderRule} Chi è assente può essere escluso quando l’organizzatore avvia il draft.</p>
    </div>
  </${Card}>`;
}

function DevelopmentSection({ gp }) {
  return html`
    <${PublicationCard} gp=${gp} />
    <${ListStatusCard} gp=${gp} />
    <${PilotsAtStartCard} gp=${gp} />
  `;
}

/* ---------------------------------------------------------------- view */

/** #/l/:lid/gp/:n */
export function GpView({ gpNumber }) {
  const ctx = useLeague();
  const n = Number(gpNumber);
  const gp = ctx && ctx.gpByNumber ? ctx.gpByNumber[n] : null;
  if (!ctx || !gp) {
    return html`<${Card}>
      <${EmptyState} icon="flag" title="Gran Premio non trovato">I Gran Premi si aprono uno alla volta: controlla il link.</${EmptyState}>
    </${Card}>`;
  }
  return html`<div class="stack">
    <${GpHeader} gp=${gp} />
    ${gp.status === 'development' && html`<${DevelopmentSection} gp=${gp} />`}
    ${gp.status === 'draft' && html`<${DraftSection} gp=${gp} />`}
    ${gp.status === 'racing' && html`<${RaceSection} gp=${gp} />`}
    ${gp.status === 'completed' && html`<${CompletedSection} gp=${gp} />`}
    ${ctx.isAdmin && html`<${AdminPanel} gp=${gp} />`}
  </div>`;
}
