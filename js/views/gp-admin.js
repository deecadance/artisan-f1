// Organizer panel of a GP page, adapted to the phase: dates and draft start (development), undo and race start
// (draft), Swiss rounds, absences and closing (racing), penalties and reopening (completed).
import { html, useEffect, useMemo, useState } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Checkbox, Field, Segmented, confirmDialog, toast, useFieldId } from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { useAction, useLeague, useStore } from '../ui/hooks.js';
import { gp1RevealLocks, gpRounds, pilotRounds } from '../ui/derive.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, fromLocalInputValue, joinNames, plural, toLocalInputValue } from '../ui/format.js';
import { forfeitOf } from '../logic/results.js';
import { currentPicker, eligiblePilots, isDraftComplete, rollDiceOrder, standingsDraftOrder } from '../logic/draft.js';
import { isRevealed } from '../logic/phases.js';
import { DiceRolls } from './gp-draft.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** REGOLAMENTO: «le liste aggiornate si pubblicano tutte insieme almeno 24 ore prima del GP» (GP 2 on). */
const RULE_24H = 'il regolamento chiede di pubblicare le liste aggiornate almeno 24 ore prima del GP.';
/** The same rule at the draft start of GP 2 on, while the lists are not public yet. */
const NOT_PUBLIC_24H = 'Le liste aggiornate non sono ancora pubbliche: il regolamento chiede di pubblicarle almeno 24 ore prima del GP.';

/**
 * For GP n > 1 whose date is less than 24 hours after `at` (or already past): the 24-hour rule as a sentence that
 * starts with a space, '' otherwise.
 */
function late24h(n, dateMs, at) {
  if (n <= 1 || dateMs == null || dateMs - at >= DAY_MS) return '';
  return ` ${dateMs <= at ? 'La data del GP è già passata' : 'Al GP mancano meno di 24 ore'}: ${RULE_24H}`;
}

/* ---------------------------------------------------------------- development: dates */

function ScheduleCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n = gp.number;
  const storedDate = gp.date ? toLocalInputValue(fromLocalInputValue(gp.date)) : '';
  const storedReveal = toLocalInputValue(gp.revealAt);
  const [date, setDate] = useState(storedDate);
  const [reveal, setReveal] = useState(storedReveal);
  useEffect(() => {
    setDate(storedDate);
    setReveal(storedReveal);
  }, [storedDate, storedReveal]);
  const dateId = useFieldId('gp-date');
  const revealId = useFieldId('gp-reveal');
  const revealed = ctx.isRevealed(gp);
  const dateMs = fromLocalInputValue(date);
  const revealMs = fromLocalInputValue(reveal);
  const dirty = date !== storedDate || reveal !== storedReveal;
  // GP 1: its publication closes the constructors' sign-ups and deck creation.
  const locks = n === 1 ? gp1RevealLocks(ctx) : null;

  let warning = null;
  if (dateMs != null && revealMs != null && revealMs > dateMs) warning = 'La pubblicazione delle liste è fissata dopo l’inizio del GP.';
  else if (n > 1 && dateMs != null && revealMs != null && revealMs > dateMs - DAY_MS) {
    warning = 'Il regolamento chiede di pubblicare le liste aggiornate almeno 24 ore prima del GP.';
  } else if (n > 1 && dateMs != null && revealMs == null) {
    warning = `Manca l’orario di pubblicazione delle liste: ${RULE_24H}`;
  }
  const lockNote = !!locks && !revealed && revealMs != null && revealMs > ctx.now;

  const save = async () => {
    const now = Date.now();
    // The fresh clock, not the page's: the publication time may have passed since the last render.
    const revealedNow = isRevealed(gp, now);
    // Untouched fields keep their stored value (the inputs only have minute precision).
    const nextDate = date === storedDate ? gp.date ?? null : dateMs != null ? toLocalInputValue(dateMs) : null;
    const nextReveal = reveal === storedReveal ? gp.revealAt ?? null : revealMs;
    if (!revealedNow && nextReveal != null && nextReveal <= now) {
      const ok = await confirmDialog({
        title: 'Pubblicare subito le liste?',
        message: `L’orario di pubblicazione è già passato: salvando, le liste diventano subito visibili a tutti.${
          locks ? ` ${locks.text}` : late24h(n, fromLocalInputValue(nextDate), now)
        }`,
        confirmLabel: 'Salva e pubblica',
      });
      if (!ok) return;
    } else if (revealedNow && (nextReveal == null || nextReveal > now)) {
      // Every lock on players reads only the current publication time: hiding the lists again reopens them.
      const reopened =
        n === 1
          ? 'cambiare la propria lista e consegnare da solo la prima lista di un mazzo'
          : 'cambiare la propria lista';
      const ok = await confirmDialog({
        title: 'Nascondere di nuovo le liste?',
        message:
          `Le liste sono già pubbliche: con il nuovo orario tornano nascoste fino alla pubblicazione. Fino ad allora chi le ha già viste potrà di nuovo ${reopened}.` +
          `${n === 1 ? ' Si potranno anche creare nuovi mazzi e iscriversi come costruttore.' : ''}` +
          ' Se serve solo per una lista in ritardo, non nasconderle: un organizzatore può consegnarla anche adesso.',
        confirmLabel: 'Salva comunque',
        danger: true,
      });
      if (!ok) return;
    }
    run(() => api.setGpSchedule(ctx.lid, n, { date: nextDate, revealAt: nextReveal }), { success: 'Programma del GP salvato.' });
  };

  const publishNow = async () => {
    const extra = locks ? ` ${locks.text}` : late24h(n, dateMs, Date.now());
    const ok = await confirmDialog({
      title: `Pubblicare adesso le liste del GP ${n}?`,
      message: `Le liste consegnate diventano visibili a tutti; da quel momento solo un organizzatore può ancora modificarle.${extra}`,
      confirmLabel: 'Pubblica adesso',
    });
    if (ok) run(() => api.setGpSchedule(ctx.lid, n, { revealAt: 'now' }), { success: 'Liste pubblicate!' });
  };

  return html`<${Card} title="Date e pubblicazione" icon="calendar" tone="flat">
    <div class="stack">
      <div class="grid-2">
        <${Field} label="Data e ora del GP" id=${dateId} hint="Lascia vuoto se è ancora da fissare.">
          <input id=${dateId} class="input" type="datetime-local" value=${date} onInput=${(e) => setDate(e.currentTarget.value)} />
        </${Field}>
        <${Field}
          label="Pubblicazione delle liste"
          id=${revealId}
          hint=${revealed ? 'Le liste sono già pubbliche.' : 'A quest’ora le liste di tutti diventano visibili insieme.'}
        >
          <input id=${revealId} class="input" type="datetime-local" value=${reveal} onInput=${(e) => setReveal(e.currentTarget.value)} />
        </${Field}>
      </div>
      ${warning && html`<${Alert} tone="warn">${warning}</${Alert}>`}
      ${lockNote && html`<${Alert} tone=${locks.missing ? 'warn' : 'info'} icon="lock"><p>${locks.text}</p></${Alert}>`}
      <div class="row">
        <${Button} variant="primary" icon="check" loading=${busy} disabled=${!dirty} onClick=${save}>Salva</${Button}>
        ${!revealed && html`<${Button} variant="secondary" icon="eye" disabled=${busy} onClick=${publishNow}>Pubblica le liste adesso</${Button}>`}
      </div>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- development: start the draft */

/** Keeps the order of `list`, drops pids that are no longer in `pids` and appends the new ones. */
function reconcile(list, pids) {
  const wanted = new Set(pids);
  const kept = list.filter((pid) => wanted.has(pid));
  return [...kept, ...pids.filter((pid) => !kept.includes(pid))];
}

/** Copy of `list` with the item at `index` moved by `delta` (±1); unchanged at the edges. */
function moveItem(list, index, delta) {
  const j = index + delta;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[index], next[j]] = [next[j], next[index]];
  return next;
}

/** Up/down buttons for reorderable lists (large enough to tap on a phone). */
function MoveButtons({ name, index, count, onMove }) {
  return html`<span class="row" style="gap:4px;flex-wrap:nowrap">
    <${Button} variant="ghost" icon="chevron-up" title="Sposta su" aria-label=${`Sposta su ${name}`} disabled=${index === 0} onClick=${() => onMove(index, -1)} />
    <${Button} variant="ghost" icon="chevron-down" title="Sposta giù" aria-label=${`Sposta giù ${name}`} disabled=${index === count - 1} onClick=${() => onMove(index, 1)} />
  </span>`;
}

function StartDraftCard({ gp, restart = false, onDone }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n = gp.number;
  const eligible = eligiblePilots({ participants: ctx.participants, gpNumber: n });
  const currentOrder = gp.draftOrder || [];
  const [excluded, setExcluded] = useState(
    () => new Set(restart && currentOrder.length ? eligible.filter((pid) => !currentOrder.includes(pid)) : [])
  );
  const autoMethod = n === 1 ? 'dice' : 'standings';
  // Restarting starts from the order already in place (manual), so removing an absent pilot keeps the rest.
  const [method, setMethod] = useState(restart && currentOrder.length ? 'manual' : autoMethod);
  const [manual, setManual] = useState(() => (restart && currentOrder.length ? [...currentOrder] : null));
  const [tick, setTick] = useState(0);

  const pids = eligible.filter((pid) => !excluded.has(pid));
  const pidsKey = pids.join('|');
  const drivers = (ctx.season && ctx.season.drivers) || [];
  const seasonKey = drivers.map((d) => `${d.pid}:${d.position}`).join(',');
  // The dice must not change on every re-render: recompute only when the inputs change or on «Ritira».
  const preview = useMemo(
    () => (n === 1 ? rollDiceOrder(pids) : standingsDraftOrder({ pids, season: ctx.season })),
    [pidsKey, seasonKey, tick, n]
  );
  const manualOrder = reconcile(manual || preview.order, pids);
  const order = method === 'manual' ? manualOrder : preview.order;
  const dice = method === 'manual' ? null : preview.dice || null;

  const activeDecks = ctx.decks.filter((d) => d.active !== false);
  const noList = activeDecks.filter((d) => !ctx.hasList(d.id, n));
  const draftable = activeDecks.length - noList.length;
  const isCurrent = n === ctx.league.currentGp && ctx.league.status === 'active';
  const prev = ctx.gpByNumber[n - 1];
  const revealed = ctx.isRevealed(gp);
  const problems = [];
  if (!isCurrent) problems.push(`Il draft si può avviare solo per il GP in corso (ora è il GP ${ctx.league.currentGp}).`);
  else if (n > 1 && (!prev || prev.status !== 'completed')) problems.push(`Prima si conclude il GP ${n - 1}.`);
  if (pids.length < 2) problems.push('Servono almeno due piloti.');
  if (draftable < pids.length) {
    problems.push(`Mazzi con una lista per questo GP: ${draftable} per ${plural(pids.length, 'pilota', 'piloti')}. Ne serve almeno uno a testa.`);
  }
  const canStart = problems.length === 0 && order.length === pids.length;

  const toggle = (pid, on) =>
    setExcluded((prevSet) => {
      const next = new Set(prevSet);
      if (on) next.delete(pid);
      else next.add(pid);
      return next;
    });

  const changeMethod = (value) => {
    if (value === 'manual' && !manual) setManual(preview.order);
    setMethod(value);
  };

  const standingsReason = (pid) => {
    const d = drivers.find((row) => row.pid === pid);
    return d && Number.isInteger(d.position) ? `${d.position}° in classifica · ${plural(d.points, 'punto', 'punti')}` : 'non ancora in classifica';
  };

  const methodHelp = {
    dice: 'Ognuno tira un d20: chi fa di più sceglie per primo; chi fa pari ritira tra i pari.',
    standings: 'Sceglie per primo chi è ultimo nella classifica piloti, poi a salire; a pari posizione decidono i dadi.',
    manual: restart ? 'Parti dall’ordine attuale: togli chi è assente o cambia l’ordine con le frecce.' : 'Metti i piloti nell’ordine che preferisci con le frecce.',
  }[method];

  const options = [
    n === 1 ? { value: 'dice', label: 'Tiro di dado' } : { value: 'standings', label: 'Classifica' },
    { value: 'manual', label: 'Ordine manuale' },
  ];
  const canReroll = method !== 'manual' && (n === 1 || !!preview.dice);

  const start = async () => {
    const ok = await confirmDialog({
      title: restart ? 'Salvare il nuovo ordine di scelta?' : `Avviare il draft del GP ${n}?`,
      message: html`<div class="stack-sm">
        <p class="mb-0">Ordine di scelta:</p>
        <ol style="margin:0;padding-left:22px">
          ${order.map((pid) => html`<li key=${pid}>${ctx.nameOf(pid)}</li>`)}
        </ol>
        ${!revealed && html`<p class="mb-0">Le liste dei mazzi vengono pubblicate subito.</p>`}
      </div>`,
      confirmLabel: restart ? 'Salva l’ordine' : 'Avvia il draft',
    });
    if (!ok) return;
    run(
      async () => {
        await api.startDraft(ctx.lid, n, { order, dice, method });
        if (onDone) onDone();
      },
      { success: restart ? 'Nuovo ordine di scelta salvato.' : 'Draft avviato: si sceglie!' }
    );
  };

  return html`<${Card} title=${restart ? 'Rifai l’ordine di scelta' : 'Avvia il draft'} icon="dice" tone="flat">
    <div class="stack">
      <div class="stack-sm">
        <div class="field-label">Piloti al via</div>
        <p class="small muted mb-0">Togli la spunta a chi è assente: non entra nel draft e non corre questo GP.</p>
        ${eligible.length === 0 && html`<p class="small muted mb-0">Nessun pilota può correre questo GP.</p>`}
        ${eligible.map(
          (pid) => html`<${Checkbox} key=${pid} checked=${!excluded.has(pid)} onChange=${(on) => toggle(pid, on)}><${PlayerChip} pid=${pid} /></${Checkbox}>`
        )}
      </div>
      <div class="stack-sm">
        <div class="field-label">Ordine di scelta</div>
        <${Segmented} label="Come si decide l’ordine di scelta" value=${method} onChange=${changeMethod} options=${options} />
        <p class="small muted mb-0">${methodHelp}</p>
        <ol class="stack-sm" style="margin:0;padding:0;list-style:none">
          ${order.map(
            (pid, i) => html`<li key=${pid} class="pick-slot">
              <span class="pick-num" title=${`Sceglie per ${ordinalWord(i)}`}>${i + 1}</span>
              <div class="stack-sm" style="gap:2px;min-width:0;flex:1">
                <${PlayerChip} pid=${pid} />
                ${method === 'standings' && html`<span class="tiny muted">${standingsReason(pid)}</span>`}
              </div>
              ${method !== 'manual' && html`<${DiceRolls} rolls=${dice ? dice[pid] : null} />`}
              ${method === 'manual' &&
              html`<${MoveButtons} name=${ctx.nameOf(pid)} index=${i} count=${order.length} onMove=${(idx, delta) => setManual(moveItem(manualOrder, idx, delta))} />`}
            </li>`
          )}
        </ol>
        ${canReroll &&
        html`<div><${Button} size="sm" variant="secondary" icon="dice" onClick=${() => setTick((t) => t + 1)}>${n === 1 ? 'Ritira i dadi' : 'Ritira i dadi per i pari'}</${Button}></div>`}
      </div>
      ${!restart && n > 1 && !revealed && html`<${Alert} tone="warn" icon="eye-off"><p>${NOT_PUBLIC_24H}</p></${Alert}>`}
      ${noList.length > 0 &&
      html`<${Alert} tone="warn" title="Mazzi senza lista">
        <p>Senza una lista per il GP ${n} questi mazzi non entrano nel draft e non fanno punti in questo GP:</p>
        <div class="row">${noList.map((d) => html`<${DeckChip} key=${d.id} deckId=${d.id} />`)}</div>
      </${Alert}>`}
      ${problems.map((p) => html`<${Alert} key=${p} tone="danger">${p}</${Alert}>`)}
      <div class="row">
        <${Button} variant="primary" icon="play" loading=${busy} disabled=${!canStart} onClick=${start}>
          ${restart ? 'Salva il nuovo ordine' : 'Avvia il draft'}
        </${Button}>
        ${restart && onDone && html`<${Button} variant="ghost" disabled=${busy} onClick=${onDone}>Annulla</${Button}>`}
      </div>
      ${!restart && !revealed && html`<p class="small muted mb-0">Avviando il draft le liste dei mazzi vengono pubblicate subito.</p>`}
    </div>
  </${Card}>`;
}

/** «primo», «secondo»… for the pick slot titles (index from 0). */
function ordinalWord(i) {
  const words = ['primo', 'secondo', 'terzo', 'quarto', 'quinto', 'sesto', 'settimo', 'ottavo', 'nono', 'decimo'];
  return words[i] || `${i + 1}°`;
}

/* ---------------------------------------------------------------- draft */

function DraftAdminCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [reorder, setReorder] = useState(false);
  const n = gp.number;
  const picks = gp.picks || [];
  const order = gp.draftOrder || [];
  const picker = currentPicker(gp);
  const complete = isDraftComplete(gp);
  const last = picks[picks.length - 1];

  const undo = async () => {
    if (!last) return;
    const ok = await confirmDialog({
      title: 'Annullare l’ultima scelta?',
      message: `${ctx.nameOf(last.pid)} torna a scegliere e ${ctx.deckName(last.deckId)} torna disponibile.`,
      confirmLabel: 'Annulla la scelta',
      cancelLabel: 'Indietro',
      danger: true,
    });
    if (!ok) return;
    // The API refuses if someone picked meanwhile: only the pick shown in the dialog may be undone.
    const expect = { count: picks.length, pid: last.pid, deckId: last.deckId };
    run(() => api.undoLastPick(ctx.lid, n, { expect }), { success: 'Scelta annullata.' });
  };

  const startRace = async () => {
    const total = ctx.settings.roundsPerGp;
    const ok = await confirmDialog({
      title: `Avviare la gara del GP ${n}?`,
      message: `Si crea il turno 1 con accoppiamenti casuali${order.length % 2 ? ' (chi riposa vince 2-0)' : ''}. In tutto i turni sono ${total}: ogni turno successivo lo generi tu, alla svizzera, quando il precedente è finito. Dopo l’avvio i mazzi scelti non si possono più cambiare.`,
      confirmLabel: 'Avvia la gara',
    });
    if (ok) run(() => api.startRace(ctx.lid, n), { success: 'Si parte! Il turno 1 è pronto.' });
  };

  return html`<${Card} title="Draft" icon="dice" tone="flat">
      <div class="stack">
        <div class="row small">
          <${Icon} name="gauge" size=${16} />
          <span>Scelte fatte: <strong>${picks.length} di ${order.length}</strong></span>
          ${picker && html`<span class="muted">· tocca a</span><${PlayerChip} pid=${picker} />`}
        </div>
        ${picker &&
        picker !== ctx.myPid &&
        html`<p class="small muted mb-0">Puoi scegliere al posto di ${ctx.nameOf(picker)} (per esempio se gioca senza account) con «Scegli per ${ctx.nameOf(picker)}» sui mazzi qui sopra.</p>`}
        ${complete && html`<${Alert} tone="ok" title="Tutti hanno scelto">Avvia la gara quando siete pronti: gli accoppiamenti del turno 1 si creano in automatico.</${Alert}>`}
        <div class="row">
          ${complete && html`<${Button} variant="primary" icon="flag" loading=${busy} onClick=${startRace}>Avvia la gara</${Button}>`}
          <${Button} variant="secondary" icon="undo" disabled=${busy || !last} onClick=${undo}>Annulla l’ultima scelta</${Button}>
          ${!picks.length &&
          html`<${Button} variant="ghost" icon="refresh" disabled=${busy} onClick=${() => setReorder((r) => !r)}>
            ${reorder ? 'Chiudi' : 'Rifai l’ordine di scelta'}
          </${Button}>`}
        </div>
      </div>
    </${Card}>
    ${reorder && !picks.length && html`<${StartDraftCard} gp=${gp} restart onDone=${() => setReorder(false)} />`}`;
}

/* ---------------------------------------------------------------- racing */

/**
 * Matches of `pid` in GP n that «Segna assente» would forfeit (as api.markAbsent): still to be played (pending), or
 * forfeited by the opponent only. Reported or disputed matches were played and stay as they are.
 */
function openMatchesOf(ctx, n, pid) {
  return pilotRounds(ctx, n, pid)
    .filter((r) => r.match)
    .map((r) => r.match)
    .filter((m) => {
      const absent = forfeitOf(m);
      if (absent.length) return !absent.includes(pid);
      return m.status === 'pending';
    });
}

/** Matches of `pid` in GP n already played but not confirmed yet (reported or disputed). */
function unsettledMatchesOf(ctx, n, pid) {
  return pilotRounds(ctx, n, pid)
    .filter((r) => r.match && forfeitOf(r.match).length === 0 && (r.match.status === 'reported' || r.match.status === 'disputed'))
    .map((r) => r.match);
}

function AbsencesBlock({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n = gp.number;
  const pilots = gp.pilots || [];
  const absent = new Set(gp.absent || []);
  const ordered = [...ctx.participants.map((p) => p.id).filter((id) => pilots.includes(id)), ...pilots.filter((id) => !ctx.participantsById[id])];

  const markAbsent = async (pid) => {
    const open = openMatchesOf(ctx, n, pid);
    const unsettled = unsettledMatchesOf(ctx, n, pid);
    const name = ctx.nameOf(pid);
    const opponentsOf = (list) => joinNames(list.map((m) => ctx.nameOf(m.p1 === pid ? m.p2 : m.p1)));
    const lost = open.length
      ? `${name} perde a tavolino 0-2 ${open.length === 1 ? 'il match' : `i ${open.length} match`} ancora da giocare (contro ${opponentsOf(open)}); se l’avversario era già assente, il match lo perdono tutti e due. `
      : '';
    let unsettledNote = '';
    if (unsettled.length === 1) unsettledNote = ` Quello ancora da confermare (contro ${opponentsOf(unsettled)}) puoi confermarlo tu con «Gestisci».`;
    else if (unsettled.length > 1) unsettledNote = ` Quelli ancora da confermare (contro ${opponentsOf(unsettled)}) puoi confermarli tu con «Gestisci».`;
    const ok = await confirmDialog({
      title: `Segnare assente ${name}?`,
      message: `${lost}Non entra negli accoppiamenti dei turni successivi. I match già giocati restano validi.${unsettledNote}`,
      confirmLabel: 'Segna assente',
      danger: true,
    });
    if (!ok) return;
    run(() => api.markAbsent(ctx.lid, n, pid), {
      success: open.length ? `Assenza di ${name} registrata: ${plural(open.length, 'match', 'match')} a tavolino.` : `Assenza di ${name} registrata.`,
    });
  };

  const markPresent = (pid) =>
    run(() => api.markPresent(ctx.lid, n, pid), {
      success: `${ctx.nameOf(pid)} rientra negli accoppiamenti dei prossimi turni. I match già persi a tavolino restano: per toglierne uno usa «Gestisci».`,
    });

  return html`<div class="stack-sm">
    <div class="field-label">Assenze</div>
    <p class="small muted mb-0">
      Chi non si presenta, o se ne va prima della fine, perde a tavolino 0-2 i match che non ha giocato e non entra negli accoppiamenti dei turni
      successivi. Per un solo match usa «Gestisci» sul match.
    </p>
    ${ordered.map((pid) => {
      const open = openMatchesOf(ctx, n, pid);
      const lost = pilotRounds(ctx, n, pid).filter((r) => r.match && forfeitOf(r.match).includes(pid)).length;
      const away = absent.has(pid);
      return html`<div key=${pid} class="row-between" style="padding:4px 0;border-bottom:1px solid var(--border)">
        <span class="row" style="min-width:0">
          <${PlayerChip} pid=${pid} />
          ${away && html`<${Badge} tone="warn">assente</${Badge}>`}
          ${lost > 0 && html`<${Badge} tone="danger">${plural(lost, 'match', 'match')} a tavolino</${Badge}>`}
        </span>
        <span class="row">
          ${!away && open.length > 0 && html`<span class="tiny muted">${`se assente perde ${plural(open.length, 'match', 'match')}`}</span>`}
          ${away
            ? html`<${Button} size="sm" variant="ghost" icon="undo" disabled=${busy} onClick=${() => markPresent(pid)}>Segna presente</${Button}>`
            : html`<${Button} size="sm" variant="ghost" icon="x" disabled=${busy} onClick=${() => markAbsent(pid)}>Segna assente</${Button}>`}
        </span>
      </div>`;
    })}
  </div>`;
}

/** The toast after a pairing: the round and, if some could not be avoided, the rematches. */
function pairedText(r, verb) {
  return `Turno ${r.round} ${verb}.${r.rematches ? ' Non è stato possibile evitare tutte le rivincite.' : ''}`;
}

function RaceAdminCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n = gp.number;
  const matches = ctx.matchesByGp[n] || [];
  const count = (status) => matches.filter((m) => m.status === status).length;
  const pending = count('pending');
  const reported = count('reported');
  const disputed = count('disputed');
  const confirmed = count('confirmed');
  const forfeits = matches.filter((m) => forfeitOf(m).length > 0).length;
  const rounds = gpRounds(ctx, n);
  const last = rounds[rounds.length - 1] || null;
  const played = last ? last.round : 0;
  const total = ctx.settings.roundsPerGp;
  const absent = new Set(gp.absent || []);
  const present = (gp.pilots || []).filter((pid) => !absent.has(pid));
  const lastGp = n >= ctx.settings.gpCount;
  const after = lastGp ? 'si chiude la stagione con l’assegnazione dei titoli' : `si apre lo sviluppo verso il GP ${n + 1}`;
  const allDone = matches.length > 0 && confirmed === matches.length;
  const moreRounds = played < total;
  const canPair = allDone && moreRounds && present.length >= 2;
  // As api.pairNextRound with redo: the last round can be paired again while none of its matches was touched.
  const untouched =
    !!last &&
    last.matches.length > 0 &&
    last.matches.every((m) => m.status === 'pending' && forfeitOf(m).length === 0 && Object.keys(m.reports || {}).length === 0);

  const missing = [];
  if (pending) missing.push(`${pending} match da giocare`);
  if (reported) missing.push(`${plural(reported, 'risultato', 'risultati')} da confermare`);
  if (disputed) missing.push(plural(disputed, 'risultato contestato', 'risultati contestati'));
  const missingCount = pending + reported + disputed;

  const pairNext = async () => {
    const next = played + 1;
    const ok = await confirmDialog({
      title: `Generare il turno ${next}?`,
      message: `Accoppiamenti alla svizzera: si affrontano piloti con punti simili, evitando chi si è già incontrato in questo GP.${
        present.length % 2 ? ' Chi riposa vince 2-0.' : ''
      }${absent.size ? ' Chi è segnato assente non entra negli accoppiamenti.' : ''}`,
      confirmLabel: `Genera il turno ${next}`,
    });
    if (!ok) return;
    run(async () => {
      const r = await api.pairNextRound(ctx.lid, n);
      toast(pairedText(r, 'pronto'), { tone: 'ok' });
    });
  };

  const redo = async () => {
    const ok = await confirmDialog({
      title: `Rifare gli accoppiamenti del turno ${played}?`,
      message: `I match del turno ${played} vengono cancellati e accoppiati di nuovo, tenendo conto delle assenze. Si può fare solo finché nessun match del turno ha un risultato.`,
      confirmLabel: 'Rifai gli accoppiamenti',
      danger: true,
    });
    if (!ok) return;
    run(async () => {
      const r = await api.pairNextRound(ctx.lid, n, { redo: true });
      toast(pairedText(r, 'accoppiato di nuovo'), { tone: 'ok' });
    });
  };

  const close = async () => {
    const ok = await confirmDialog({
      title: `Concludere il GP ${n}?`,
      message: `I punti vanno nelle classifiche piloti e costruttori e ${after}.${
        moreRounds ? ` Attenzione: ${played === 1 ? 'si è giocato 1 turno' : `si sono giocati ${played} turni`} su ${total}.` : ''
      }`,
      confirmLabel: 'Concludi il GP',
      danger: moreRounds,
    });
    if (!ok) return;
    run(() => api.completeGp(ctx.lid, n), {
      success: lastGp ? 'GP concluso: la stagione è finita!' : `GP ${n} concluso!`,
    });
  };

  let doneText = 'Tutti i risultati sono confermati: la classifica della serata è definitiva.';
  if (canPair) doneText = `Tutti i risultati del turno ${played} sono confermati: genera il turno ${played + 1} quando siete pronti.`;
  else if (moreRounds) doneText = 'Tutti i risultati sono confermati, ma per un altro turno servono almeno 2 piloti presenti: puoi concludere il GP.';

  return html`<${Card} title="Gara" icon="flag" tone="flat">
    <div class="stack">
      <div class="row small">
        <${Icon} name="gauge" size=${16} />
        <span>Turno <strong>${played} di ${total}</strong></span>
      </div>
      <div class="row">
        <${Badge} tone="ok">${plural(confirmed, 'confermato', 'confermati')}</${Badge}>
        ${forfeits > 0 && html`<${Badge} tone="danger">${forfeits} a tavolino</${Badge}>`}
        ${reported > 0 && html`<${Badge} tone="warn">${reported} da confermare</${Badge}>`}
        ${disputed > 0 && html`<${Badge} tone="danger">${plural(disputed, 'contestato', 'contestati')}</${Badge}>`}
        ${pending > 0 && html`<${Badge}>${pending} da giocare</${Badge}>`}
      </div>
      <p class="small muted mb-0">
        Per inserire o correggere un risultato, o per una sconfitta a tavolino, usa «Gestisci» sul match: il risultato dell’organizzatore
        vale come confermato.
      </p>
      <${AbsencesBlock} gp=${gp} />
      ${allDone
        ? html`<${Alert}
            tone="ok"
            title=${canPair ? `Turno ${played} concluso` : 'Tutto pronto per la bandiera a scacchi'}
            actions=${html`${canPair && html`<${Button} variant="primary" icon="play" loading=${busy} onClick=${pairNext}>Genera il turno ${played + 1}</${Button}>`}
              <${Button} variant=${canPair ? 'secondary' : 'primary'} icon="flag" disabled=${busy} onClick=${close}>Concludi il GP</${Button}>`}
          >
            <p>${doneText}</p>
          </${Alert}>`
        : html`<p class="small mb-0">
            <strong>Per ${moreRounds ? `il turno ${played + 1}` : 'concludere il GP'} ${missingCount === 1 ? 'manca' : 'mancano'}:</strong>${' '}${
              missing.length ? joinNames(missing) : 'i risultati di tutti i match'
            }.
          </p>`}
      ${untouched &&
      html`<div class="row">
        <${Button} size="sm" variant="ghost" icon="refresh" disabled=${busy} onClick=${redo}>Rifai gli accoppiamenti del turno ${played}</${Button}>
      </div>`}
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- completed */

function PenaltiesCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [pid, setPid] = useState('');
  const [reason, setReason] = useState('');
  const pidId = useFieldId('penalty-pid');
  const reasonId = useFieldId('penalty-reason');
  const n = gp.number;
  const penalties = gp.penalties || [];
  const penalized = new Set(penalties.map((p) => p.pid));
  const pilots = gp.pilots || [];
  // Everybody in join order (the GP's pilots first), then pilots no longer in the league.
  const ids = ctx.participants.map((p) => p.id);
  const candidates = [...ids.filter((id) => pilots.includes(id)), ...ids.filter((id) => !pilots.includes(id)), ...pilots.filter((id) => !ids.includes(id))].filter(
    (id) => !penalized.has(id)
  );
  const selected = candidates.includes(pid) ? pid : '';

  const add = async () => {
    if (!selected) {
      toast('Scegli chi riceve la penalità.', { tone: 'warn' });
      return;
    }
    const why = reason.trim();
    if (why.length < 3) {
      toast('Scrivi il motivo della penalità.', { tone: 'warn' });
      return;
    }
    const name = ctx.nameOf(selected);
    const ok = await confirmDialog({
      title: `Penalità a ${name}?`,
      message: `${name} prende 0 punti nel GP ${n}, sia nel campionato piloti sia in quello costruttori, e quel GP non gli conta come GP vinto. Gli altri partecipanti mantengono i loro punti.`,
      confirmLabel: 'Assegna la penalità',
      danger: true,
    });
    if (!ok) return;
    run(
      async () => {
        await api.addPenalty(ctx.lid, n, { pid: selected, reason: why });
        setPid('');
        setReason('');
      },
      { success: 'Penalità registrata.' }
    );
  };

  const remove = async (p) => {
    const ok = await confirmDialog({
      title: `Togliere la penalità a ${ctx.nameOf(p.pid)}?`,
      message: `Tornano i suoi punti del GP ${n} in entrambe le classifiche.`,
      confirmLabel: 'Togli la penalità',
    });
    if (ok) run(() => api.removePenalty(ctx.lid, n, p.pid), { success: 'Penalità tolta.' });
  };

  return html`<${Card} title="Penalità di fair play" icon="shield" tone="flat">
    <div class="stack">
      <p class="small muted mb-0">
        Chi viola il fair play (concessioni, accordi sul risultato, gioco deliberatamente scorretto) perde tutti i punti di questo GP, in entrambe le classifiche. Le dispute le decidono a maggioranza i partecipanti non coinvolti.
      </p>
      ${penalties.length === 0
        ? html`<p class="small mb-0">Nessuna penalità in questo GP.</p>`
        : html`<div class="stack-sm">
            ${penalties.map(
              (p) => html`<div key=${p.pid} class="row-between" style="padding:4px 0;border-bottom:1px solid var(--border)">
                <span class="row" style="min-width:0"><${PlayerChip} pid=${p.pid} />${p.reason && html`<span class="small muted">${p.reason}</span>`}</span>
                <${Button} size="sm" variant="ghost" icon="trash" disabled=${busy} onClick=${() => remove(p)}>Togli</${Button}>
              </div>`
            )}
          </div>`}
      <div class="grid-2">
        <${Field} label="Partecipante" id=${pidId}>
          <select id=${pidId} class="select" value=${selected} onChange=${(e) => setPid(e.currentTarget.value)}>
            <option value="">Scegli…</option>
            ${candidates.map((id) => html`<option key=${id} value=${id}>${ctx.nameOf(id)}</option>`)}
          </select>
        </${Field}>
        <${Field} label="Motivo" id=${reasonId}>
          <input id=${reasonId} class="input" maxlength="200" value=${reason} placeholder="es. accordo sul risultato" onInput=${(e) => setReason(e.currentTarget.value)} />
        </${Field}>
      </div>
      <div class="row">
        <${Button} variant="danger" icon="shield" loading=${busy} disabled=${!candidates.length} onClick=${add}>Assegna la penalità</${Button}>
      </div>
    </div>
  </${Card}>`;
}

function ReopenCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n = gp.number;
  const completed = ctx.gps.filter((g) => g.status === 'completed').map((g) => g.number);
  const lastCompleted = completed.length ? Math.max(...completed) : null;
  const next = ctx.gpByNumber[n + 1];
  const finished = ctx.league.status === 'finished';
  const nextOk = next ? next.status === 'development' : finished;
  const can = n === lastCompleted && nextOk;

  let why = 'Questo GP non si può più riaprire.';
  if (n !== lastCompleted && lastCompleted != null) why = `Si può riaprire solo l’ultimo GP concluso (il GP ${lastCompleted}).`;
  else if (next && next.status !== 'development') why = `Il GP ${n + 1} è già cominciato: questo GP non si può più riaprire.`;

  const reopen = async () => {
    // While GP n is reopened the lists of GP n+1 cannot be delivered, but a reveal already scheduled still happens.
    const now = Date.now();
    const nextRevealed = isRevealed(next, now);
    const pendingReveal = next && typeof next.revealAt === 'number' && !nextRevealed ? next.revealAt : null;
    let tail = finished ? ' La stagione torna in corso.' : '';
    if (pendingReveal != null) {
      tail =
        ` Finché il GP ${n} resta riaperto nessuno può consegnare le liste del GP ${n + 1}, che però si pubblicano comunque` +
        ` all’orario fissato (${formatDateTime(pendingReveal)}): concludi di nuovo il GP prima di allora oppure sposta la pubblicazione.`;
    } else if (next && !nextRevealed) {
      tail = ` Il GP ${n + 1} resta in attesa e, finché il GP ${n} è riaperto, nessuno può consegnare le liste del GP ${n + 1}.`;
    } else if (next) {
      tail = ` Il GP ${n + 1} resta in attesa.`;
    }
    const ok = await confirmDialog({
      title: `Riaprire il GP ${n}?`,
      message: `Il GP torna in gara e i suoi punti escono dalle classifiche finché non lo concludi di nuovo: così puoi correggere risultati e assenze.${tail}`,
      confirmLabel: 'Riapri il GP',
      danger: true,
    });
    if (ok) run(() => api.reopenGp(ctx.lid, n), { success: `GP ${n} riaperto: correggi e poi concludilo di nuovo.` });
  };

  return html`<${Card} title="Correggere il GP" icon="undo" tone="flat">
    ${can
      ? html`<div class="row-between">
          <p class="small muted mb-0">Serve correggere un risultato o un’assenza? Riapri il GP, correggi e concludilo di nuovo.</p>
          <${Button} variant="secondary" icon="undo" loading=${busy} onClick=${reopen}>Riapri il GP</${Button}>
        </div>`
      : html`<p class="small muted mb-0">${why}</p>`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- panel */

/** GP controls for organizers (render only when ctx.isAdmin). */
export function AdminPanel({ gp }) {
  const status = gp.status;
  return html`<section id="gp-admin" class="stack" style="scroll-margin-top:72px" aria-label="Pannello organizzatore">
    <div class="row">
      <${Icon} name="crown" />
      <h2 class="mb-0">Pannello organizzatore</h2>
      <${Badge} tone="info">solo organizzatori</${Badge}>
    </div>
    ${status === 'development' && html`<${ScheduleCard} gp=${gp} /><${StartDraftCard} gp=${gp} />`}
    ${status === 'draft' && html`<${DraftAdminCard} gp=${gp} />`}
    ${status === 'racing' && html`<${RaceAdminCard} gp=${gp} /><${PenaltiesCard} gp=${gp} />`}
    ${status === 'completed' && html`<${PenaltiesCard} gp=${gp} /><${ReopenCard} gp=${gp} />`}
  </section>`;
}
