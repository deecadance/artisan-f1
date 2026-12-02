// Decks: delivery (GP 1) and development (GP >= 2) of one's own decks, the organizer's tools for managed
// participants, every deck of the league with its status for the current GP, and the deck page with the list
// versions (public receipts), the changes between GPs, who drove it in every GP (and the decks it met), its results
// and the organizer's withdraw control.
// A deck's Moxfield link belongs to each list version: it is shown only from a list the viewer can read.
import { html, useEffect, useMemo, useState } from '../ui/preact.js';
import {
  Alert,
  Badge,
  Button,
  Card,
  ColorPips,
  Countdown,
  EmptyState,
  ErrorBox,
  Fingerprint,
  Loading,
  Segmented,
  confirmDialog,
} from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { CopyListButton, DecklistView, DeckSummary, DiffView, ManaCurve } from '../ui/decklist-view.js';
import {
  href,
  listColors,
  useAction,
  useAsync,
  useEffectiveList,
  useEffectiveLists,
  useLeague,
  usePool,
  useRoute,
  useStore,
  scrollToId,
} from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, plural } from '../ui/format.js';
import { canSubmitLists, effectiveVersion, withdrawnListsReason } from '../logic/phases.js';
import { diffDecklists } from '../logic/changes.js';
import { serializeDecklist } from '../logic/decklist.js';
import { fingerprintDecklist } from '../logic/hash.js';
import { forfeitOf, hasResult } from '../logic/results.js';
import { listProgress, pilotRounds } from '../ui/derive.js';
import { DeckEditor, lateDeckReason, moxfieldLinkOf } from './deck-editor.js';

const SECTION_TITLE = 'text-transform:uppercase;letter-spacing:.06em';

/* ---------------------------------------------------------------- helpers */

const deckIdOf = (ownerId, slot) => `${ownerId}_${slot}`;
const teamStyle = (ctx, pid) => `--team:${ctx.colorById[pid] || 'var(--border-strong)'}`;

/** Public receipt of the list submitted for GP `gpNumber`, or null. */
function submissionOf(deck, gpNumber) {
  const subs = deck && deck.submissions;
  return (subs && subs[String(gpNumber)]) || null;
}

/** GP numbers with a submitted list version, ascending. */
function versionsOf(deck) {
  const subs = (deck && deck.submissions) || {};
  return Object.keys(subs)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && subs[String(n)])
    .sort((a, b) => a - b);
}

/** Deck slots of a constructor: 1..decksPerConstructor plus any extra slot that already has a deck. */
function slotsFor(ctx, ownerId) {
  const count = Math.max(1, Number(ctx.settings.decksPerConstructor) || 1);
  const slots = Array.from({ length: count }, (_, i) => i + 1);
  for (const d of ctx.decksByOwner[ownerId] || []) {
    const slot = Number(d.slot);
    if (Number.isInteger(slot) && slot >= 1 && !slots.includes(slot)) slots.push(slot);
  }
  return slots.sort((a, b) => a - b);
}

function changesLabel(sub) {
  if (!sub) return '';
  return sub.changes == null ? 'prima versione' : plural(sub.changes, 'cambio', 'cambi');
}

/** " da Anna" when a list was submitted by someone other than the deck owner (e.g. the organizer). */
function submitterText(ctx, deck, sub) {
  if (!sub || !sub.by || sub.by === deck.ownerId) return '';
  const who = ctx.participants.find((p) => p.uid === sub.by);
  return who ? ` da ${who.displayName}` : ' da un organizzatore';
}

/**
 * Why a withdrawn participant (not an organizer) can no longer change their decks (REGOLAMENTO «Ritiri»: their
 * decks keep racing with the last list delivered; api.saveDecklist refuses them), or null.
 */
function withdrawnReason(ctx) {
  if (ctx.isAdmin || !ctx.me || ctx.me.active !== false) return null;
  return withdrawnListsReason();
}

/**
 * The editor button for a deck slot (owner or organizer): label/icon, or only the reason why the list is locked.
 * Once locked, the list and its Moxfield link stay as delivered: only the name can still change (organizers, or
 * anyone before the GP 1 reveal). A non-organizer is never offered a delivery the API would refuse (late deck,
 * withdrawn owner: their decks are read-only).
 * @returns {{ ok: boolean, label: string|null, icon: string|null, primary: boolean, reason: string|null }}
 */
function editAction(ctx, deck) {
  const withdrawn = withdrawnReason(ctx);
  if (withdrawn) return { ok: false, label: null, icon: null, primary: false, reason: withdrawn };
  const gpNumber = ctx.league.currentGp;
  const submit = canSubmitLists({ league: ctx.league, gp: ctx.currentGp, now: ctx.now, isAdmin: ctx.isAdmin });
  // A missing slot after the GP 1 reveal gets the "new deck" reason, not the generic "lists are closed" one.
  const late = submit.ok || !deck ? lateDeckReason(ctx, deck) : null;
  const hasList = !!deck && effectiveVersion(deck, gpNumber) != null;
  if (submit.ok && !late) {
    return { ok: true, label: hasList ? 'Modifica' : 'Consegna', icon: hasList ? 'edit' : 'upload', primary: !hasList, reason: null };
  }
  const reason = late || submit.reason;
  const nameLocked = !ctx.isAdmin && ctx.isRevealed(ctx.gpByNumber[1]);
  if (!deck || nameLocked) return { ok: false, label: null, icon: null, primary: false, reason };
  return { ok: false, label: 'Rinomina', icon: 'edit', primary: false, reason };
}

/** Who is driving the deck in the GP being raced, or null. */
function currentPilot(ctx, deckId) {
  for (const gp of ctx.gps) {
    if (gp.status !== 'racing') continue;
    const pid = ctx.pilotOfDeck(gp.number, deckId);
    if (pid) return { gp, pid };
  }
  return null;
}

/* ---------------------------------------------------------------- phase intro */

function PhaseIntro() {
  const ctx = useLeague();
  const { league, settings } = ctx;
  const gp = ctx.currentGp;
  const n = league.currentGp;
  if (league.status === 'finished') {
    return html`<${Card} title="Stagione conclusa" icon="trophy" tone="accent">
      <p class="mb-0">Tutte le liste sono pubbliche: apri un mazzo per vedere ogni versione, i cambi da un GP all’altro e chi l’ha pilotato.</p>
    </${Card}>`;
  }
  if (!gp) return null;
  const revealed = ctx.isRevealed(gp);

  if (gp.status === 'development' && !revealed) {
    const first = n === 1;
    // Same counts as the overview and the GP page.
    const { done, expected } = listProgress(ctx, n);
    const gpDate = gp.date ? formatDateTime(new Date(gp.date).getTime()) : null;
    return html`<${Card} title=${first ? 'Consegna dei mazzi' : `Sviluppo verso il GP ${n}`} icon=${first ? 'upload' : 'edit'} tone="accent">
      <div class="stack-sm">
        ${first
          ? html`<p class="mb-0">
              ${`Ogni costruttore consegna ${plural(settings.decksPerConstructor, 'mazzo', 'mazzi')}, ognuno con un nome e la lista esportata da Endstep o da Moxfield; il link al mazzo su Moxfield è facoltativo.`}
            </p>
            <p class="small muted mb-0">
              Le liste, link Moxfield compresi, restano nascoste finché non si pubblicano tutte insieme: prima di allora gli altri vedono solo
              l’impronta che prova la consegna. Fino alla pubblicazione puoi modificarle quanto vuoi.
            </p>`
          : html`<p class="mb-0">Tra un GP e l’altro ogni costruttore può sviluppare i suoi mazzi:</p>
            <ul class="small" style="margin:0;padding-left:20px">
              <li>${`fino a ${plural(settings.maxChanges, 'carta cambiata', 'carte cambiate')} per mazzo, contate sulle 75 (main + sideboard): ogni carta tolta e sostituita è un cambio;`}</li>
              <li>spostare carte tra main e sideboard non conta;</li>
              <li>i cambi non usati non si accumulano per il GP successivo;</li>
              <li>il mazzo deve restare legale e mantiene il suo nome.</li>
            </ul>
            <p class="small muted mb-0">
              Le liste aggiornate restano nascoste fino alla pubblicazione. Un mazzo che non cambi corre con la lista del GP precedente.
            </p>`}
        <div class="row small">
          <${Icon} name="eye-off" size=${16} />
          <span>Pubblicazione delle liste: ${gp.revealAt ? html`<strong>${formatDateTime(gp.revealAt)}</strong> · <${Countdown} to=${gp.revealAt} />` : html`<strong>da fissare</strong>`}</span>
        </div>
        ${gpDate && html`<div class="row small"><${Icon} name="calendar" size=${16} /><span>Data del GP: <strong>${gpDate}</strong></span></div>`}
        <div class="row small">
          <${Icon} name="gauge" size=${16} />
          <span>${first ? `Liste consegnate: ${done} di ${expected}` : `Mazzi aggiornati per questo GP: ${done} di ${expected}`}</span>
        </div>
      </div>
    </${Card}>`;
  }

  const statusText =
    {
      development: 'Il draft comincia quando l’organizzatore lo avvia; da ora le liste può correggerle solo un organizzatore.',
      draft: 'Draft in corso: ogni pilota sceglie il mazzo da guidare.',
      racing: 'La gara è in corso: ogni pilota gioca il mazzo che ha scelto esattamente come pubblicato, sideboard compresa.',
      completed: 'Il GP è concluso.',
    }[gp.status] || '';
  return html`<${Card} title=${`Liste del GP ${n} pubbliche`} icon="eye" tone="accent">
    <div class="stack-sm">
      <p class="mb-0">${`Tutti i mazzi in gara sono visibili: apri un mazzo per studiarne la lista. ${statusText}`}</p>
      ${n < settings.gpCount &&
      html`<p class="small muted mb-0">
        Le liste restano pubbliche. Quando si apre lo sviluppo verso il prossimo GP, le nuove modifiche restano nascoste fino alla
        pubblicazione successiva.
      </p>`}
      ${gp.revealAt &&
      html`<div class="row small"><${Icon} name="eye" size=${16} /><span>Pubblicate: <strong>${formatDateTime(gp.revealAt)}</strong></span></div>`}
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- deck slots (own / managed) */

function SlotReceipt({ deck, gpNumber, canEdit }) {
  const ctx = useLeague();
  const sub = submissionOf(deck, gpNumber);
  if (sub) {
    const changes =
      gpNumber > 1 ? ` · ${sub.changes == null ? 'prima versione' : `${plural(sub.changes, 'cambio', 'cambi')} su ${ctx.settings.maxChanges}`}` : '';
    return html`<div class="stack-sm small" style="gap:4px">
      <div class="row">
        <span style="color:var(--ok);display:inline-flex"><${Icon} name="check-circle" size=${16} /></span>
        <strong>
          ${gpNumber === 1
            ? 'Lista consegnata'
            : sub.changes === 0
              ? `Nuova versione per il GP ${gpNumber}, carte invariate`
              : `Lista aggiornata per il GP ${gpNumber}`}
        </strong>
        <${Fingerprint} value=${sub.fingerprint} />
      </div>
      <span class="muted">${`${formatDateTime(sub.at)} · ${sub.mainCount ?? '?'} main + ${sub.sideCount ?? '?'} side${changes}`}</span>
    </div>`;
  }
  const version = deck ? effectiveVersion(deck, gpNumber) : null;
  if (version != null) {
    const prev = submissionOf(deck, version);
    const hint = canEdit ? `: puoi cambiare fino a ${plural(ctx.settings.maxChanges, 'carta', 'carte')}.` : '.';
    return html`<div class="stack-sm small" style="gap:4px">
      <div class="row">
        <${Icon} name="refresh" size=${16} />
        <strong>${`Nessun cambio per il GP ${gpNumber}`}</strong>
        <${Fingerprint} value=${prev && prev.fingerprint} />
      </div>
      <span class="muted">${`Corre con la lista del GP ${version}${hint}`}</span>
    </div>`;
  }
  if (!canEdit) {
    return html`<div class="row small" style="color:var(--warn)">
      <${Icon} name="alert" size=${16} />
      <strong>${deck ? 'Lista non consegnata' : 'Mazzo non creato'}</strong>
    </div>`;
  }
  return html`<div class="row small" style="color:var(--warn)">
    <${Icon} name="alert" size=${16} />
    <strong>${deck ? 'Lista da consegnare' : 'Nome e lista da consegnare'}</strong>
  </div>`;
}

function DeckSlotCard({ ownerId, slot, entry, pool, onEdit }) {
  const ctx = useLeague();
  const gpNumber = ctx.league.currentGp;
  const deck = ctx.decksById[deckIdOf(ownerId, slot)] || null;
  const action = editAction(ctx, deck);
  // The list in force for this GP, readable here by its owner (and by the organizer who submitted it): its
  // Moxfield link stays hidden from everyone else until the reveal, like the list.
  const list = entry && !entry.hidden && entry.list ? entry.list : null;
  const colors = list ? listColors(list, pool) : null;
  const link = moxfieldLinkOf(list);
  return html`<div class="card deck-card" style=${teamStyle(ctx, ownerId)}>
    <div class="row-between" style="align-items:flex-start;flex-wrap:nowrap">
      <div style="min-width:0">
        <div class="tiny muted strong" style=${SECTION_TITLE}>Mazzo ${slot}</div>
        ${deck
          ? html`<div class="deck-card-name" style="overflow-wrap:anywhere">${deck.name || 'Mazzo senza nome'}</div>`
          : html`<div class="deck-card-name muted">${action.ok ? `Mazzo ${slot} da creare` : `Mazzo ${slot}`}</div>`}
      </div>
      <div class="row" style="flex-wrap:nowrap">
        ${colors != null && html`<${ColorPips} colors=${colors} />`}
        ${deck && deck.active === false && html`<${Badge} tone="danger">ritirato</${Badge}>`}
      </div>
    </div>
    <${SlotReceipt} deck=${deck} gpNumber=${gpNumber} canEdit=${action.ok} />
    ${list && !link && action.ok && html`<span class="tiny muted">Link Moxfield non inserito (facoltativo).</span>`}
    ${entry && entry.error && html`<span class="tiny" style="color:var(--warn)">Lista non caricata: nuovo tentativo tra poco.</span>`}
    ${ctx.league.status === 'active' && action.reason && html`<span class="tiny muted">${action.reason}</span>`}
    <div class="row">
      ${action.label &&
      html`<${Button} variant=${action.primary ? 'primary' : 'secondary'} icon=${action.icon} onClick=${() => onEdit(ownerId, slot)}>
        ${action.label}
      </${Button}>`}
      ${deck && html`<${Button} variant="ghost" icon="eye" href=${href('l', ctx.lid, 'mazzi', deck.id)}>Vedi lista</${Button}>`}
      ${link &&
      html`<${Button} variant="ghost" icon="external" href=${link} target="_blank" rel="noopener noreferrer">Moxfield</${Button}>`}
    </div>
  </div>`;
}

function MyDecksCard({ lists, pool, onEdit }) {
  const ctx = useLeague();
  const pid = ctx.myPid;
  const gpNumber = ctx.league.currentGp;
  const slots = slotsFor(ctx, pid);
  const inDevelopment = ctx.league.status === 'active' && ctx.currentGp && ctx.currentGp.status === 'development';
  const done = slots.filter((s) => submissionOf(ctx.decksById[deckIdOf(pid, s)], gpNumber)).length;
  let badge = null;
  if (inDevelopment && gpNumber === 1) {
    const all = done >= slots.length;
    badge = html`<${Badge} tone=${all ? 'ok' : 'warn'} icon=${all ? 'check' : 'alert'}>${`${done} di ${slots.length} consegnati`}</${Badge}>`;
  } else if (inDevelopment) {
    badge = html`<${Badge} tone="outline">${`${done} di ${slots.length} aggiornati`}</${Badge}>`;
  }
  return html`<${Card} title="I miei mazzi" icon="cards" actions=${badge}>
    <div class="grid-2">
      ${slots.map(
        (slot) => html`<${DeckSlotCard} key=${slot} ownerId=${pid} slot=${slot} entry=${lists[deckIdOf(pid, slot)]} pool=${pool} onEdit=${onEdit} />`
      )}
    </div>
  </${Card}>`;
}

const MANAGED_DECKS_ID = 'mazzi-gestiti';

/**
 * Organizer section: decks of managed participants, plus the constructor asked for with ?owner= (also one with an
 * own account: the organizer adds their late decks and delivers the lists, REGOLAMENTO «Mazzi consegnati in
 * ritardo»).
 */
function ManagedDecksCard({ lists, pool, onEdit, requestedOwner }) {
  const ctx = useLeague();
  const [picked, setPicked] = useState(requestedOwner);
  useEffect(() => {
    if (!requestedOwner) return undefined;
    setPicked(requestedOwner);
    // Bring the card into view, also when reached from a link further down this page (a deck still to be created).
    // Deferred: on a route change the page first scrolls to the top (Routes in app.js runs its effect after ours).
    const timer = setTimeout(() => scrollToId(MANAGED_DECKS_ID), 0);
    return () => clearTimeout(timer);
  }, [requestedOwner]);
  const options = ctx.participants.filter(
    (p) =>
      p.id !== ctx.myPid &&
      (p.managed || p.id === requestedOwner) &&
      (p.isConstructor || (ctx.decksByOwner[p.id] || []).length > 0)
  );
  const selected = options.some((p) => p.id === picked) ? picked : options.length ? options[0].id : null;
  if (!selected) return null;
  const owner = ctx.participantsById[selected];
  const managed = !!owner && owner.managed === true;
  const name = ctx.nameOf(selected);
  const intro = managed
    ? 'Consegni tu i mazzi di chi gioca senza account, con le stesse regole.'
    : `${name} ha un suo account e di norma consegna da sé i suoi mazzi. Se è in ritardo, puoi aggiungere tu un mazzo e consegnarne la lista: dopo la pubblicazione delle liste del GP 1 può farlo solo un organizzatore.`;
  return html`<div id=${MANAGED_DECKS_ID} style="scroll-margin-top:72px">
    <${Card} title=${managed ? 'Mazzi dei partecipanti gestiti' : `Mazzi di ${name}`} icon="users" tone=${requestedOwner ? 'highlight' : undefined}>
      <div class="stack">
        <p class="small muted mb-0">
          ${`${intro} Come organizzatore puoi correggere le liste anche dopo la pubblicazione, finché non parte la gara.`}
        </p>
        ${options.length > 1
          ? html`<${Segmented}
              label="Partecipante"
              value=${selected}
              options=${options.map((p) => ({ value: p.id, label: p.active === false ? `${p.displayName} (ritirato)` : p.displayName }))}
              onChange=${setPicked}
            />`
          : html`<div><${PlayerChip} pid=${selected} avatar /></div>`}
        <div class="grid-2">
          ${slotsFor(ctx, selected).map(
            (slot) => html`<${DeckSlotCard}
              key=${deckIdOf(selected, slot)}
              ownerId=${selected}
              slot=${slot}
              entry=${lists[deckIdOf(selected, slot)]}
              pool=${pool}
              onEdit=${onEdit}
            />`
          )}
        </div>
      </div>
    </${Card}>
  </div>`;
}

/* ---------------------------------------------------------------- all decks */

function DeckStatus({ deck, gpNumber }) {
  const sub = submissionOf(deck, gpNumber);
  if (sub) {
    const label =
      gpNumber === 1 ? 'Consegnata' : sub.changes == null ? 'Nuova lista' : `Aggiornata: ${plural(sub.changes, 'cambio', 'cambi')}`;
    return html`<div class="row">
      <${Badge} tone=${gpNumber === 1 ? 'ok' : 'info'} icon="check">${label}</${Badge}>
      <${Fingerprint} value=${sub.fingerprint} />
    </div>`;
  }
  const version = effectiveVersion(deck, gpNumber);
  if (version != null) {
    return html`<div class="row">
      <${Badge} tone="outline">Invariata</${Badge}>
      <span class="tiny muted">${`lista del GP ${version}`}</span>
    </div>`;
  }
  return html`<div class="row"><${Badge} tone="warn" icon="alert">Lista mancante</${Badge}></div>`;
}

function DeckTile({ deck, entry, pool }) {
  const ctx = useLeague();
  const gpNumber = ctx.league.currentGp;
  const list = entry && !entry.hidden && entry.list ? entry.list : null;
  const colors = list ? listColors(list, pool) : null;
  const version = effectiveVersion(deck, gpNumber);
  const revealAt = version != null && ctx.gpByNumber[version] ? ctx.gpByNumber[version].revealAt : null;
  const stats = ctx.season && ctx.season.decks ? ctx.season.decks[deck.id] : null;
  const started = !!ctx.season && ctx.season.completedGps.length > 0;
  const withdrawn = deck.active === false;
  const hasMeta = colors != null || (started && !!stats) || withdrawn;
  return html`<a
    class="card deck-card"
    href=${href('l', ctx.lid, 'mazzi', deck.id)}
    style=${`${teamStyle(ctx, deck.ownerId)}${withdrawn ? ';opacity:.6' : ''}`}
  >
    <div class="row-between" style="align-items:flex-start;flex-wrap:nowrap">
      <div style="min-width:0">
        <div class="tiny muted strong" style=${SECTION_TITLE}>Mazzo ${deck.slot}</div>
        <div class="deck-card-name" style="overflow-wrap:anywhere">${deck.name || 'Mazzo senza nome'}</div>
      </div>
      <${Icon} name="chevron-right" />
    </div>
    ${hasMeta &&
    html`<div class="row small">
      ${colors != null && html`<${ColorPips} colors=${colors} />`}
      ${started && stats && html`<span class="muted">${plural(stats.points, 'punto', 'punti')}</span>`}
      ${withdrawn && html`<${Badge} tone="danger">ritirato</${Badge}>`}
    </div>`}
    <${DeckStatus} deck=${deck} gpNumber=${gpNumber} />
    ${entry &&
    entry.hidden &&
    html`<div class="row small muted">
      <${Icon} name="eye-off" size=${16} />
      <span>${revealAt ? `Lista nascosta fino al ${formatDateTime(revealAt)}` : 'Lista nascosta fino alla pubblicazione'}</span>
    </div>`}
    ${entry &&
    entry.error &&
    html`<div class="row small" style="color:var(--warn)">
      <${Icon} name="alert" size=${16} />
      <span>Lista non caricata</span>
    </div>`}
  </a>`;
}

/** Decks grouped by constructor (join order), with placeholders for decks not created yet. */
function deckGroups(ctx) {
  const owners = ctx.constructors.map((p) => p.id);
  for (const d of ctx.decks) if (!owners.includes(d.ownerId)) owners.push(d.ownerId);
  return owners
    .map((pid) => {
      const p = ctx.participantsById[pid];
      const decks = ctx.decksByOwner[pid] || [];
      const missing =
        p && p.isConstructor && p.active !== false ? slotsFor(ctx, pid).filter((s) => !decks.some((d) => Number(d.slot) === s)) : [];
      return { pid, decks, missing };
    })
    .filter((g) => g.decks.length > 0 || g.missing.length > 0);
}

function OwnerGroup({ group, lists, pool }) {
  const ctx = useLeague();
  const started = !!ctx.season && ctx.season.completedGps.length > 0;
  const row = started ? (ctx.season.constructors || []).find((r) => r.pid === group.pid) : null;
  // Organizers create the missing decks of another constructor (late decks included); their own are in «I miei
  // mazzi».
  const createHref =
    ctx.isAdmin && ctx.league.status === 'active' && group.pid !== ctx.myPid
      ? href('l', ctx.lid, 'mazzi', { owner: group.pid })
      : null;
  return html`<section class="stack-sm">
    <div class="row-between">
      <${PlayerChip} pid=${group.pid} avatar />
      ${row && html`<span class="small muted">${`${plural(row.points, 'punto', 'punti')} costruttori`}</span>`}
    </div>
    <div class="grid-auto">
      ${group.decks.map((d) => html`<${DeckTile} key=${d.id} deck=${d} entry=${lists[d.id]} pool=${pool} />`)}
      ${group.missing.map((slot) =>
        createHref
          ? html`<a key=${`missing-${slot}`} class="card card-flat deck-card" href=${createHref} style=${teamStyle(ctx, group.pid)}>
              <div class="row-between" style="align-items:flex-start;flex-wrap:nowrap">
                <div class="tiny muted strong" style=${SECTION_TITLE}>Mazzo ${slot}</div>
                <${Icon} name="chevron-right" />
              </div>
              <span class="muted">Non ancora creato</span>
              <span class="row small strong"><${Icon} name="plus" size=${16} />Crea il mazzo</span>
            </a>`
          : html`<div key=${`missing-${slot}`} class="card card-flat deck-card" style=${teamStyle(ctx, group.pid)}>
              <div class="tiny muted strong" style=${SECTION_TITLE}>Mazzo ${slot}</div>
              <span class="muted">Non ancora creato</span>
            </div>`
      )}
    </div>
  </section>`;
}

function AllDecksCard({ lists, pool, error, onRetry }) {
  const ctx = useLeague();
  const total = ctx.decks.length;
  const groups = deckGroups(ctx);
  let empty = 'Nessun costruttore iscritto, per ora.';
  if (ctx.constructors.length) {
    empty = `I mazzi compaiono qui appena i costruttori li creano: ${plural(ctx.settings.decksPerConstructor, 'mazzo', 'mazzi')} a testa.`;
  }
  return html`<${Card} title=${`Tutti i mazzi (${total})`} icon="cards">
    <div class="stack">
      ${total > 0 &&
      html`<p class="small muted mb-0">${`Stato delle liste per il GP ${ctx.league.currentGp}. Tocca un mazzo per vedere lista, versioni e risultati.`}</p>`}
      ${error &&
      html`<${Alert}
        tone="warn"
        actions=${onRetry && html`<${Button} size="sm" icon="refresh" onClick=${onRetry}>Riprova</${Button}>`}
      >
        <p>${`Alcune liste non si sono caricate: ${error.message || String(error)}`}</p>
      </${Alert}>`}
      ${total === 0
        ? html`<${EmptyState} icon="cards" title="Ancora nessun mazzo">${empty}</${EmptyState}>`
        : groups.map((g) => html`<${OwnerGroup} key=${g.pid} group=${g} lists=${lists} pool=${pool} />`)}
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- decks page */

/** #/l/:lid/mazzi (optional ?owner=<pid> for organizers managing someone else's decks). */
export function DecksView() {
  const ctx = useLeague();
  const { query } = useRoute();
  const [editing, setEditing] = useState(null);
  const { lists, error, reload } = useEffectiveLists(ctx.decks, ctx.league.currentGp);
  const { pool } = usePool(ctx.settings.sets);
  const me = ctx.me;
  const requestedOwner = ctx.isAdmin && query.owner && query.owner !== ctx.myPid ? query.owner : null;
  const onEdit = (ownerId, slot) => setEditing({ ownerId, slot });
  const managed = ctx.isAdmin
    ? html`<${ManagedDecksCard} lists=${lists} pool=${pool} onEdit=${onEdit} requestedOwner=${requestedOwner} />`
    : null;
  return html`<div class="stack">
    <${PhaseIntro} />
    ${requestedOwner ? managed : null}
    ${me && me.isConstructor && html`<${MyDecksCard} lists=${lists} pool=${pool} onEdit=${onEdit} />`}
    ${me &&
    !me.isConstructor &&
    html`<${Alert} tone="info" icon="users" title="Partecipi come solo pilota">
      <p>Non consegni mazzi: a ogni GP scegli nel draft quello da guidare. Qui puoi studiarli tutti.</p>
    </${Alert}>`}
    ${requestedOwner ? null : managed}
    <${AllDecksCard} lists=${lists} pool=${pool} error=${error} onRetry=${reload} />
    ${editing &&
    html`<${DeckEditor}
      key=${deckIdOf(editing.ownerId, editing.slot)}
      ownerId=${editing.ownerId}
      slot=${editing.slot}
      onClose=${() => setEditing(null)}
    />`}
  </div>`;
}

/* ---------------------------------------------------------------- deck page */

function VersionsCard({ deck, versions, selected }) {
  const ctx = useLeague();
  return html`<${Card} title="Versioni della lista" icon="fingerprint">
    <div class="stack-sm">
      <p class="small muted mb-0">
        Una versione per ogni GP in cui la lista è stata consegnata o cambiata. L’impronta è pubblica da subito e garantisce che la lista
        non sia cambiata dopo la consegna.
      </p>
      <div class="timeline">
        ${versions.map((v) => {
          const sub = submissionOf(deck, v);
          const current = v === selected;
          const hidden = !ctx.isRevealed(ctx.gpByNumber[v]);
          return html`<a
            key=${v}
            class=${current ? 'timeline-item current' : 'timeline-item'}
            href=${href('l', ctx.lid, 'mazzi', deck.id, { v })}
            aria-current=${current ? 'true' : undefined}
          >
            <span class="row-between" style="flex-wrap:nowrap">
              <span class="timeline-gp">GP ${v}</span>
              ${hidden && html`<${Icon} name="eye-off" size=${16} title="Non ancora pubblica" />`}
            </span>
            <span><${Fingerprint} value=${sub && sub.fingerprint} /></span>
            <span class="tiny muted">${formatDateTime(sub && sub.at)}</span>
            <span class="tiny">${changesLabel(sub)}</span>
          </a>`;
        })}
      </div>
    </div>
  </${Card}>`;
}

/** Public receipt of a version: fingerprint, time, counts, changes. */
function ReceiptBlock({ deck, sub }) {
  const ctx = useLeague();
  return html`<div class="stack-sm small">
    <div class="row">
      <${Icon} name="fingerprint" size=${16} />
      <strong>Ricevuta pubblica</strong>
      <${Fingerprint} value=${sub.fingerprint} />
    </div>
    <span class="mono tiny muted" style="overflow-wrap:anywhere">${sub.fingerprint}</span>
    <span class="muted">
      ${`Consegnata ${formatDateTime(sub.at)}${submitterText(ctx, deck, sub)} · ${sub.mainCount ?? '?'} main + ${sub.sideCount ?? '?'} side · ${changesLabel(sub)}`}
    </span>
  </div>`;
}

function HiddenVersion({ deck, version }) {
  const ctx = useLeague();
  const gp = ctx.gpByNumber[version];
  const sub = submissionOf(deck, version);
  return html`<${Card} title=${`Lista del GP ${version}`} icon="lock">
    <div class="stack">
      <${Alert} tone="info" icon="eye-off" title="Lista ancora nascosta">
        <p>
          ${gp && gp.revealAt
            ? html`Le liste del GP ${version} si pubblicano tutte insieme <strong>${formatDateTime(gp.revealAt)}</strong> (<${Countdown}
                  to=${gp.revealAt}
                />).`
            : `Le liste del GP ${version} si pubblicano tutte insieme, all’orario che fisserà l’organizzatore.`}
        </p>
        <p>Fino ad allora tutti vedono solo l’impronta della consegna: dopo la pubblicazione si potrà verificare che corrisponda.</p>
      </${Alert}>
      ${sub && html`<${ReceiptBlock} deck=${deck} sub=${sub} />`}
    </div>
  </${Card}>`;
}

function VisibleVersion({ deck, version, list, prevVersion, diff, added, pool, poolError }) {
  const ctx = useLeague();
  const sub = submissionOf(deck, version);
  const receipt = (sub && sub.fingerprint) || list.fingerprint || null;
  // Recompute the fingerprint of the list shown with the salt stored in it (published with the list; versions
  // saved before salting have none): it must match the receipt published before the reveal.
  const computed = useAsync(() => fingerprintDecklist({ main: list.main, side: list.side }, list.salt || ''), [list]);
  const verified = computed.value && receipt ? computed.value === receipt : null;
  let body;
  if (poolError) {
    body = html`<${ErrorBox} title="Impossibile caricare l’elenco delle carte" error=${poolError} />
      <pre class="small" style="white-space:pre-wrap;margin:0">${serializeDecklist(list)}</pre>`;
  } else if (!pool) {
    body = html`<${Loading} label="Caricamento delle carte…" />`;
  } else {
    body = html`<${DeckSummary} list=${list} pool=${pool} />
      <${ManaCurve} list=${list} pool=${pool} />
      ${diff &&
      html`<div class="stack-sm">
        <h3 class="small muted mb-0" style=${SECTION_TITLE}>${`Cambi rispetto al GP ${prevVersion}`}</h3>
        <${DiffView} diff=${diff} max=${ctx.settings.maxChanges} />
      </div>`}
      <${DecklistView} list=${list} pool=${pool} wide added=${added} removed=${diff ? diff.removed : null} />`;
  }
  return html`<${Card} title=${`Lista del GP ${version}`} icon="cards">
    <div class="stack">
      <div class="row small">
        <${Icon} name="fingerprint" size=${16} />
        <${Fingerprint} value=${receipt} />
        ${verified === true &&
        html`<${Badge} tone="ok" icon="check" title="L’impronta calcolata da questa lista coincide con la ricevuta pubblica">verificata</${Badge}>`}
        ${verified === false &&
        html`<${Badge} tone="warn" icon="alert" title="L’impronta calcolata da questa lista non coincide con la ricevuta pubblica">non coincide</${Badge}>`}
        ${sub && html`<span class="muted">${`consegnata ${formatDateTime(sub.at)}${submitterText(ctx, deck, sub)}`}</span>`}
      </div>
      ${body}
    </div>
  </${Card}>`;
}

function PerformanceCard({ deck }) {
  const ctx = useLeague();
  const stats = ctx.season && ctx.season.decks ? ctx.season.decks[deck.id] : null;
  const completed = (ctx.season && ctx.season.completedGps) || [];
  const running = currentPilot(ctx, deck.id);
  const runningVersion = running ? effectiveVersion(deck, running.gp.number) : null;
  const finalRow = (n) => {
    const final = ctx.gpByNumber[n]?.final;
    return final && Array.isArray(final.decks) ? final.decks.find((r) => r.deckId === deck.id) || null : null;
  };
  return html`<${Card}
    title="Rendimento"
    icon="trophy"
    actions=${completed.length > 0 &&
    html`<${Badge} tone="outline">${`${plural((stats && stats.points) || 0, 'punto', 'punti')} · ${(stats && stats.matchWins) || 0}-${(stats && stats.matchLosses) || 0}`}</${Badge}>`}
  >
    <div class="stack">
      ${running &&
      html`<${Alert}
        tone="info"
        icon="flag"
        title=${`In gara nel GP ${running.gp.number}`}
        actions=${html`<${Button} size="sm" icon="chevron-right" href=${href('l', ctx.lid, 'gp', running.gp.number)}>Apri il GP</${Button}>`}
      >
        <div class="row">
          <span>Lo guida</span>
          <${PlayerChip} pid=${running.pid} />
          ${runningVersion != null && html`<span class="muted">${`con la lista del GP ${runningVersion}`}</span>`}
        </div>
      </${Alert}>`}
      ${completed.length === 0
        ? html`<p class="small muted mb-0">Nessun GP concluso finora: i punti del mazzo arrivano alla fine di ogni Gran Premio.</p>`
        : html`<div class="table-wrap">
            <table class="table">
              <thead>
                <tr><th>GP</th><th>Pilota</th><th class="center" title="Match vinti e persi">V-S</th><th class="num">Punti</th></tr>
              </thead>
              <tbody>
                ${completed.map((n) => {
                  const g = stats && stats.perGp ? stats.perGp[n] || stats.perGp[String(n)] : null;
                  const row = finalRow(n);
                  const gpLink = html`<a href=${href('l', ctx.lid, 'gp', n)}>GP ${n}</a>`;
                  if (!g) {
                    return html`<tr key=${n}>
                      <td>${gpLink}</td>
                      <td colspan="3" class="small muted">Non corre in questo GP: 0 punti</td>
                    </tr>`;
                  }
                  return html`<tr key=${n} class=${g.pilotId === ctx.myPid ? 'is-me' : ''}>
                    <td>${gpLink}</td>
                    <td><${PlayerChip} pid=${g.pilotId} /></td>
                    <td class="center num">${row ? `${row.matchWins}-${row.matchLosses}` : '—'}</td>
                    <td class="num"><span class="points">${g.points}</span></td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>`}
      <p class="tiny muted mb-0">I punti di un mazzo vanno al suo costruttore nel campionato costruttori, chiunque l’abbia guidato.</p>
    </div>
  </${Card}>`;
}

/** "vinto 2–1", "perso a tavolino"… for the deck driven by `pid` in `match`, or null without a result. */
function deckResultText(match, pid) {
  if (!match || match.planned || !hasResult(match) || match.status === 'disputed') return null;
  const absent = forfeitOf(match);
  if (absent.length) return absent.includes(pid) ? 'perso a tavolino' : 'vinto a tavolino';
  const mine = pid === match.p1 ? match.g1 : match.g2;
  const theirs = pid === match.p1 ? match.g2 : match.g1;
  return `${mine > theirs ? 'vinto' : 'perso'} ${mine}–${theirs}`;
}

/** «Chi l’ha guidato»: in every GP from its draft on, who drove the deck and the decks it met, round by round. */
function DeckDriversCard({ deck }) {
  const ctx = useLeague();
  const gps = ctx.gps.filter((g) => g.status !== 'development');
  if (!gps.length) return null;
  return html`<${Card} title="Chi l’ha guidato" icon="flag">
    <div class="stack-sm">
      ${gps.map((g) => {
        const n = g.number;
        const pilot = ctx.pilotOfDeck(n, deck.id);
        if (!pilot) {
          return html`<div key=${n} class="row" style="padding:6px 0;border-bottom:1px solid var(--border)">
            <strong>GP ${n}</strong><span class="small muted">${g.status === 'draft' ? 'non ancora scelto' : 'nessuno l’ha scelto: niente punti'}</span>
          </div>`;
        }
        return html`<div key=${n} class="stack-sm" style="gap:4px;padding:6px 0;border-bottom:1px solid var(--border)">
          <div class="row"><strong>GP ${n}</strong><span class="small muted">lo guida</span><${PlayerChip} pid=${pilot} /></div>
          ${pilotRounds(ctx, n, pilot).map((r) => {
            if (r.bye) return html`<div key=${r.round} class="small muted">Turno ${r.round}: riposa</div>`;
            const result = deckResultText(r.match, pilot);
            return html`<div key=${r.round} class="row small" style="gap:6px">
              <span class="muted">Turno ${r.round}: contro</span>
              ${r.oppDeckId ? html`<${DeckChip} deckId=${r.oppDeckId} />` : html`<span>${ctx.nameOf(r.opponent)}</span>`}
              <span class="tiny muted">guidato da ${ctx.nameOf(r.opponent)}</span>
              ${result && html`<${Badge} tone=${result.startsWith('vinto') ? 'ok' : 'neutral'}>${result}</${Badge}>`}
            </div>`;
          })}
        </div>`;
      })}
    </div>
  </${Card}>`;
}

function DeckNotFound() {
  const ctx = useLeague();
  return html`<${Card}>
    <${EmptyState}
      icon="cards"
      title="Mazzo non trovato"
      action=${html`<${Button} variant="primary" icon="chevron-left" href=${href('l', ctx.lid, 'mazzi')}>Torna ai mazzi</${Button}>`}
    >
      Il link potrebbe essere sbagliato, oppure il mazzo è stato rimosso dall’organizzatore.
    </${EmptyState}>
  </${Card}>`;
}

/** Organizer control on the deck page: withdraw the deck from the next drafts, or put it back in. */
function DeckActiveButton({ deck }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const withdrawn = deck.active === false;
  const name = deck.name || 'Mazzo senza nome';

  // A «Solo pilota» does not build: their decks stay withdrawn (Gestione can make them a constructor again).
  if (withdrawn && ctx.participantsById[deck.ownerId]?.isConstructor !== true) {
    return html`<span class="small muted">Ritirato: ${ctx.nameOf(deck.ownerId)} è solo pilota (si cambia da Gestione).</span>`;
  }
  const toggle = async () => {
    if (busy) return;
    const message = withdrawn
      ? 'Torna tra i mazzi della sua scuderia e si potrà scegliere nei prossimi draft.'
      : 'Non si potrà più scegliere nei prossimi draft, quindi non farà punti. Le liste restano.';
    const ok = await confirmDialog({
      title: withdrawn ? `Rimettere in gara «${name}»?` : `Ritirare «${name}»?`,
      message,
      confirmLabel: withdrawn ? 'Rimetti in gara' : 'Ritira il mazzo',
      danger: !withdrawn,
    });
    if (!ok) return;
    await run(() => api.setDeckActive(ctx.lid, deck.id, withdrawn), {
      success: withdrawn ? `«${name}» è di nuovo in gara.` : `«${name}» è stato ritirato.`,
    });
  };
  return html`<${Button} variant="ghost" icon=${withdrawn ? 'refresh' : 'x'} loading=${busy} onClick=${toggle}>
    ${withdrawn ? 'Rimetti in gara' : 'Ritira il mazzo'}
  </${Button}>`;
}

function DeckPage({ deck, query }) {
  const ctx = useLeague();
  const [editing, setEditing] = useState(false);
  const { pool, error: poolError } = usePool(ctx.settings.sets);
  const versions = versionsOf(deck);

  // Version shown: ?v=<gp> selects the list in force for that GP, otherwise the one for the current GP.
  const requested = Number.parseInt(query && query.v, 10);
  const hasRequest = Number.isInteger(requested) && requested >= 1;
  const fromQuery = hasRequest ? effectiveVersion(deck, requested) : null;
  const fallback = effectiveVersion(deck, ctx.league.currentGp) ?? (versions.length ? versions[versions.length - 1] : null);
  const selected = fromQuery ?? fallback;

  const { entry, loading, error, reload } = useEffectiveList(deck, selected ?? 0);
  const prevRes = useEffectiveList(deck, selected != null ? selected - 1 : 0);
  // While another version loads the hook still returns the previous one: never show it under the wrong title.
  // (A failed entry of the version shown stays on screen while it is fetched again.)
  const ready = !loading || (!!entry && !entry.hidden && entry.version === selected);
  const list = ready && entry && !entry.hidden && entry.list ? entry.list : null;
  // The link saved with the version shown: visible exactly when the list is.
  const link = moxfieldLinkOf(list);
  const prevEntry = prevRes.entry;
  const prevList =
    !prevRes.loading && prevEntry && !prevEntry.hidden && prevEntry.list && selected != null && prevEntry.version < selected
      ? prevEntry.list
      : null;
  const diff = useMemo(() => (list && prevList ? diffDecklists(prevList, list) : null), [list, prevList]);
  const added = useMemo(() => (diff ? new Set(diff.added.map((e) => e.name)) : null), [diff]);

  const colors = list ? listColors(list, pool) : null;
  const canManage = ctx.isAdmin || (!!ctx.myPid && deck.ownerId === ctx.myPid);
  const action = canManage ? editAction(ctx, deck) : null;
  const stats = ctx.season && ctx.season.decks ? ctx.season.decks[deck.id] : null;
  const started = !!ctx.season && ctx.season.completedGps.length > 0;

  let note = null;
  if (hasRequest && fromQuery == null) note = `Nel GP ${requested} questo mazzo non aveva ancora una lista: ecco la versione più recente.`;
  else if (hasRequest && fromQuery !== requested) note = `Per il GP ${requested} vale la lista del GP ${fromQuery} (nessun cambio).`;

  let content;
  if (selected == null) {
    content = html`<${Card}>
      <${EmptyState} icon="cards" title="Nessuna lista consegnata">Il costruttore non ha ancora consegnato la lista di questo mazzo.</${EmptyState}>
    </${Card}>`;
  } else if (!ready) {
    content = html`<${Card}><${Loading} label="Caricamento della lista…" /></${Card}>`;
  } else if (entry && entry.error) {
    content = html`<${Card} title=${`Lista del GP ${selected}`} icon="cards">
      <${ErrorBox} title="Impossibile caricare la lista" error=${entry.error} retry=${reload} />
    </${Card}>`;
  } else if (entry === undefined && error) {
    content = html`<${ErrorBox} title="Impossibile caricare la lista" error=${error} retry=${reload} />`;
  } else if (entry && entry.hidden) {
    content = html`<${HiddenVersion} deck=${deck} version=${selected} />`;
  } else if (!list) {
    content = html`<${Alert} tone="warn" title="Lista non trovata">
      <p>${`La versione del GP ${selected} risulta consegnata, ma la lista non si trova. Avvisa l’organizzatore.`}</p>
    </${Alert}>`;
  } else {
    content = html`<${VisibleVersion}
      deck=${deck}
      version=${selected}
      list=${list}
      prevVersion=${prevEntry ? prevEntry.version : null}
      diff=${diff}
      added=${added}
      pool=${pool}
      poolError=${poolError}
    />`;
  }

  return html`<div class="stack">
    <div class="row">
      <${Button} variant="ghost" size="sm" icon="chevron-left" href=${href('l', ctx.lid, 'mazzi')}>Tutti i mazzi</${Button}>
    </div>
    <section class="card deck-card" style=${teamStyle(ctx, deck.ownerId)}>
      <div class="row-between" style="align-items:flex-start;flex-wrap:nowrap">
        <h2 class="mb-0" style="min-width:0;overflow-wrap:anywhere">${deck.name || 'Mazzo senza nome'}</h2>
        ${colors != null && html`<${ColorPips} colors=${colors} />`}
      </div>
      <div class="row small">
        <span class="muted">Mazzo ${deck.slot} di</span>
        <${PlayerChip} pid=${deck.ownerId} avatar />
        ${deck.active === false && html`<${Badge} tone="danger">ritirato</${Badge}>`}
        ${started && stats && html`<span class="muted">${`· ${plural(stats.points, 'punto', 'punti')} in stagione`}</span>`}
      </div>
      <div class="row">
        ${link && html`<${Button} icon="external" href=${link} target="_blank" rel="noopener noreferrer">Apri su Moxfield</${Button}>`}
        ${list && html`<${CopyListButton} list=${list} size=${null} />`}
        ${action &&
        action.label &&
        html`<${Button} variant=${action.primary ? 'primary' : 'secondary'} icon=${action.icon} onClick=${() => setEditing(true)}>
          ${action.label}
        </${Button}>`}
        ${ctx.isAdmin && ctx.league.status === 'active' && html`<${DeckActiveButton} deck=${deck} />`}
      </div>
      ${action && action.reason && ctx.league.status === 'active' && html`<span class="tiny muted">${action.reason}</span>`}
    </section>
    ${note && html`<${Alert} tone="info"><p>${note}</p></${Alert}>`}
    ${versions.length > 0 && html`<${VersionsCard} deck=${deck} versions=${versions} selected=${selected} />`}
    ${content}
    <${DeckDriversCard} deck=${deck} />
    <${PerformanceCard} deck=${deck} />
    ${editing && html`<${DeckEditor} ownerId=${deck.ownerId} slot=${deck.slot} onClose=${() => setEditing(false)} />`}
  </div>`;
}

/** #/l/:lid/mazzi/:deckId (optional ?v=<gp> selects the list version in force for that GP). */
export function DeckView({ deckId, query = {} }) {
  const ctx = useLeague();
  const deck = ctx.decksById[deckId];
  if (!deck) return html`<${DeckNotFound} />`;
  return html`<${DeckPage} deck=${deck} query=${query || {}} />`;
}
