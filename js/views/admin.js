// Organizer tools: invite link, registrations, participants (incl. managed ones and co-organizers),
// Grand Prix shortcuts, settings and the danger zone. GP-specific controls (draft, rounds, absences) live on the GP
// page.
import { html, useState } from '../ui/preact.js';
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  CopyField,
  ErrorBox,
  Field,
  Loading,
  Modal,
  Segmented,
  confirmDialog,
  promptDialog,
  toast,
  useFieldId,
} from '../ui/components.js';
import { GpStatusBadge } from '../ui/chips.js';
import { href, navigate, useAction, useAsync, useLeague, useStore } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { MATCH_RESULTS, formatDateTime, joinNames, matchPointsText } from '../ui/format.js';
import { normalizeMatchPoints } from '../logic/settings.js';

function inviteUrl(lid, code) {
  return `${location.origin}${location.pathname}#/l/${encodeURIComponent(lid)}/entra/${encodeURIComponent(code)}`;
}

/**
 * Why settings, roles and new constructors are locked, or null: 'started' once the season has started (GP 1 lists
 * public, or later).
 */
function seasonLock(ctx) {
  const gp1 = ctx.gpByNumber[1];
  const before = ctx.league.currentGp === 1 && gp1 && gp1.status === 'development' && !ctx.isRevealed(gp1);
  return before ? null : 'started';
}

const LOCK_TEXT = {
  started: 'Le regole non si possono più cambiare: la stagione è iniziata (liste del GP 1 pubblicate).',
};

/* ---------------------------------------------------------------- invite */

function InviteCard() {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const { value: code, error, loading, reload } = useAsync(() => api.getInviteCode(ctx.lid), [ctx.lid]);
  const open = ctx.league.registrationOpen;
  const finished = ctx.league.status === 'finished';
  // Nobody can join a finished season, whatever the registrations flag says.
  const accepting = open && !finished;

  const regenerate = async () => {
    const ok = await confirmDialog({
      title: 'Nuovo link d’invito?',
      message: 'Il link attuale smetterà di funzionare. Chi è già iscritto non perde nulla.',
      confirmLabel: 'Genera nuovo link',
    });
    if (ok) run(async () => {
      await api.regenerateInviteCode(ctx.lid);
      reload();
    }, { success: 'Nuovo link pronto.' });
  };

  let note = 'Chi entra dopo la pubblicazione delle liste del GP 1 partecipa come solo pilota e corre dal primo draft dopo l’iscrizione.';
  if (finished) note = 'La stagione è conclusa: chi apre il link può guardare classifiche e risultati, ma non iscriversi.';

  return html`<${Card}
    title="Invita i partecipanti"
    icon="link"
    tone="accent"
    actions=${html`<${Badge} tone=${accepting ? 'ok' : 'warn'} icon=${accepting ? 'unlock' : 'lock'}>
      ${accepting ? 'Iscrizioni aperte' : 'Iscrizioni chiuse'}
    </${Badge}>`}
  >
    <div class="stack">
      <p class="muted mb-0">
        Manda questo link agli altri giocatori (WhatsApp, Telegram, email): dopo l’accesso scelgono se partecipare come pilota e
        costruttore o come solo pilota.
      </p>
      ${loading && html`<${Loading} label="Caricamento del link…" />`}
      ${error && html`<${ErrorBox} error=${error} retry=${reload} />`}
      ${code && html`<${CopyField} value=${inviteUrl(ctx.lid, code)} label="Link d’invito" />`}
      <div class="row">
        ${!finished &&
        html`<${Button}
          variant=${open ? 'secondary' : 'primary'}
          icon=${open ? 'lock' : 'unlock'}
          loading=${busy}
          onClick=${() =>
            run(() => api.updateLeague(ctx.lid, { registrationOpen: !open }), {
              success: open ? 'Iscrizioni chiuse.' : 'Iscrizioni riaperte.',
            })}
        >
          ${open ? 'Chiudi le iscrizioni' : 'Riapri le iscrizioni'}
        </${Button}>`}
        <${Button} variant="ghost" icon="refresh" disabled=${busy || !code} onClick=${regenerate}>Genera un nuovo link</${Button}>
      </div>
      <p class="small muted mb-0">${note}</p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- participants */

// A managed participant races from the current GP (the API's default first GP).
function AddManagedModal({ onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const canConstruct = !seasonLock(ctx);
  const [name, setName] = useState('');
  // As in the invite form, no role is preselected.
  const [role, setRole] = useState(null);
  const nameId = useFieldId('managed-name');
  const roleHint = canConstruct ? null : 'Le liste del GP 1 sono pubbliche: si può aggiungere solo come «Solo pilota».';

  const submit = (e) => {
    e?.preventDefault();
    const n = name.trim();
    if (n.length < 2) {
      toast('Scrivi un nome di almeno 2 caratteri.', { tone: 'warn' });
      return;
    }
    if (canConstruct && role == null) {
      toast('Scegli il ruolo: «Pilota e costruttore» oppure «Solo pilota».', { tone: 'warn' });
      return;
    }
    run(async () => {
      await api.addManagedParticipant(ctx.lid, { displayName: n, isConstructor: canConstruct && role === 'both' });
      onClose();
    }, { success: `Ora ${n} fa parte del campionato.` });
  };

  return html`<${Modal}
    title="Aggiungi un partecipante gestito"
    onClose=${onClose}
    footer=${html`<${Button} variant="ghost" onClick=${onClose}>Annulla</${Button}>
      <${Button} variant="primary" icon="user-plus" loading=${busy} onClick=${submit}>Aggiungi</${Button}>`}
  >
    <form class="stack" onSubmit=${submit}>
      <p class="muted mb-0">Per chi non vuole un account: tu consegni i suoi mazzi e segni i suoi risultati.</p>
      <${Field} label="Nome" id=${nameId}>
        <input id=${nameId} class="input" maxlength="40" value=${name} autofocus onInput=${(e) => setName(e.currentTarget.value)} />
      </${Field}>
      <${Field} label="Ruolo" hint=${roleHint}>
        <${Segmented}
          label="Ruolo"
          value=${canConstruct ? role : 'pilot'}
          onChange=${(v) => canConstruct && setRole(v)}
          options=${canConstruct
            ? [
                { value: 'both', label: 'Pilota e costruttore' },
                { value: 'pilot', label: 'Solo pilota' },
              ]
            : [{ value: 'pilot', label: 'Solo pilota' }]}
        />
      </${Field}>
      <p class="small muted mb-0">Gioca senza account: nel draft scegli tu il mazzo al suo posto e inserisci tu i suoi risultati.</p>
    </form>
  </${Modal}>`;
}

function ParticipantRow({ p }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const isAdmin = !!p.uid && (ctx.league.adminUids || []).includes(p.uid);
  const isOwner = p.uid && p.uid === ctx.league.ownerUid;
  const decks = ctx.decksByOwner[p.id] || [];
  const lock = seasonLock(ctx);

  const rename = async () => {
    const name = await promptDialog({
      title: `Rinomina ${p.displayName}`,
      label: 'Nome nel campionato',
      initial: p.displayName,
      confirmLabel: 'Salva',
      validate: (v) => (v.trim().length < 2 ? 'Almeno 2 caratteri.' : null),
    });
    if (name && name.trim() !== p.displayName) run(() => api.updateParticipant(ctx.lid, p.id, { displayName: name.trim() }), { success: 'Nome aggiornato.' });
  };

  // A pilot-only participant's decks are withdrawn (they would otherwise enter the draft and score constructor
  // points); they come back into play if the participant becomes a constructor again.
  const toggleRole = async () => {
    const toConstructor = !p.isConstructor;
    const affected = decks.filter((d) => (toConstructor ? d.active === false : d.active !== false));
    const one = affected.length === 1;
    const names = joinNames(affected.map((d) => `«${d.name || 'Mazzo senza nome'}»`));
    let message;
    if (toConstructor) {
      message = 'Potrà consegnare i suoi mazzi e correre anche per il titolo costruttori.';
      if (one) message += ` Il suo mazzo ${names} torna in gara.`;
      else if (affected.length) message += ` I suoi mazzi ${names} tornano in gara.`;
    } else {
      // After the GP 1 reveal the change cannot be undone (a pilot cannot become a constructor any more).
      const final = lock === 'started';
      message = 'Parteciperà solo al campionato piloti.';
      if (one) {
        message += ` Il mazzo che ha già creato, ${names}, viene ritirato: non entrerà nel draft.${final ? '' : ' Se torna costruttore, rientra in gara.'}`;
      } else if (affected.length) {
        message += ` I mazzi che ha già creato, ${names}, vengono ritirati: non entreranno nel draft.${final ? '' : ' Se torna costruttore, rientrano in gara.'}`;
      }
      if (final) message += ' Le liste del GP 1 sono già pubbliche: non potrà più tornare costruttore.';
    }
    const ok = await confirmDialog({
      title: toConstructor ? `${p.displayName} diventa costruttore?` : `${p.displayName} diventa solo pilota?`,
      message,
      confirmLabel: 'Conferma',
    });
    if (!ok) return;
    let success = 'Ruolo aggiornato.';
    if (affected.length) {
      if (toConstructor) success = one ? 'Ruolo aggiornato e mazzo di nuovo in gara.' : 'Ruolo aggiornato e mazzi di nuovo in gara.';
      else success = one ? 'Ruolo aggiornato e mazzo ritirato.' : 'Ruolo aggiornato e mazzi ritirati.';
    }
    run(async () => {
      await api.updateParticipant(ctx.lid, p.id, { isConstructor: toConstructor });
      for (const d of affected) await api.setDeckActive(ctx.lid, d.id, toConstructor);
    }, { success });
  };

  const toggleActive = async () => {
    const deactivate = p.active !== false;
    let message;
    if (deactivate) {
      if (p.isConstructor) {
        // Withdrawing changes only `active`: the role and the decks stay (unlike the switch to pilot-only).
        const roleButton = lock === 'started' ? 'Rendi solo pilota' : 'Cambia ruolo';
        const ownDecks = decks.filter((d) => d.active !== false);
        // The role button is icon-only (two arrows): its name is only a tooltip, so the dialog describes it.
        const how = `con il pulsante con le due frecce nella sua riga («${roleButton}»)`;
        message = ownDecks.length
          ? `Non entra più nel draft dei prossimi GP, ma resta costruttore: compare nella classifica costruttori e i suoi mazzi restano nel draft (le loro liste può consegnarle solo un organizzatore). Se non costruirà, cambia invece il suo ruolo in solo pilota ${how}: i suoi mazzi escono di gara.`
          : `Non entra più nel draft dei prossimi GP, ma resta costruttore e compare nella classifica costruttori. Se non costruirà, cambia invece il suo ruolo in solo pilota ${how}.`;
      } else {
        message = 'Non entra più nel draft dei prossimi GP.';
      }
      message += ' I punti già fatti restano in classifica; in una gara già partita usa «Segna assente» nella pagina del GP.';
    } else {
      message = 'Torna a partecipare: entra nel draft dei prossimi GP.';
    }
    const ok = await confirmDialog({
      title: deactivate ? `Ritirare ${p.displayName}?` : `Riattivare ${p.displayName}?`,
      message,
      confirmLabel: deactivate ? 'Ritira' : 'Riattiva',
      danger: deactivate,
    });
    if (ok) run(() => api.updateParticipant(ctx.lid, p.id, { active: !deactivate }), { success: deactivate ? 'Partecipante ritirato.' : 'Partecipante riattivato.' });
  };

  const toggleAdmin = async () => {
    const current = ctx.league.adminUids || [];
    const next = isAdmin ? current.filter((u) => u !== p.uid) : [...current, p.uid];
    const ok = await confirmDialog({
      title: isAdmin ? `Togliere ${p.displayName} dagli organizzatori?` : `Rendere ${p.displayName} organizzatore?`,
      message: isAdmin
        ? 'Non potrà più gestire draft, gare e risultati.'
        : 'Potrà gestire draft, gare, risultati e partecipanti. Resterà comunque un giocatore come gli altri.',
      confirmLabel: 'Conferma',
    });
    if (ok) run(() => api.updateLeague(ctx.lid, { adminUids: next }), { success: 'Organizzatori aggiornati.' });
  };

  // Once the GP 1 lists are public a constructor can still become pilot-only, not the reverse.
  const canToggleRole = !lock || (lock === 'started' && p.isConstructor);
  let roleTitle = 'Cambia ruolo';
  if (lock && !p.isConstructor) roleTitle = 'Dopo la pubblicazione delle liste del GP 1 un pilota non può più diventare costruttore';
  else if (lock) roleTitle = 'Rendi solo pilota';

  // The organizer delivers the decks of managed constructors; for a constructor with their own account who still
  // misses some decks they can create them (late decks, REGOLAMENTO «Mazzi consegnati in ritardo»).
  const missingDecks =
    !p.managed &&
    p.isConstructor &&
    p.id !== ctx.myPid &&
    p.active !== false &&
    ctx.league.status === 'active' &&
    decks.filter((d) => d.active !== false).length < ctx.settings.decksPerConstructor;
  const decksVerb = p.managed && p.isConstructor ? 'Gestisci' : missingDecks ? 'Crea' : null;

  return html`<tr style=${p.active === false ? 'opacity:.6' : ''}>
    <td>
      <div class="row" style="flex-wrap:nowrap">
        <${Avatar} name=${p.displayName} color=${ctx.colorById[p.id]} size=${28} />
        <div style="min-width:0">
          <div class="row">
            <strong>${p.displayName}</strong>
            ${p.id === ctx.myPid && html`<span class="chip-me">tu</span>`}
            ${isOwner ? html`<${Badge} tone="info" icon="crown">creatore</${Badge}>` : isAdmin && html`<${Badge} tone="info" icon="crown">organizzatore</${Badge}>`}
          </div>
          <div class="tiny muted">${p.managed ? 'Gestito dall’organizzatore' : 'Account proprio'}${p.joinedGp > 1 ? ` · dal GP ${p.joinedGp}` : ''}</div>
        </div>
      </div>
    </td>
    <td>${p.isConstructor ? 'Pilota e costruttore' : 'Solo pilota'}</td>
    <td>${p.active === false ? html`<${Badge} tone="danger">ritirato</${Badge}>` : html`<${Badge} tone="ok">attivo</${Badge}>`}</td>
    <td class="small">${p.isConstructor ? (decks.length ? decks.map((d) => d.name).join(', ') : html`<span class="muted">nessun mazzo</span>`) : '—'}</td>
    <td>
      <div class="row" style="justify-content:flex-end;flex-wrap:nowrap">
        <${Button} size="sm" variant="ghost" icon="edit" title="Rinomina" aria-label=${`Rinomina ${p.displayName}`} disabled=${busy} onClick=${rename} />
        <${Button}
          size="sm"
          variant="ghost"
          icon="swap"
          title=${roleTitle}
          aria-label=${`Cambia ruolo di ${p.displayName}`}
          disabled=${busy || !canToggleRole}
          onClick=${toggleRole}
        />
        ${decksVerb &&
        html`<${Button}
          size="sm"
          variant="ghost"
          icon="cards"
          title=${`${decksVerb} i suoi mazzi`}
          aria-label=${`${decksVerb} i mazzi di ${p.displayName}`}
          href=${href('l', ctx.lid, 'mazzi', { owner: p.id })}
        />`}
        ${ctx.isOwner &&
        p.uid &&
        !isOwner &&
        html`<${Button} size="sm" variant="ghost" icon="crown" title=${isAdmin ? 'Togli organizzatore' : 'Rendi organizzatore'} aria-label="Organizzatore" disabled=${busy} onClick=${toggleAdmin} />`}
        <${Button}
          size="sm"
          variant="ghost"
          icon=${p.active === false ? 'refresh' : 'x'}
          title=${p.active === false ? 'Riattiva' : 'Ritira'}
          aria-label=${p.active === false ? `Riattiva ${p.displayName}` : `Ritira ${p.displayName}`}
          disabled=${busy}
          onClick=${toggleActive}
        />
      </div>
    </td>
  </tr>`;
}

function ParticipantsAdminCard() {
  const ctx = useLeague();
  const [adding, setAdding] = useState(false);
  return html`<${Card}
    title=${`Partecipanti (${ctx.participants.length})`}
    icon="users"
    actions=${html`<${Button} size="sm" icon="user-plus" onClick=${() => setAdding(true)}>Aggiungi gestito</${Button}>`}
  >
    <div class="stack-sm">
      ${ctx.participants.length === 0
        ? html`<p class="muted">Ancora nessun iscritto. Manda il link d’invito!</p>`
        : html`<div class="table-wrap">
            <table class="table">
              <thead>
                <tr><th>Partecipante</th><th>Ruolo</th><th>Stato</th><th>Mazzi</th><th class="right">Azioni</th></tr>
              </thead>
              <tbody>${ctx.participants.map((p) => html`<${ParticipantRow} key=${p.id} p=${p} />`)}</tbody>
            </table>
          </div>`}
    </div>
    ${adding && html`<${AddManagedModal} onClose=${() => setAdding(false)} />`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- GP shortcuts */

function GpAdminCard() {
  const ctx = useLeague();
  const numbers = Array.from({ length: ctx.settings.gpCount }, (_, i) => i + 1);
  return html`<${Card} title="Gran Premi" icon="flag">
    <div class="stack">
      <p class="small muted mb-0">Draft, turni, risultati, assenze e penalità si gestiscono dalla pagina di ogni GP.</p>
      <div class="table-wrap">
        <table class="table table-compact">
          <thead><tr><th>GP</th><th>Stato</th><th>Data</th><th>Pubblicazione liste</th><th></th></tr></thead>
          <tbody>
            ${numbers.map((n) => {
              const gp = ctx.gpByNumber[n];
              return html`<tr key=${n}>
                <td class="strong">GP ${n}</td>
                <td>${gp ? html`<${GpStatusBadge} status=${gp.status} number=${n} />` : html`<span class="muted small">non ancora aperto</span>`}</td>
                <td class="small">${gp?.date ? formatDateTime(new Date(gp.date).getTime()) : '—'}</td>
                <td class="small">${gp?.revealAt ? formatDateTime(gp.revealAt) : '—'}</td>
                <td class="right">${gp && html`<${Button} size="sm" icon="chevron-right" href=${href('l', ctx.lid, 'gp', n)}>Gestisci</${Button}>`}</td>
              </tr>`;
            })}
          </tbody>
        </table>
      </div>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- settings */

function NumberInput({ label, value, onChange, min, max, disabled }) {
  const id = useFieldId('setting');
  return html`<${Field} label=${label} id=${id}>
    <input id=${id} class="input" type="number" inputmode="numeric" min=${min} max=${max} value=${value} disabled=${disabled} onInput=${(e) => onChange(e.currentTarget.value)} />
  </${Field}>`;
}

/** Labels of the four match points inputs, in the order of settings.matchPoints. */
const MATCH_POINT_LABELS = ['Vittoria 2-0', 'Vittoria 2-1', 'Sconfitta 1-2', 'Sconfitta 0-2'];

/**
 * The four match points typed in a form, or null when they are not 4 integers from 0 to 1000, from the highest to
 * the lowest (the rule of normalizeMatchPoints).
 * @param {Array<string|number>} values
 * @returns {number[] | null}
 */
export function parseMatchPoints(values) {
  const numbers = values.map((v) => (String(v).trim() === '' ? NaN : Number(v)));
  if (numbers.some((v) => !Number.isInteger(v))) return null;
  const normalized = normalizeMatchPoints(numbers);
  return normalized.every((v, i) => v === numbers[i]) ? numbers : null;
}

/** «Punti per match» inputs (2-0, 2-1, 1-2, 0-2). */
export function MatchPointsFields({ values, onChange, disabled, error }) {
  return html`<div class="stack-sm">
    <div class="field-label">Punti per match</div>
    <div class="grid-4">
      ${MATCH_RESULTS.map(
        (result, i) => html`<${NumberInput}
          key=${result}
          label=${MATCH_POINT_LABELS[i]}
          value=${values[i]}
          min="0"
          max="1000"
          disabled=${disabled}
          onChange=${(v) => onChange(values.map((x, j) => (j === i ? v : x)))}
        />`
      )}
    </div>
    ${error
      ? html`<div class="field-error">${error}</div>`
      : html`<div class="field-hint">Ogni match dà punti a entrambi i piloti, dal più alto (vittoria 2-0) al più basso (sconfitta 0-2). Le sconfitte a tavolino valgono 0-2.</div>`}
  </div>`;
}

const MATCH_POINTS_ERROR = 'Servono 4 numeri interi da 0 a 1000, dal più alto al più basso (es. 3, 2, 1, 0).';

function SettingsCard() {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const s = ctx.settings;
  const lock = seasonLock(ctx);
  const locked = !!lock;
  const [name, setName] = useState(ctx.league.name);
  const [form, setForm] = useState({
    gpCount: s.gpCount,
    roundsPerGp: s.roundsPerGp,
    decksPerConstructor: s.decksPerConstructor,
    minMain: s.minMain,
    maxSide: s.maxSide,
    maxCopies: s.maxCopies,
    maxChanges: s.maxChanges,
    matchPoints: [...(s.matchPoints || [3, 2, 1, 0])].map(String),
  });
  const [pointsError, setPointsError] = useState(null);
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));
  const nameId = useFieldId('league-name');

  const saveName = () => {
    const n = name.trim();
    if (n.length < 3) {
      toast('Il nome deve avere almeno 3 caratteri.', { tone: 'warn' });
      return;
    }
    run(() => api.updateLeague(ctx.lid, { name: n }), { success: 'Nome aggiornato.' });
  };

  const saveSettings = () => {
    const matchPoints = parseMatchPoints(form.matchPoints);
    setPointsError(matchPoints ? null : MATCH_POINTS_ERROR);
    if (!matchPoints) {
      toast(`Punti per match: ${MATCH_POINTS_ERROR.charAt(0).toLowerCase()}${MATCH_POINTS_ERROR.slice(1)}`, { tone: 'warn' });
      return;
    }
    const settings = {
      gpCount: Number(form.gpCount),
      roundsPerGp: Number(form.roundsPerGp),
      decksPerConstructor: Number(form.decksPerConstructor),
      minMain: Number(form.minMain),
      maxSide: Number(form.maxSide),
      maxCopies: Number(form.maxCopies),
      maxChanges: Number(form.maxChanges),
      sets: [...(s.sets || [])],
      matchPoints,
    };
    run(() => api.updateLeague(ctx.lid, { settings }), { success: 'Impostazioni salvate.' });
  };

  return html`<${Card} title="Impostazioni" icon="sliders">
    <div class="stack">
      <div class="row" style="align-items:flex-end">
        <${Field} label="Nome del campionato" id=${nameId} class="span-2">
          <input id=${nameId} class="input" maxlength="60" value=${name} onInput=${(e) => setName(e.currentTarget.value)} />
        </${Field}>
        <${Button} icon="check" loading=${busy} disabled=${name.trim() === ctx.league.name} onClick=${saveName}>Salva nome</${Button}>
      </div>
      ${locked && html`<${Alert} tone="info" icon="lock">${LOCK_TEXT[lock]}</${Alert}>`}
      <div class="grid-3">
        <${NumberInput} label="Gran Premi" value=${form.gpCount} min="1" max="12" disabled=${locked} onChange=${set('gpCount')} />
        <${NumberInput} label="Turni per GP (svizzera)" value=${form.roundsPerGp} min="1" max="10" disabled=${locked} onChange=${set('roundsPerGp')} />
        <${NumberInput} label="Mazzi per costruttore" value=${form.decksPerConstructor} min="1" max="4" disabled=${locked} onChange=${set('decksPerConstructor')} />
        <${NumberInput} label="Cambi per mazzo tra GP" value=${form.maxChanges} min="0" max="30" disabled=${locked} onChange=${set('maxChanges')} />
        <${NumberInput} label="Main deck minimo" value=${form.minMain} min="20" max="100" disabled=${locked} onChange=${set('minMain')} />
        <${NumberInput} label="Sideboard massima" value=${form.maxSide} min="0" max="30" disabled=${locked} onChange=${set('maxSide')} />
        <${NumberInput} label="Copie massime per carta" value=${form.maxCopies} min="1" max="20" disabled=${locked} onChange=${set('maxCopies')} />
      </div>
      <${MatchPointsFields} values=${form.matchPoints} onChange=${set('matchPoints')} disabled=${locked} error=${pointsError} />
      <div class="row-between">
        <span class="small muted">
          Set: ${(s.sets || []).map((x) => x.toUpperCase()).join(', ')} (comuni e non comuni)${locked ? ` · punti per match ${matchPointsText(s.matchPoints)}` : ''}
        </span>
        ${!locked && html`<${Button} variant="primary" icon="check" loading=${busy} onClick=${saveSettings}>Salva impostazioni</${Button}>`}
      </div>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- danger zone */

function DangerZone() {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  if (!ctx.isOwner) return null;
  const remove = async () => {
    const typed = await promptDialog({
      title: 'Eliminare il campionato?',
      message: `Verranno cancellati per sempre partecipanti, mazzi, liste, draft e risultati. Per confermare scrivi il nome del campionato: «${ctx.league.name}».`,
      label: 'Nome del campionato',
      confirmLabel: 'Elimina per sempre',
      validate: (v) => (v.trim() !== ctx.league.name ? 'Il nome non corrisponde.' : null),
    });
    if (!typed) return;
    run(async () => {
      await api.deleteLeague(ctx.lid);
      navigate('#/');
    }, { success: 'Campionato eliminato.' });
  };
  return html`<${Card} title="Zona pericolosa" icon="alert">
    <div class="row-between">
      <p class="muted mb-0">Eliminare il campionato non si può annullare.</p>
      <${Button} variant="danger" icon="trash" loading=${busy} onClick=${remove}>Elimina campionato</${Button}>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- view */

export function AdminView() {
  const ctx = useLeague();
  return html`<div class="stack">
    ${ctx.league.status === 'finished' &&
    html`<${Alert} tone="ok" title="Stagione conclusa">I titoli sono stati assegnati. Puoi ancora correggere risultati, assenze e penalità dalle pagine dei GP (riaprendo l’ultimo).</${Alert}>`}
    <${InviteCard} />
    <${ParticipantsAdminCard} />
    <${GpAdminCard} />
    <${SettingsCard} />
    <${DangerZone} />
  </div>`;
}
