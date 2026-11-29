// Organizer panel of a GP page, adapted to the phase: dates and draft start (development), undo and race
// start (draft), tiebreaks and closing (racing), penalties and reopening (completed).
import { html, useEffect, useMemo, useState } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Checkbox, Field, Modal, Segmented, confirmDialog, toast, useFieldId } from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { useAction, useLeague, useStore } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, fromLocalInputValue, joinNames, ordinal, plural, toLocalInputValue } from '../ui/format.js';
import { currentPicker, eligiblePilots, isDraftComplete, rollDiceOrder, standingsDraftOrder } from '../logic/draft.js';
import { isRevealed } from '../logic/phases.js';
import { roundRobin } from '../logic/schedule.js';
import { DiceRolls } from './gp-draft.js';
import { gpTable, inPilotOrder } from './gp-race.js';

const DAY_MS = 24 * 60 * 60 * 1000;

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

  let warning = null;
  if (dateMs != null && revealMs != null && revealMs > dateMs) warning = 'La pubblicazione delle liste è fissata dopo l’inizio del GP.';
  else if (n > 1 && dateMs != null && revealMs != null && revealMs > dateMs - DAY_MS) {
    warning = 'Il regolamento chiede di pubblicare le liste aggiornate almeno 24 ore prima del GP.';
  }

  const save = async () => {
    const now = Date.now();
    // Untouched fields keep their stored value (the inputs only have minute precision).
    const nextDate = date === storedDate ? gp.date ?? null : dateMs != null ? toLocalInputValue(dateMs) : null;
    const nextReveal = reveal === storedReveal ? gp.revealAt ?? null : revealMs;
    if (!revealed && nextReveal != null && nextReveal <= now) {
      const ok = await confirmDialog({
        title: 'Pubblicare subito le liste?',
        message: 'L’orario di pubblicazione è già passato: salvando, le liste diventano subito visibili a tutti.',
        confirmLabel: 'Salva e pubblica',
      });
      if (!ok) return;
    } else if (revealed && (nextReveal == null || nextReveal > now)) {
      const ok = await confirmDialog({
        title: 'Nascondere di nuovo le liste?',
        message: 'Le liste sono già pubbliche: con il nuovo orario tornano nascoste fino alla pubblicazione.',
        confirmLabel: 'Salva comunque',
        danger: true,
      });
      if (!ok) return;
    }
    run(() => api.setGpSchedule(ctx.lid, n, { date: nextDate, revealAt: nextReveal }), { success: 'Programma del GP salvato.' });
  };

  const publishNow = async () => {
    const ok = await confirmDialog({
      title: `Pubblicare adesso le liste del GP ${n}?`,
      message: 'Le liste consegnate diventano visibili a tutti; da quel momento solo un organizzatore può ancora modificarle.',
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
      <div class="row">
        <${Button} variant="primary" icon="check" loading=${busy} disabled=${!dirty} onClick=${save}>Salva</${Button}>
        ${!revealed && html`<${Button} variant="secondary" icon="eye" disabled=${busy} onClick=${publishNow}>Pubblica le liste adesso</${Button}>`}
      </div>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- development: start the draft */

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
  const seasonKey = drivers.map((d) => `${d.pid}:${d.points}:${d.lastGpPosition}`).join(',');
  // Random (dice) parts must not change on every re-render: recompute only when the inputs change or on "Ritira".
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
  const problems = [];
  if (pids.length < 2) problems.push('Servono almeno due piloti.');
  if (draftable < pids.length) {
    problems.push(`Mazzi con una lista per questo GP: ${draftable} per ${plural(pids.length, 'pilota', 'piloti')}. Ne serve almeno uno a testa.`);
  }
  const tight = n > 1 && pids.length >= 2 && draftable === pids.length;
  const canStart = isCurrent && problems.length === 0 && order.length === pids.length;

  const toggle = (pid, on) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (on) next.delete(pid);
      else next.add(pid);
      return next;
    });

  const changeMethod = (value) => {
    if (value === 'manual' && !manual) setManual(preview.order);
    setMethod(value);
  };

  const driverOf = (pid) => drivers.find((d) => d.pid === pid) || null;
  const standingsReason = (pid) => {
    const d = driverOf(pid);
    const points = d ? d.points : 0;
    const last = d && d.lastGpPosition != null ? `${d.lastGpPosition}° nell’ultimo GP` : 'nessun piazzamento nell’ultimo GP';
    return `${plural(points, 'punto', 'punti')} · ${last}`;
  };

  const methodHelp = {
    dice: 'Ognuno tira un d20: chi fa di più sceglie per primo; chi fa pari ritira tra i pari.',
    standings:
      'Sceglie per primo chi ha meno punti nel campionato piloti; a pari punti chi si è piazzato peggio nell’ultimo GP (chi non c’era conta come peggiore); se resta la parità decidono i dadi.',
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
        ${!ctx.isRevealed(gp) && html`<p class="mb-0">Le liste dei mazzi vengono pubblicate subito.</p>`}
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
      ${!isCurrent && html`<${Alert} tone="info">Il draft si può avviare solo per il GP in corso (ora è il GP ${ctx.league.currentGp}).</${Alert}>`}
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
              <span class="pick-num" title=${`Pilota ${i + 1}`}>${i + 1}</span>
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
      ${noList.length > 0 &&
      html`<${Alert} tone="warn" title="Mazzi senza lista">
        <p>Senza una lista per il GP ${n} questi mazzi non si possono scegliere:</p>
        <div class="row">${noList.map((d) => html`<${DeckChip} key=${d.id} deckId=${d.id} />`)}</div>
      </${Alert}>`}
      ${problems.map((p) => html`<${Alert} key=${p} tone="danger">${p}</${Alert}>`)}
      ${tight &&
      html`<${Alert} tone="warn">Ci sono tanti mazzi quanti piloti: l’ultimo a scegliere potrebbe trovarsi solo il mazzo che ha pilotato nel GP precedente.</${Alert}>`}
      <div class="row">
        <${Button} variant="primary" icon="play" loading=${busy} disabled=${!canStart} onClick=${start}>
          ${restart ? 'Salva il nuovo ordine' : 'Avvia il draft'}
        </${Button}>
        ${restart && onDone && html`<${Button} variant="ghost" disabled=${busy} onClick=${onDone}>Annulla</${Button}>`}
      </div>
      ${!restart && !ctx.isRevealed(gp) && html`<p class="small muted mb-0">Avviando il draft le liste dei mazzi vengono pubblicate subito.</p>`}
    </div>
  </${Card}>`;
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
    const rounds = roundRobin(order.length).length;
    const ok = await confirmDialog({
      title: `Avviare la gara del GP ${n}?`,
      message: `Si creano gli accoppiamenti del girone all’italiana: ${plural(rounds, 'turno', 'turni')}${order.length % 2 ? ', a ogni turno un pilota riposa' : ''}. Dopo l’avvio i mazzi scelti non si possono più cambiare.`,
      confirmLabel: 'Avvia la gara',
    });
    if (ok) run(() => api.startRace(ctx.lid, n), { success: 'Si parte! Buona gara a tutti.' });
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
        html`<p class="small muted mb-0">Puoi scegliere al posto di ${ctx.nameOf(picker)} (per esempio se è un partecipante gestito) con «Scegli per ${ctx.nameOf(picker)}» sui mazzi qui sopra.</p>`}
        ${complete && html`<${Alert} tone="ok" title="Tutti hanno scelto">Avvia la gara quando siete pronti: gli accoppiamenti si creano in automatico.</${Alert}>`}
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

function TiebreakModal({ gp, edit, onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [order, setOrder] = useState(() => [...edit.order]);
  const [note, setNote] = useState(edit.note || '');
  const noteId = useFieldId('tiebreak-note');
  const save = () =>
    run(
      async () => {
        await api.setTiebreak(ctx.lid, gp.number, { pids: [...edit.pids].sort(), order, note: note.trim() });
        onClose();
      },
      { success: 'Ordine dello spareggio salvato.' }
    );
  return html`<${Modal}
    title="Spareggio: ordine d’arrivo"
    onClose=${onClose}
    footer=${html`<${Button} variant="ghost" onClick=${onClose}>Annulla</${Button}>
      <${Button} variant="primary" icon="check" loading=${busy} onClick=${save}>Salva l’ordine</${Button}>`}
  >
    <div class="stack">
      <p class="mb-0">Metti i piloti nell’ordine d’arrivo del game secco di spareggio, dal migliore al peggiore.</p>
      <ol class="stack-sm" style="margin:0;padding:0;list-style:none">
        ${order.map(
          (pid, i) => html`<li key=${pid} class="pick-slot">
            <span class="pick-num">${i + 1}</span>
            <span style="flex:1;min-width:0"><${PlayerChip} pid=${pid} /></span>
            <${MoveButtons} name=${ctx.nameOf(pid)} index=${i} count=${order.length} onMove=${(idx, delta) => setOrder((o) => moveItem(o, idx, delta))} />
          </li>`
        )}
      </ol>
      <${Field} label="Nota (facoltativa)" id=${noteId} hint="Per esempio: game secco giocato il 6 dicembre.">
        <input id=${noteId} class="input" maxlength="200" value=${note} onInput=${(e) => setNote(e.currentTarget.value)} />
      </${Field}>
    </div>
  </${Modal}>`;
}

function RaceAdminCard({ gp }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [editing, setEditing] = useState(null);
  const n = gp.number;
  const matches = ctx.matchesByGp[n] || [];
  const live = gpTable(ctx, gp, false);
  const official = gpTable(ctx, gp, true);
  const count = (status) => matches.filter((m) => m.status === status).length;
  const pending = count('pending');
  const reported = count('reported');
  const disputed = count('disputed');
  const confirmed = count('confirmed');
  const lastGp = n >= ctx.settings.gpCount;
  const after = lastGp ? 'si chiude la stagione con l’assegnazione dei titoli' : `si apre lo sviluppo verso il GP ${n + 1}`;
  const tiebreaks = gp.tiebreaks || [];

  const missing = [];
  if (pending) missing.push(`${pending} match da giocare`);
  if (reported) missing.push(`${plural(reported, 'risultato', 'risultati')} da confermare`);
  if (disputed) missing.push(plural(disputed, 'risultato contestato', 'risultati contestati'));
  if (live.pendingTiebreaks.length) missing.push(live.pendingTiebreaks.length === 1 ? 'uno spareggio' : `${live.pendingTiebreaks.length} spareggi`);
  const missingCount = pending + reported + disputed + live.pendingTiebreaks.length;

  const close = async (force) => {
    const unconfirmed = reported + disputed;
    const ok = await confirmDialog({
      title: force ? `Concludere comunque il GP ${n}?` : `Concludere il GP ${n}?`,
      message: force
        ? `${unconfirmed === 1 ? 'Un risultato non è confermato: vale quello segnato' : `${unconfirmed} risultati non sono confermati: valgono quelli segnati per ultimi`}. I punti vanno in classifica e ${after}.`
        : `I punti vanno nelle classifiche piloti e costruttori e ${after}.`,
      confirmLabel: force ? 'Concludi comunque' : 'Concludi il GP',
      danger: force,
    });
    if (!ok) return;
    run(() => (force ? api.completeGp(ctx.lid, n, { force: true }) : api.completeGp(ctx.lid, n)), {
      success: lastGp ? 'GP concluso: la stagione è finita!' : `GP ${n} concluso!`,
    });
  };

  const usedTiebreak = (t) => live.rows.some((r) => r.decidedBy === 'tiebreak' && (t.pids || t.order || []).includes(r.pid));

  return html`<${Card} title="Gara" icon="flag" tone="flat">
    <div class="stack">
      <div class="row">
        <${Badge} tone="ok">${plural(confirmed, 'confermato', 'confermati')}</${Badge}>
        ${reported > 0 && html`<${Badge} tone="warn">${reported} da confermare</${Badge}>`}
        ${disputed > 0 && html`<${Badge} tone="danger">${plural(disputed, 'contestato', 'contestati')}</${Badge}>`}
        ${pending > 0 && html`<${Badge}>${pending} da giocare</${Badge}>`}
      </div>
      <p class="small muted mb-0">Per inserire o correggere un risultato usa «Gestisci» sul match: il risultato dell’organizzatore vale come confermato.</p>
      ${live.pendingTiebreaks.map(
        (g) => html`<${Alert}
          key=${g.pids.join('|')}
          tone="warn"
          icon="swords"
          title=${`Spareggio per il ${ordinal(g.position)} posto`}
          actions=${html`<${Button} variant="primary" size="sm" icon="swords" onClick=${() => setEditing({ pids: g.pids, order: inPilotOrder(gp, g.pids), note: '' })}>
            Registra l’ordine
          </${Button}>`}
        >
          <p>${joinNames(inPilotOrder(gp, g.pids).map((pid) => ctx.nameOf(pid)))} giocano un game secco con gli stessi mazzi; poi registra qui l’ordine d’arrivo.</p>
        </${Alert}>`
      )}
      ${tiebreaks.length > 0 &&
      html`<div class="stack-sm">
        <div class="field-label">Spareggi registrati</div>
        ${tiebreaks.map((t) => {
          const pids = t.pids || t.order || [];
          return html`<div key=${pids.join('|')} class="row-between" style="padding:4px 0;border-bottom:1px solid var(--border)">
            <span class="small">
              ${(t.order || []).map((pid, i) => `${i + 1}. ${ctx.nameOf(pid)}`).join(' · ')}${t.note ? ` — ${t.note}` : ''}${usedTiebreak(t) ? '' : ' (non più necessario)'}
            </span>
            <${Button} size="sm" variant="ghost" icon="edit" onClick=${() => setEditing({ pids, order: t.order || pids, note: t.note || '' })}>Modifica</${Button}>
          </div>`;
        })}
      </div>`}
      ${official.final
        ? html`<${Alert}
            tone="ok"
            title="Tutto pronto per la bandiera a scacchi"
            actions=${html`<${Button} variant="primary" icon="flag" loading=${busy} onClick=${() => close(false)}>Concludi il GP</${Button}>`}
          >
            <p>Tutti i risultati sono confermati e la classifica è definitiva.</p>
          </${Alert}>`
        : html`<div class="stack-sm">
            <p class="small mb-0">
              <strong>Per concludere il GP ${missingCount === 1 ? 'manca' : 'mancano'}:</strong> ${missing.length ? joinNames(missing) : 'i risultati di tutti i match'}.
            </p>
            <div class="row">
              <${Button} variant="primary" icon="flag" disabled>Concludi il GP</${Button}>
              ${live.final && html`<${Button} variant="danger" icon="alert" loading=${busy} onClick=${() => close(true)}>Concludi comunque</${Button}>`}
            </div>
            ${live.final && html`<p class="tiny muted mb-0">«Concludi comunque» usa anche i risultati non confermati: valgono quelli segnati per ultimi.</p>`}
          </div>`}
    </div>
    ${editing && html`<${TiebreakModal} gp=${gp} edit=${editing} onClose=${() => setEditing(null)} />`}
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
  const candidates = [...pilots, ...ctx.participants.map((p) => p.id).filter((id) => !pilots.includes(id))].filter((id) => !penalized.has(id));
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
      message: `${name} prende 0 punti nel GP ${n}, sia nel campionato piloti sia in quello costruttori, e il GP non gli conta per vittorie e piazzamenti. Gli altri partecipanti mantengono i loro punti.`,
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
      message: `Il GP torna in gara e i suoi punti escono dalle classifiche finché non lo concludi di nuovo: così puoi correggere risultati e spareggi.${tail}`,
      confirmLabel: 'Riapri il GP',
      danger: true,
    });
    if (ok) run(() => api.reopenGp(ctx.lid, n), { success: `GP ${n} riaperto: correggi e poi concludilo di nuovo.` });
  };

  return html`<${Card} title="Correggere il GP" icon="undo" tone="flat">
    ${can
      ? html`<div class="row-between">
          <p class="small muted mb-0">Serve correggere un risultato o uno spareggio? Riapri il GP, correggi e concludilo di nuovo.</p>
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
