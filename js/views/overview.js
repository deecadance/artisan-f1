// League dashboard: what to do now, current GP, top of the standings, season timeline, participants.
import { html } from '../ui/preact.js';
import { Alert, Avatar, Badge, Button, Card, Countdown, Position, Stepper } from '../ui/components.js';
import { DeckChip, GpStatusBadge, PlayerChip } from '../ui/chips.js';
import { href, useLeague, useNow } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, joinNames } from '../ui/format.js';
import { currentPicker } from '../logic/draft.js';
import { listProgress } from '../ui/derive.js';

export const GP_STEPS = [
  { key: 'development', label: 'Sviluppo' },
  { key: 'draft', label: 'Draft' },
  { key: 'racing', label: 'Gara' },
  { key: 'completed', label: 'Punti' },
];

/** Phase steps of GP n: in GP 1 the first phase is the delivery of the decks («Consegna»), not «Sviluppo». */
export function gpSteps(n) {
  return Number(n) === 1 ? [{ key: 'development', label: 'Consegna' }, ...GP_STEPS.slice(1)] : GP_STEPS;
}

function opponentOf(match, pid) {
  return match.p1 === pid ? match.p2 : match.p1;
}

/* ---------------------------------------------------------------- next action */

/** Card for an organizer who does not play in this league (no participant of their own). */
function organizerAction(ctx) {
  const { league, currentGp: gp } = ctx;
  const manage = { label: 'Gestione', href: href('l', ctx.lid, 'gestione'), icon: 'sliders' };
  if (league.status === 'finished') {
    return {
      tone: 'ok',
      icon: 'trophy',
      title: 'Stagione conclusa',
      text: 'Tutti i Gran Premi sono stati disputati. Ecco i campioni!',
      action: { label: 'Classifiche finali', href: href('l', ctx.lid, 'classifiche'), icon: 'trophy' },
      secondary: manage,
    };
  }
  const isManaged = (pid) => !!ctx.participantsById[pid]?.managed;
  let status = 'Draft, gare e risultati si gestiscono dalla pagina di ogni GP; iscrizioni e partecipanti da Gestione.';
  if (gp) {
    const n = gp.number;
    if (gp.status === 'development') {
      if (ctx.isRevealed(gp)) {
        status = `Le liste del GP ${n} sono pubbliche: quando siete pronti, avvia il draft dalla pagina del GP.`;
      } else if (gp.revealAt) {
        status = `Le liste del GP ${n} si pubblicano ${formatDateTime(gp.revealAt)}; poi avvii il draft dalla pagina del GP.`;
      } else {
        status = `La pubblicazione delle liste del GP ${n} è ancora da fissare: la imposti dalla pagina del GP, da cui poi avvii il draft.`;
      }
    } else if (gp.status === 'draft') {
      const picker = currentPicker(gp);
      if (!picker) {
        status = `Tutti hanno scelto il mazzo: avvia la gara del GP ${n} dalla pagina del GP.`;
      } else {
        status = `Draft del GP ${n} in corso: tocca a ${ctx.nameOf(picker)}.`;
        if (isManaged(picker)) status += ' È un partecipante gestito: scegli tu al suo posto.';
      }
    } else if (gp.status === 'racing') {
      const matches = ctx.matchesByGp[n] || [];
      const done = matches.filter((m) => m.status === 'confirmed').length;
      status = `Gara del GP ${n} in corso: ${done} di ${matches.length} match confermati.`;
      if ((gp.pilots || []).some(isManaged)) status += ' I risultati dei partecipanti gestiti li inserisci tu con «Gestisci».';
    }
  }
  return {
    tone: 'info',
    icon: 'crown',
    title: 'Organizzi questo campionato senza giocare',
    text: `${status} Se vuoi giocare anche tu, apri il link d’invito che trovi in Gestione.`,
    action: gp ? { label: `Apri il GP ${gp.number}`, href: href('l', ctx.lid, 'gp', gp.number), icon: 'flag' } : manage,
    secondary: gp ? manage : null,
  };
}

function nextAction(ctx, now) {
  const { league, currentGp: gp, me } = ctx;
  if (!ctx.uid) {
    return {
      tone: 'info',
      icon: 'eye',
      title: 'Stai guardando come ospite',
      text: 'Accedi per consegnare i mazzi, partecipare al draft e segnare i risultati.',
      action: { label: 'Accedi', href: href('accedi', { next: location.hash }), icon: 'login' },
    };
  }
  if (!me && ctx.isAdmin) return organizerAction(ctx);
  if (!me) {
    return {
      tone: 'info',
      icon: 'info',
      title: 'Non partecipi a questo campionato',
      text: 'Per iscriverti serve il link d’invito: chiedilo all’organizzatore.',
    };
  }
  if (league.status === 'finished') {
    return {
      tone: 'ok',
      icon: 'trophy',
      title: 'Stagione conclusa',
      text: 'Tutti i Gran Premi sono stati disputati. Ecco i campioni!',
      action: { label: 'Classifiche finali', href: href('l', ctx.lid, 'classifiche'), icon: 'trophy' },
    };
  }
  if (!gp) return null;
  const gpLink = href('l', ctx.lid, 'gp', gp.number);
  const decksLink = href('l', ctx.lid, 'mazzi');
  const revealed = ctx.isRevealed(gp);

  if (gp.status === 'development') {
    if (revealed) {
      return {
        tone: 'info',
        icon: 'eye',
        title: `Liste del GP ${gp.number} pubblicate`,
        text: 'Studia i mazzi in gara: il draft comincia quando l’organizzatore lo avvia.',
        action: { label: 'Guarda i mazzi', href: decksLink, icon: 'cards' },
      };
    }
    const deadline = gp.revealAt ? html`Le liste si pubblicano <strong>${formatDateTime(gp.revealAt)}</strong> (<${Countdown} to=${gp.revealAt} />).` : 'La data di pubblicazione delle liste è ancora da fissare.';
    if (me.isConstructor && me.joinedGp <= gp.number) {
      const mine = ctx.myDecks;
      const needed = ctx.settings.decksPerConstructor;
      if (gp.number === 1) {
        const ready = mine.filter((d) => d.submissions && d.submissions['1']).length;
        if (ready < needed) {
          return {
            tone: 'warn',
            icon: 'cards',
            title: `Consegna i tuoi mazzi: ${ready} di ${needed}`,
            text: html`Nome e lista esportata da Endstep o Moxfield (il link Moxfield è facoltativo e diventa visibile insieme alla lista). ${deadline}`,
            action: { label: 'Consegna i mazzi', href: decksLink, icon: 'upload' },
          };
        }
        return {
          tone: 'ok',
          icon: 'check-circle',
          title: 'Mazzi consegnati',
          text: html`Puoi ancora modificarli fino alla pubblicazione. ${deadline}`,
          action: { label: 'I miei mazzi', href: decksLink, icon: 'cards' },
        };
      }
      return {
        tone: 'info',
        icon: 'edit',
        title: `Sviluppo verso il GP ${gp.number}`,
        text: html`Puoi cambiare fino a ${ctx.settings.maxChanges} carte per mazzo (i cambi non usati si perdono). ${deadline}`,
        action: { label: 'Sviluppa i mazzi', href: decksLink, icon: 'edit' },
      };
    }
    return {
      tone: 'info',
      icon: 'hourglass',
      title: `In attesa del GP ${gp.number}`,
      text: deadline,
    };
  }

  if (gp.status === 'draft') {
    const picker = currentPicker(gp);
    const myPick = (gp.picks || []).find((p) => p.pid === me.id);
    if (picker === me.id) {
      return {
        tone: 'accent',
        icon: 'dice',
        title: 'Tocca a te scegliere il mazzo!',
        text: 'Scegli il mazzo che piloterai in questo Gran Premio.',
        action: { label: 'Vai al draft', href: gpLink, icon: 'play' },
      };
    }
    if (myPick) {
      return {
        tone: 'ok',
        icon: 'check-circle',
        title: 'Hai scelto il tuo mazzo',
        text: html`Piloterai <${DeckChip} deckId=${myPick.deckId} />. Attendi che scelgano gli altri.`,
        action: { label: 'Segui il draft', href: gpLink, icon: 'eye' },
      };
    }
    const myIndex = (gp.draftOrder || []).indexOf(me.id);
    return {
      tone: 'info',
      icon: 'dice',
      title: `Draft del GP ${gp.number} in corso`,
      text: picker
        ? html`Sta scegliendo <strong>${ctx.nameOf(picker)}</strong>.${myIndex >= 0 ? ` Tu scegli per ${myIndex + 1}°.` : ''}`
        : 'Il draft è completo: la gara sta per cominciare.',
      action: { label: 'Segui il draft', href: gpLink, icon: 'eye' },
    };
  }

  if (gp.status === 'racing') {
    const mine = (ctx.matchesByGp[gp.number] || []).filter((m) => m.p1 === me.id || m.p2 === me.id);
    if (!mine.length) {
      return { tone: 'info', icon: 'flag', title: `GP ${gp.number}: gara in corso`, text: 'Segui i risultati in diretta.', action: { label: 'Apri la gara', href: gpLink, icon: 'flag' } };
    }
    const toConfirm = mine.find((m) => m.status === 'reported' && !(m.reports && m.reports[me.id]));
    if (toConfirm) {
      return {
        tone: 'accent',
        icon: 'check',
        title: `Conferma il risultato contro ${ctx.nameOf(opponentOf(toConfirm, me.id))}`,
        text: 'Il tuo avversario ha segnato il risultato: controllalo e confermalo.',
        action: { label: 'Conferma', href: gpLink, icon: 'check' },
      };
    }
    const disputed = mine.find((m) => m.status === 'disputed');
    if (disputed) {
      return {
        tone: 'warn',
        icon: 'alert',
        title: `Risultato contestato con ${ctx.nameOf(opponentOf(disputed, me.id))}`,
        text: 'I due risultati segnati non coincidono: correggete il vostro o chiedete all’organizzatore.',
        action: { label: 'Apri il match', href: gpLink, icon: 'flag' },
      };
    }
    const next = mine.find((m) => m.status === 'pending');
    if (next) {
      return {
        tone: 'accent',
        icon: 'swords',
        title: `Prossimo match: turno ${next.round} contro ${ctx.nameOf(opponentOf(next, me.id))}`,
        text: 'Al meglio di tre game, senza limite di tempo. Segna il risultato appena finite.',
        action: { label: 'Segna il risultato', href: gpLink, icon: 'flag' },
      };
    }
    return {
      tone: 'ok',
      icon: 'check-circle',
      title: 'Hai giocato tutti i tuoi match',
      text: 'Attendi gli ultimi risultati e la chiusura del GP.',
      action: { label: 'Classifica del GP', href: gpLink, icon: 'flag' },
    };
  }
  return null;
}

function NextActionCard() {
  const ctx = useLeague();
  const now = useNow(30000);
  const a = nextAction(ctx, now);
  if (!a) return null;
  const tone = a.tone === 'accent' ? 'info' : a.tone;
  const button = (b, variant) => b && html`<${Button} variant=${variant} icon=${b.icon} href=${b.href}>${b.label}</${Button}>`;
  return html`<div class=${a.tone === 'accent' ? 'card card-highlight' : ''}>
    <${Alert}
      tone=${tone}
      icon=${a.icon}
      title=${a.title}
      actions=${(a.action || a.secondary) && [button(a.action, 'primary'), button(a.secondary, 'secondary')]}
    >
      <p>${a.text}</p>
    </${Alert}>
  </div>`;
}

/* ---------------------------------------------------------------- current GP */

function CurrentGpCard() {
  const ctx = useLeague();
  const gp = ctx.currentGp;
  if (!gp || ctx.league.status === 'finished') return null;
  const matches = ctx.matchesByGp[gp.number] || [];
  const done = matches.filter((m) => m.status === 'confirmed').length;
  let progress = null;
  if (gp.status === 'development') {
    // Same counts as the Mazzi page and the GP page (listProgress).
    const lists = listProgress(ctx, gp.number);
    progress = lists.first
      ? `Liste consegnate: ${lists.done} di ${lists.expected}`
      : `Mazzi aggiornati per questo GP: ${lists.done} di ${lists.expected}`;
  } else if (gp.status === 'draft') progress = `Scelte fatte: ${(gp.picks || []).length} di ${(gp.draftOrder || []).length}`;
  else if (gp.status === 'racing') progress = `Match confermati: ${done} di ${matches.length}`;

  return html`<${Card}
    title=${`Gran Premio ${gp.number}`}
    icon="flag"
    actions=${html`<${GpStatusBadge} status=${gp.status} number=${gp.number} />`}
    footer=${html`<${Button} variant="primary" icon="chevron-right" href=${href('l', ctx.lid, 'gp', gp.number)}>Apri il GP</${Button}>`}
  >
    <div class="stack">
      <${Stepper} steps=${gpSteps(gp.number)} current=${gp.status} completed=${gp.status === 'completed'} />
      <div class="stack-sm small">
        <div class="row"><${Icon} name="calendar" size=${16} /><span>Data del GP: <strong>${gp.date ? formatDateTime(new Date(gp.date).getTime()) : 'da fissare'}</strong></span></div>
        <div class="row">
          <${Icon} name=${ctx.isRevealed(gp) ? 'eye' : 'eye-off'} size=${16} />
          <span>
            Pubblicazione liste: <strong>${gp.revealAt ? formatDateTime(gp.revealAt) : 'da fissare'}</strong>
            ${gp.revealAt && !ctx.isRevealed(gp) && html` · <${Countdown} to=${gp.revealAt} />`}
            ${ctx.isRevealed(gp) && html` · <${Badge} tone="ok">pubblicate</${Badge}>`}
          </span>
        </div>
        ${progress && html`<div class="row"><${Icon} name="gauge" size=${16} /><span>${progress}</span></div>`}
      </div>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- standings preview */

function MiniTable({ rows, empty }) {
  if (!rows.length) return html`<p class="muted small">${empty}</p>`;
  return html`<table class="table table-compact">
    <tbody>
      ${rows.map(
        (r) => html`<tr key=${r.pid} class=${r.isMe ? 'is-me' : ''}>
          <td style="width:44px"><${Position} n=${r.position} tied=${r.tied} /></td>
          <td><${PlayerChip} pid=${r.pid} /></td>
          <td class="num"><span class="points">${r.points}</span></td>
        </tr>`
      )}
    </tbody>
  </table>`;
}

function StandingsPreview() {
  const ctx = useLeague();
  const s = ctx.season;
  const started = s && s.completedGps.length > 0;
  const top = (list) => (list || []).slice(0, 5).map((r) => ({ ...r, isMe: r.pid === ctx.myPid }));
  return html`<${Card}
    title="Classifiche"
    icon="trophy"
    footer=${html`<${Button} variant="secondary" icon="chevron-right" href=${href('l', ctx.lid, 'classifiche')}>Classifiche complete</${Button}>`}
  >
    ${!started && html`<p class="small muted">Le classifiche si muovono alla conclusione del primo Gran Premio.</p>`}
    <div class="grid-2">
      <div>
        <h3 class="small muted" style="text-transform:uppercase;letter-spacing:.06em">Piloti</h3>
        <${MiniTable} rows=${top(s?.drivers)} empty="Nessun pilota." />
      </div>
      <div>
        <h3 class="small muted" style="text-transform:uppercase;letter-spacing:.06em">Costruttori</h3>
        <${MiniTable} rows=${top(s?.constructors)} empty="Nessun costruttore." />
      </div>
    </div>
  </${Card}>`;
}

/** Champions of a finished season (drivers + constructors). Renders nothing before the end. */
export function ChampionsBanner() {
  const ctx = useLeague();
  const champs = ctx.season?.champions;
  if (!champs || ctx.league.status !== 'finished') return null;
  const names = (pids) => joinNames((pids || []).map((p) => ctx.nameOf(p))) || '—';
  return html`<div class="grid-2">
    <div class="trophy-banner">
      <${Icon} name="trophy" />
      <div><div class="trophy-title">Campione piloti</div><div class="trophy-name">${names(champs.drivers)}</div></div>
    </div>
    <div class="trophy-banner">
      <${Icon} name="crown" />
      <div><div class="trophy-title">Campione costruttori</div><div class="trophy-name">${names(champs.constructors)}</div></div>
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- timeline + participants */

function SeasonTimeline() {
  const ctx = useLeague();
  const count = ctx.settings.gpCount;
  const items = Array.from({ length: count }, (_, i) => i + 1);
  return html`<${Card} title="La stagione" icon="calendar">
    <div class="timeline">
      ${items.map((n) => {
        const gp = ctx.gpByNumber[n];
        const winner = gp?.final?.rows?.find((r) => r.position === 1);
        const isCurrent = n === ctx.league.currentGp && ctx.league.status !== 'finished';
        const body = html`<span class="timeline-gp">GP ${n}</span>
          ${gp ? html`<${GpStatusBadge} status=${gp.status} number=${n} />` : html`<span class="badge badge-outline">Da disputare</span>`}
          ${winner && html`<span class="small">🏁 <strong>${ctx.nameOf(winner.pid)}</strong></span>`}
          ${winner && html`<span class="tiny muted">con ${ctx.deckName(winner.deckId)}</span>`}
          ${gp && !winner && gp.date && html`<span class="tiny muted">${formatDateTime(new Date(gp.date).getTime())}</span>`}`;
        return gp
          ? html`<a key=${n} class=${`timeline-item${isCurrent ? ' current' : ''}`} href=${href('l', ctx.lid, 'gp', n)}>${body}</a>`
          : html`<div key=${n} class="timeline-item">${body}</div>`;
      })}
    </div>
  </${Card}>`;
}

function ParticipantsCard() {
  const ctx = useLeague();
  const list = ctx.participants;
  return html`<${Card} title=${`Partecipanti (${list.length})`} icon="users">
    ${!list.length && html`<p class="muted">Ancora nessun iscritto: l’organizzatore trova il link d’invito in Gestione.</p>`}
    <div class="stack-sm">
      ${list.map((p) => {
        const decks = ctx.decksByOwner[p.id] || [];
        const admin = p.uid && (ctx.league.adminUids || []).includes(p.uid);
        return html`<div key=${p.id} class="row-between" style=${`padding:6px 0;border-bottom:1px solid var(--border);opacity:${p.active === false ? 0.55 : 1}`}>
          <div class="row" style="min-width:0">
            <${Avatar} name=${p.displayName} color=${ctx.colorById[p.id]} size=${30} />
            <div style="min-width:0">
              <div class="row">
                <strong>${p.displayName}</strong>
                ${p.id === ctx.myPid && html`<span class="chip-me">tu</span>`}
                ${admin && html`<${Icon} name="crown" size=${14} title="Organizzatore" />`}
                ${p.managed && html`<${Badge} tone="outline" title="Gestito dall’organizzatore">gestito</${Badge}>`}
                ${p.active === false && html`<${Badge} tone="danger">ritirato</${Badge}>`}
              </div>
              <div class="small muted">
                ${p.isConstructor ? 'Pilota e costruttore' : 'Solo pilota'}${p.joinedGp > 1 ? ` · dal GP ${p.joinedGp}` : ''}
              </div>
            </div>
          </div>
          <div class="row" style="justify-content:flex-end">
            ${decks.map((d) => html`<${DeckChip} key=${d.id} deckId=${d.id} showOwner=${false} />`)}
            ${p.isConstructor && !decks.length && html`<span class="small muted">nessun mazzo</span>`}
          </div>
        </div>`;
      })}
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- view */

export function OverviewView() {
  const ctx = useLeague();
  return html`<div class="stack">
    <${ChampionsBanner} />
    <${NextActionCard} />
    ${ctx.seasonError && html`<${Alert} tone="danger" title="Errore nel calcolo delle classifiche">${String(ctx.seasonError.message || ctx.seasonError)}</${Alert}>`}
    <div class="grid-2">
      <${CurrentGpCard} />
      <${StandingsPreview} />
    </div>
    <${SeasonTimeline} />
    <${ParticipantsCard} />
  </div>`;
}
