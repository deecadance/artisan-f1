// Organizer tools: invite link, registrations, participants (incl. managed ones and co-organizers),
// Grand Prix shortcuts, settings and the danger zone. GP-specific controls live on the GP page.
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
import { formatDateTime, joinNames } from '../ui/format.js';

function inviteUrl(lid, code) {
  return `${location.origin}${location.pathname}#/l/${encodeURIComponent(lid)}/entra/${encodeURIComponent(code)}`;
}

/** Settings can change only before the season really starts (GP 1 still in development, nothing revealed). */
function settingsLocked(ctx) {
  const gp1 = ctx.gpByNumber[1];
  return !(ctx.league.currentGp === 1 && gp1 && gp1.status === 'development' && !ctx.isRevealed(gp1));
}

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
      <p class="small muted mb-0">
        ${finished
          ? 'La stagione è conclusa: chi apre il link può guardare classifiche e risultati, ma non iscriversi.'
          : 'Chi entra dopo la pubblicazione delle liste del GP 1 partecipa come solo pilota: parte da zero punti e sceglie per primo.'}
      </p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- participants */

function AddManagedModal({ onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const gp = ctx.currentGp;
  const defaultGp = gp && gp.status === 'development' ? ctx.league.currentGp : Math.min(ctx.league.currentGp + 1, ctx.settings.gpCount);
  const canConstruct = !settingsLocked(ctx);
  const [name, setName] = useState('');
  const [role, setRole] = useState(canConstruct ? 'both' : 'pilot');
  const [joinedGp, setJoinedGp] = useState(defaultGp);
  const nameId = useFieldId('managed-name');
  const gpId = useFieldId('managed-gp');

  const submit = (e) => {
    e?.preventDefault();
    const n = name.trim();
    if (n.length < 2) {
      toast('Scrivi un nome di almeno 2 caratteri.', { tone: 'warn' });
      return;
    }
    run(async () => {
      await api.addManagedParticipant(ctx.lid, { displayName: n, isConstructor: role === 'both', joinedGp: Number(joinedGp) });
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
      <p class="muted mb-0">
        Per chi non vuole un account: tu consegni i suoi mazzi, scegli per lui nel draft e segni i suoi risultati.
      </p>
      <${Field} label="Nome" id=${nameId}>
        <input id=${nameId} class="input" maxlength="40" value=${name} autofocus onInput=${(e) => setName(e.currentTarget.value)} />
      </${Field}>
      <${Field} label="Ruolo" hint=${canConstruct ? null : 'La stagione è iniziata: si può aggiungere solo come «Solo pilota».'}>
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
      <${Field} label="Gioca dal GP" id=${gpId}>
        <input id=${gpId} class="input" type="number" min="1" max=${ctx.settings.gpCount} value=${joinedGp} onInput=${(e) => setJoinedGp(e.currentTarget.value)} />
      </${Field}>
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
  const roleLocked = settingsLocked(ctx);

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

  // A pilot-only participant's decks are withdrawn (they could otherwise be drafted and score constructor points);
  // they come back into play if the participant becomes a constructor again.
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
      message = 'Parteciperà solo al campionato piloti.';
      if (one) {
        message += ` Il mazzo che ha già creato, ${names}, viene ritirato: non si potrà scegliere nel draft. Se torna costruttore, rientra in gara.`;
      } else if (affected.length) {
        message += ` I mazzi che ha già creato, ${names}, vengono ritirati: non si potranno scegliere nel draft. Se torna costruttore, rientrano in gara.`;
      }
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
    const ok = await confirmDialog({
      title: deactivate ? `Ritirare ${p.displayName}?` : `Riattivare ${p.displayName}?`,
      message: deactivate
        ? 'Non entrerà più nei prossimi draft. I punti già fatti restano in classifica.'
        : 'Tornerà a partecipare dai prossimi draft.',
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
          title=${roleLocked ? 'Il ruolo si può cambiare solo prima della pubblicazione delle liste del GP 1' : 'Cambia ruolo'}
          aria-label=${`Cambia ruolo di ${p.displayName}`}
          disabled=${busy || roleLocked}
          onClick=${toggleRole}
        />
        ${p.managed &&
        p.isConstructor &&
        html`<${Button} size="sm" variant="ghost" icon="cards" title="Gestisci i suoi mazzi" aria-label=${`Mazzi di ${p.displayName}`} href=${href('l', ctx.lid, 'mazzi', { owner: p.id })} />`}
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
    ${adding && html`<${AddManagedModal} onClose=${() => setAdding(false)} />`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- GP shortcuts */

function GpAdminCard() {
  const ctx = useLeague();
  const numbers = Array.from({ length: ctx.settings.gpCount }, (_, i) => i + 1);
  return html`<${Card} title="Gran Premi" icon="flag">
    <p class="small muted">Draft, gara, risultati, spareggi e penalità si gestiscono dalla pagina di ogni GP.</p>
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
  </${Card}>`;
}

/* ---------------------------------------------------------------- settings */

function NumberInput({ label, value, onChange, min, max, disabled }) {
  const id = useFieldId('setting');
  return html`<${Field} label=${label} id=${id}>
    <input id=${id} class="input" type="number" min=${min} max=${max} value=${value} disabled=${disabled} onInput=${(e) => onChange(e.currentTarget.value)} />
  </${Field}>`;
}

function SettingsCard() {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const s = ctx.settings;
  const locked = settingsLocked(ctx);
  const [name, setName] = useState(ctx.league.name);
  const [form, setForm] = useState({
    gpCount: s.gpCount,
    decksPerConstructor: s.decksPerConstructor,
    minMain: s.minMain,
    maxSide: s.maxSide,
    maxCopies: s.maxCopies,
    maxChanges: s.maxChanges,
    points4: (s.pointsByPilots?.['4'] || []).join(', '),
    points5: (s.pointsByPilots?.['5'] || []).join(', '),
  });
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));
  const nameId = useFieldId('league-name');
  const p4Id = useFieldId('p4');
  const p5Id = useFieldId('p5');

  const parse = (text, n) => {
    const v = String(text).split(/[\s,;-]+/).filter(Boolean).map(Number);
    return v.length === n && v.every((x) => Number.isInteger(x) && x >= 0) ? v : null;
  };

  const saveName = () => {
    const n = name.trim();
    if (n.length < 3) {
      toast('Il nome deve avere almeno 3 caratteri.', { tone: 'warn' });
      return;
    }
    run(() => api.updateLeague(ctx.lid, { name: n }), { success: 'Nome aggiornato.' });
  };

  const saveSettings = () => {
    const p4 = parse(form.points4, 4);
    const p5 = parse(form.points5, 5);
    if (!p4 || !p5) {
      toast('Punti: servono 4 e 5 numeri interi (es. 10, 6, 3, 1).', { tone: 'warn' });
      return;
    }
    const settings = {
      ...s,
      gpCount: Number(form.gpCount),
      decksPerConstructor: Number(form.decksPerConstructor),
      minMain: Number(form.minMain),
      maxSide: Number(form.maxSide),
      maxCopies: Number(form.maxCopies),
      maxChanges: Number(form.maxChanges),
      pointsByPilots: { ...(s.pointsByPilots || {}), 3: p4.slice(0, 3), 4: p4, 5: p5 },
    };
    settings.pointsByPilots = Object.fromEntries(Object.entries(settings.pointsByPilots).map(([k, v]) => [String(k), v]));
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
      ${locked &&
      html`<${Alert} tone="info">Le regole non si possono più cambiare: la stagione è iniziata (liste del GP 1 pubblicate).</${Alert}>`}
      <div class="grid-3">
        <${NumberInput} label="Gran Premi" value=${form.gpCount} min="1" max="12" disabled=${locked} onChange=${set('gpCount')} />
        <${NumberInput} label="Mazzi per costruttore" value=${form.decksPerConstructor} min="1" max="4" disabled=${locked} onChange=${set('decksPerConstructor')} />
        <${NumberInput} label="Cambi per mazzo tra GP" value=${form.maxChanges} min="0" max="30" disabled=${locked} onChange=${set('maxChanges')} />
        <${NumberInput} label="Main deck minimo" value=${form.minMain} min="20" max="100" disabled=${locked} onChange=${set('minMain')} />
        <${NumberInput} label="Sideboard massima" value=${form.maxSide} min="0" max="30" disabled=${locked} onChange=${set('maxSide')} />
        <${NumberInput} label="Copie massime per carta" value=${form.maxCopies} min="1" max="20" disabled=${locked} onChange=${set('maxCopies')} />
      </div>
      <div class="grid-2">
        <${Field} label="Punti con 4 piloti" id=${p4Id}>
          <input id=${p4Id} class="input" value=${form.points4} disabled=${locked} onInput=${(e) => set('points4')(e.currentTarget.value)} />
        </${Field}>
        <${Field} label="Punti con 5 piloti" id=${p5Id}>
          <input id=${p5Id} class="input" value=${form.points5} disabled=${locked} onInput=${(e) => set('points5')(e.currentTarget.value)} />
        </${Field}>
      </div>
      <div class="row-between">
        <span class="small muted">Set: ${(s.sets || []).map((x) => x.toUpperCase()).join(', ')} (comuni e non comuni)</span>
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
    html`<${Alert} tone="ok" title="Stagione conclusa">I titoli sono stati assegnati. Puoi ancora correggere risultati e penalità dalle pagine dei GP (riaprendo l’ultimo).</${Alert}>`}
    <${InviteCard} />
    <${ParticipantsAdminCard} />
    <${GpAdminCard} />
    <${SettingsCard} />
    <${DangerZone} />
  </div>`;
}
