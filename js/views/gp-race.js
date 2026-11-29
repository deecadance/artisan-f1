// Race and results of a GP: the pilots with their decks, the rounds with result reporting (each player
// reports from the phone, the opponent confirms, organizers can set or clear any result), the live GP table
// with the rulebook tiebreakers and, once the GP is completed, the frozen final results.
import { html, useState } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Modal, Position, confirmDialog } from '../ui/components.js';
import { DeckChip, MatchStatusBadge, PlayerChip } from '../ui/chips.js';
import { useAction, useLeague, useStore } from '../ui/hooks.js';
import { CopyListButton } from '../ui/decklist-view.js';
import { Icon } from '../ui/icons.js';
import { joinNames, ordinal, scoreText } from '../ui/format.js';
import { computeGpStandings } from '../logic/gpStandings.js';
import { SCORE_OPTIONS, hasResult, isValidScore, matchWinner } from '../logic/results.js';
import { byesByRound } from '../logic/schedule.js';
import { pointsTableFor } from '../logic/settings.js';
import { scrollToId, useGpLists } from './gp-draft.js';

/* ---------------------------------------------------------------- helpers */

/**
 * GP table with the rulebook tiebreakers, from the matches of the GP.
 * @param {object} ctx league ctx
 * @param {object} gp
 * @param {boolean} onlyConfirmed true → only confirmed results count
 */
export function gpTable(ctx, gp, onlyConfirmed = false) {
  const pilots = gp.pilots || [];
  return computeGpStandings({
    pilots,
    matches: ctx.matchesByGp[gp.number] || [],
    tiebreaks: gp.tiebreaks || [],
    pointsTable: pointsTableFor(pilots.length, ctx.settings),
    onlyConfirmed,
  });
}

/** Decks raced in the GP (frozen pilot → deck map, plus the final rows). */
function raceDecks(ctx, gp) {
  const ids = new Set(Object.values(gp.deckByPilot || {}));
  for (const r of (gp.final && gp.final.rows) || []) if (r.deckId) ids.add(r.deckId);
  return ctx.decks.filter((d) => ids.has(d.id));
}

const opponentOf = (match, pid) => (match.p1 === pid ? match.p2 : match.p1);

/** `pids` in the GP's pilot (draft) order, as the tables list them. */
export function inPilotOrder(gp, pids) {
  const order = gp.pilots || gp.draftOrder || [];
  const rank = (pid) => (order.includes(pid) ? order.indexOf(pid) : order.length);
  return [...pids].sort((a, b) => rank(a) - rank(b));
}

/** A player's own report when it holds a valid score, else null. */
function reportOf(match, pid) {
  const r = match.reports ? match.reports[pid] : null;
  return r && isValidScore(r.g1, r.g2) ? r : null;
}

/** Games won by `pid` and by the opponent in a { g1, g2 } score (g1 = games of match.p1). */
function gamesOf(match, pid, score) {
  return pid === match.p1 ? { mine: score.g1, theirs: score.g2 } : { mine: score.g2, theirs: score.g1 };
}

/** { g1, g2 } from the games won by `pid` and by the opponent. */
function scoreOf(match, pid, mine, theirs) {
  return pid === match.p1 ? { g1: mine, g2: theirs } : { g1: theirs, g2: mine };
}

/** "hai vinto 2–1" / "hai perso 0–2" from the point of view of `pid`. */
function youText(match, pid, score) {
  const { mine, theirs } = gamesOf(match, pid, score);
  return `${mine > theirs ? 'hai vinto' : 'hai perso'} ${mine}–${theirs}`;
}

/** "Ho vinto 2–1" in the words of `pid`. */
function ownWords(match, pid, score) {
  const { mine, theirs } = gamesOf(match, pid, score);
  return `${mine > theirs ? 'Ho vinto' : 'Ho perso'} ${mine}–${theirs}`;
}

const sameScore = (a, b) => !!a && !!b && a.g1 === b.g1 && a.g2 === b.g2;

const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');

function PenaltyMark() {
  return html`<span title="Penalità di fair play: 0 punti in questo GP" style="color:var(--danger)"><${Icon} name="shield" size=${14} /></span>`;
}

/** The four results a player can report, from their own point of view. */
const REPORT_OPTIONS = [
  { label: 'Ho vinto', mine: 2, theirs: 0 },
  { label: 'Ho vinto', mine: 2, theirs: 1 },
  { label: 'Ho perso', mine: 1, theirs: 2 },
  { label: 'Ho perso', mine: 0, theirs: 2 },
];

/* ---------------------------------------------------------------- reporting (players) */

function PlayerReport({ match }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const [editing, setEditing] = useState(false);
  const me = ctx.myPid;
  const opp = opponentOf(match, me);
  const oppName = ctx.nameOf(opp);
  const mine = reportOf(match, me);
  const theirs = reportOf(match, opp);
  // A managed opponent has no account: an organizer confirms in their place («Gestisci» on the match).
  let whoConfirms = null;
  if (ctx.participantsById[opp]?.managed) {
    whoConfirms = ctx.isAdmin ? `confermalo tu con «Gestisci» al posto di ${oppName}` : `lo conferma un organizzatore al posto di ${oppName}`;
  }

  const submit = (score) => {
    const success = sameScore(score, theirs)
      ? 'Risultato confermato!'
      : theirs
        ? `Risultato segnato, ma non coincide con quello di ${oppName}: verificate insieme.`
        : whoConfirms
          ? `Risultato segnato: ${whoConfirms}.`
          : `Risultato segnato: ora ${oppName} deve confermarlo.`;
    return run(
      async () => {
        await api.reportResult(ctx.lid, match.id, score, { asPid: me });
        setEditing(false);
      },
      { success }
    );
  };

  const fixConfirmed = async () => {
    const ok = await confirmDialog({
      title: 'Correggere un risultato confermato?',
      message: `Se segni un risultato diverso, il match torna «contestato» finché ${oppName} non conferma quello nuovo.`,
      confirmLabel: 'Correggi',
    });
    if (ok) setEditing(true);
  };

  if (match.adminResult) {
    return html`<p class="small muted mb-0">Il risultato l’ha fissato un organizzatore: se non torna, parlane con lui.</p>`;
  }

  const picker = html`<div class="score-picker" role="group" aria-label="Il tuo risultato">
    ${REPORT_OPTIONS.map((o) => {
      const score = scoreOf(match, me, o.mine, o.theirs);
      const active = sameScore(score, mine);
      return html`<button
        key=${`${o.mine}-${o.theirs}`}
        type="button"
        class=${active ? 'active' : ''}
        aria-pressed=${active ? 'true' : 'false'}
        disabled=${busy}
        onClick=${() => submit(score)}
      >
        <span class="tiny" style="display:block;margin-bottom:3px">${o.label}</span> ${o.mine}–${o.theirs}
      </button>`;
    })}
  </div>`;

  if (editing || (!mine && !theirs)) {
    return html`<div class="stack-sm">
      <p class="small strong mb-0">${editing ? 'Correggi il tuo risultato:' : 'Com’è finita? Segna il risultato dal tuo punto di vista:'}</p>
      ${picker}
      ${editing && html`<div><${Button} size="sm" variant="ghost" onClick=${() => setEditing(false)}>Annulla</${Button}></div>`}
    </div>`;
  }

  if (mine && !theirs) {
    return html`<div class="row-between">
      <span class="small">Hai segnato che <strong>${youText(match, me, mine)}</strong>: ${whoConfirms || `aspetta la conferma di ${oppName}`}.</span>
      <${Button} size="sm" variant="ghost" icon="edit" disabled=${busy} onClick=${() => setEditing(true)}>Modifica</${Button}>
    </div>`;
  }

  if (!mine && theirs) {
    return html`<div class="stack-sm">
      <p class="small mb-0"><strong>${oppName}</strong> ha segnato che <strong>${youText(match, me, theirs)}</strong>. È giusto?</p>
      <div class="row">
        <${Button} variant="ok" icon="check" loading=${busy} onClick=${() => submit({ g1: theirs.g1, g2: theirs.g2 })}>Conferma</${Button}>
        <${Button} variant="secondary" icon="edit" disabled=${busy} onClick=${() => setEditing(true)}>Correggi</${Button}>
      </div>
    </div>`;
  }

  if (!sameScore(mine, theirs)) {
    return html`<div class="stack-sm">
      <${Alert} tone="warn" title="I due risultati non coincidono">
        <p>Secondo te <strong>${youText(match, me, mine)}</strong>, secondo ${oppName} <strong>${youText(match, me, theirs)}</strong>. Correggete il vostro risultato o chiedete a un organizzatore di sistemarlo.</p>
      </${Alert}>
      <div class="row">
        <${Button} variant="secondary" icon="check" loading=${busy} onClick=${() => submit({ g1: theirs.g1, g2: theirs.g2 })}>Accetta quello di ${oppName}</${Button}>
        <${Button} variant="ghost" icon="edit" disabled=${busy} onClick=${() => setEditing(true)}>Correggi il mio</${Button}>
      </div>
    </div>`;
  }

  return html`<div class="row-between">
    <span class="small muted">Risultato confermato da entrambi.</span>
    <${Button} size="sm" variant="ghost" icon="edit" disabled=${busy} onClick=${fixConfirmed}>Correggi</${Button}>
  </div>`;
}

/* ---------------------------------------------------------------- organizer result */

function AdminResultModal({ match, onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n1 = ctx.nameOf(match.p1);
  const n2 = ctx.nameOf(match.p2);
  const touched = match.status !== 'pending' || !!match.adminResult || Object.keys(match.reports || {}).length > 0;

  const setResult = (g1, g2) =>
    run(
      async () => {
        await api.adminSetResult(ctx.lid, match.id, { g1, g2 });
        onClose();
      },
      { success: `Risultato salvato: ${n1} ${g1}–${g2} ${n2}.` }
    );

  const clear = async () => {
    const ok = await confirmDialog({
      title: 'Cancellare il risultato?',
      message: `${n1} – ${n2} torna da giocare: si cancellano anche i risultati segnati dai giocatori.`,
      confirmLabel: 'Cancella risultato',
      danger: true,
    });
    if (!ok) return;
    run(
      async () => {
        await api.clearResult(ctx.lid, match.id);
        onClose();
      },
      { success: 'Risultato cancellato.' }
    );
  };

  const reportLine = (pid) => {
    const r = reportOf(match, pid);
    return html`<li key=${pid}>
      <strong>${ctx.nameOf(pid)}</strong>: ${r ? `«${ownWords(match, pid, r)}»` : html`<span class="muted">non ha ancora segnato</span>`}
    </li>`;
  };

  return html`<${Modal}
    title=${`Turno ${match.round} · tavolo ${match.table}`}
    onClose=${onClose}
    footer=${html`${touched &&
      html`<${Button} variant="danger" icon="trash" disabled=${busy} onClick=${clear}>Cancella risultato</${Button}>`}
      <${Button} variant="ghost" onClick=${onClose}>Chiudi</${Button}>`}
  >
    <div class="stack">
      <div class="row-between">
        <span class="row"><${PlayerChip} pid=${match.p1} /><span class="muted">vs</span><${PlayerChip} pid=${match.p2} /></span>
        <${MatchStatusBadge} status=${match.status} />
      </div>
      <ul class="small" style="margin:0;padding-left:20px">
        ${reportLine(match.p1)}
        ${reportLine(match.p2)}
        ${match.adminResult &&
        html`<li><strong>Organizzatore</strong>: ${scoreText(match.adminResult.g1, match.adminResult.g2)} (vale come confermato)</li>`}
      </ul>
      <div class="stack-sm">
        <p class="small strong mb-0">Imposta il risultato (game di ${n1} – game di ${n2})</p>
        <div class="score-picker" role="group" aria-label="Risultato del match">
          ${SCORE_OPTIONS.map(([g1, g2]) => {
            const active = match.status === 'confirmed' && match.g1 === g1 && match.g2 === g2;
            return html`<button
              key=${`${g1}-${g2}`}
              type="button"
              class=${active ? 'active' : ''}
              aria-pressed=${active ? 'true' : 'false'}
              disabled=${busy}
              onClick=${() => setResult(g1, g2)}
            >
              <span class="tiny" style="display:block;margin-bottom:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">vince ${g1 > g2 ? n1 : n2}</span> ${g1}–${g2}
            </button>`;
          })}
        </div>
        <p class="tiny muted mb-0">Il risultato dell’organizzatore vale come confermato e prevale su quelli segnati dai giocatori.</p>
      </div>
    </div>
  </${Modal}>`;
}

/* ---------------------------------------------------------------- matches and rounds */

function MatchCard({ match, gp, colorsOf }) {
  const ctx = useLeague();
  const [managing, setManaging] = useState(false);
  const me = ctx.myPid;
  const mine = !!me && (match.p1 === me || match.p2 === me);
  const racing = gp.status === 'racing';
  const disputed = match.status === 'disputed';
  const winner = disputed ? null : matchWinner(match);
  const showScore = hasResult(match) && !disputed;

  const side = (pid, right) => {
    const deckId = gp.deckByPilot ? gp.deckByPilot[pid] : null;
    const cls = ['match-side', right && 'right', winner === pid && 'winner'].filter(Boolean).join(' ');
    return html`<div class=${cls}>
      <${PlayerChip} pid=${pid} />
      ${deckId && html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} showOwner=${false} />`}
    </div>`;
  };

  return html`<div id=${`match-${match.id}`} class=${`match${mine ? ' is-mine' : ''}`}>
    ${side(match.p1, false)}
    <div class="match-score">
      ${showScore ? scoreText(match.g1, match.g2) : html`<span class="vs">${disputed ? '?' : 'vs'}</span>`}
    </div>
    ${side(match.p2, true)}
    <div class="span-2 stack-sm">
      <div class="row-between">
        <span class="tiny muted">Tavolo ${match.table}${match.adminResult ? ' · risultato dell’organizzatore' : ''}</span>
        <div class="row">
          <${MatchStatusBadge} status=${match.status} />
          ${racing &&
          ctx.isAdmin &&
          html`<${Button} size="sm" variant="ghost" icon="crown" title="Imposta o cancella il risultato" onClick=${() => setManaging(true)}>Gestisci</${Button}>`}
        </div>
      </div>
      ${racing && mine && html`<${PlayerReport} match=${match} />`}
    </div>
    ${managing && html`<${AdminResultModal} match=${match} onClose=${() => setManaging(false)} />`}
  </div>`;
}

function RoundsCard({ gp, colorsOf }) {
  const ctx = useLeague();
  const matches = ctx.matchesByGp[gp.number] || [];
  const byes = byesByRound(gp.pilots || []);
  const rounds = [...new Set(matches.map((m) => m.round))].sort((a, b) => a - b);
  const racing = gp.status === 'racing';
  const current = racing ? rounds.find((r) => matches.some((m) => m.round === r && m.status !== 'confirmed')) : undefined;
  const confirmed = matches.filter((m) => m.status === 'confirmed').length;
  return html`<${Card} title="Turni" icon="swords" actions=${html`<${Badge} tone="outline">${confirmed} di ${matches.length} confermati</${Badge}>`}>
    ${matches.length === 0
      ? html`<p class="muted mb-0">Nessun match in calendario.</p>`
      : html`<div class="stack">
          ${rounds.map(
            (r) => html`<section key=${r} class="stack-sm">
              <div class="row-between">
                <h3 class="mb-0">Turno ${r}</h3>
                ${r === current && html`<${Badge} tone="accent">in corso</${Badge}>`}
              </div>
              ${matches.filter((m) => m.round === r).map((m) => html`<${MatchCard} key=${m.id} match=${m} gp=${gp} colorsOf=${colorsOf} />`)}
              ${byes[r] && html`<div class="row small muted"><${Icon} name="clock" size=${14} /><span>Riposa:</span><${PlayerChip} pid=${byes[r]} /></div>`}
            </section>`
          )}
        </div>`}
    ${racing &&
    html`<p class="tiny muted" style="margin:12px 0 0">
      Match al meglio di tre game, senza limite di tempo; tra un game e l’altro si può usare la sideboard. Ognuno segna il risultato dal telefono e l’avversario lo conferma.
    </p>`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- live table */

const DECIDED = {
  h2h: { mark: 'a', text: 'scontro diretto' },
  gameDiff: { mark: 'b', text: 'differenza game' },
  tiebreak: { mark: 'c', text: 'game secco di spareggio' },
};

function LiveTable({ gp, colorsOf }) {
  const ctx = useLeague();
  const table = gpTable(ctx, gp, false);
  const matches = ctx.matchesByGp[gp.number] || [];
  const anyResult = matches.some(hasResult);
  const allConfirmed = matches.length > 0 && matches.every((m) => m.status === 'confirmed');
  let status = { tone: 'ok', label: 'definitiva' };
  if (!table.complete || !allConfirmed) status = { tone: 'warn', label: 'provvisoria' };
  else if (table.pendingTiebreaks.length) status = { tone: 'warn', label: 'spareggio da giocare' };
  const marks = Object.keys(DECIDED).filter((k) => table.rows.some((r) => r.decidedBy === k));
  const points = pointsTableFor((gp.pilots || []).length, ctx.settings);
  const penalized = new Set((gp.penalties || []).map((p) => p.pid));

  return html`<${Card} title="Classifica del GP" icon="trophy" actions=${html`<${Badge} tone=${status.tone}>${status.label}</${Badge}>`}>
    <div class="stack">
      ${table.pendingTiebreaks.map(
        (g) => html`<${Alert} key=${g.pids.join('|')} tone="warn" icon="swords" title=${`Spareggio per il ${ordinal(g.position)} posto`}>
          <p>${joinNames(inPilotOrder(gp, g.pids).map((pid) => ctx.nameOf(pid)))} sono pari per match vinti e differenza game: giocano un game secco di spareggio, con gli stessi mazzi. Poi un organizzatore registra l’ordine d’arrivo.</p>
        </${Alert}>`
      )}
      ${!anyResult && html`<p class="small muted mb-0">Ancora nessun risultato: la classifica si muove con i primi match.</p>`}
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Pos</th>
              <th>Pilota</th>
              <th class="hide-sm">Mazzo</th>
              <th class="center" title="Match vinti e persi">Match</th>
              <th class="center hide-sm" title="Game vinti e persi">Game</th>
              <th class="num" title="Differenza game (vinti meno persi)">Diff.</th>
              <th class="num">Punti</th>
            </tr>
          </thead>
          <tbody>
            ${table.rows.map((r) => {
              const deckId = gp.deckByPilot ? gp.deckByPilot[r.pid] : null;
              const decided = DECIDED[r.decidedBy];
              return html`<tr key=${r.pid} class=${r.pid === ctx.myPid ? 'is-me' : ''}>
                <td class="nowrap">
                  <${Position} n=${r.position} tied=${r.tied} />${decided && html`<sup class="muted" title=${`Deciso da: ${decided.text}`}>${decided.mark}</sup>`}
                </td>
                <td><${PlayerChip} pid=${r.pid} /></td>
                <td class="hide-sm">${deckId && html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} showOwner=${false} />`}</td>
                <td class="center num">${r.matchWins}-${r.matchLosses}</td>
                <td class="center num hide-sm">${r.gameWins}-${r.gameLosses}</td>
                <td class="num">${signed(r.gameDiff)}</td>
                <td class="num nowrap">
                  ${penalized.has(r.pid)
                    ? html`<span class="points">0</span> <${PenaltyMark} />`
                    : html`<span class="points" title=${r.points == null ? 'Pari merito ancora da risolvere' : undefined}>${r.points == null ? '?' : r.points}</span>`}
                </td>
              </tr>`;
            })}
          </tbody>
        </table>
      </div>
      ${marks.length > 0 && html`<p class="tiny muted mb-0">${marks.map((k) => `${DECIDED[k].mark} = deciso da ${DECIDED[k].text}`).join(' · ')}</p>`}
      <p class="tiny muted mb-0">
        Punti ${points.join('-')}. Conta prima chi vince più match; a pari vittorie lo scontro diretto (se i pari sono due) o la differenza game; se restano pari in tre o più, un game secco di spareggio.
      </p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- final results */

function FinalResults({ gp, colorsOf }) {
  const ctx = useLeague();
  const rows = [...((gp.final && gp.final.rows) || [])].sort((a, b) => a.position - b.position);
  const penalties = gp.penalties || [];
  const penalized = new Set(penalties.map((p) => p.pid));
  const pilotPoints = (r) => (penalized.has(r.pid) ? 0 : r.points);
  const ownerPoints = (r) => (penalized.has(r.deckOwnerId) ? 0 : r.points);
  if (!rows.length) {
    return html`<${Card} title="Risultati finali" icon="trophy"><p class="muted mb-0">La classifica finale non è disponibile.</p></${Card}>`;
  }
  const podium = rows.filter((r) => r.position <= 3);
  return html`<${Card} title="Risultati finali" icon="trophy" tone="accent">
    <div class="stack">
      <div class="grid-3">
        ${podium.map(
          (r) => html`<div
            key=${r.pid}
            class=${`card card-flat deck-card${r.position === 1 ? ' card-highlight' : ''}`}
            style=${`--team:${ctx.colorById[r.pid] || 'var(--border-strong)'}`}
          >
            <div class="row-between">
              <span class="row"><${Position} n=${r.position} />${r.position === 1 && html`<${Icon} name="trophy" title="Vincitore del GP" />`}</span>
              <span class="nowrap"><span class="stat-value">${pilotPoints(r)}</span><span class="small muted"> pt</span>${penalized.has(r.pid) && html` <${PenaltyMark} />`}</span>
            </div>
            <${PlayerChip} pid=${r.pid} avatar />
            ${r.deckId && html`<${DeckChip} deckId=${r.deckId} colors=${colorsOf(r.deckId)} />`}
            <span class="tiny muted">Match ${r.matchWins}-${r.matchLosses} · game ${r.gameWins}-${r.gameLosses}</span>
          </div>`
        )}
      </div>
      <div class="table-wrap">
        <table class="table table-compact">
          <thead>
            <tr>
              <th>Pos</th>
              <th title="Pilota e mazzo guidato">Pilota</th>
              <th class="num" title="Punti nel campionato piloti">Pt pilota</th>
              <th class="num" title="Punti al costruttore del mazzo, nel campionato costruttori">Pt costr.</th>
              <th class="center hide-sm" title="Match vinti e persi">Match</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(
              (r) => html`<tr key=${r.pid} class=${r.pid === ctx.myPid ? 'is-me' : ''}>
                <td><${Position} n=${r.position} /></td>
                <td>
                  <div class="stack-sm" style="gap:2px;min-width:0">
                    <${PlayerChip} pid=${r.pid} />
                    <span class="small">${r.deckId ? html`<${DeckChip} deckId=${r.deckId} colors=${colorsOf(r.deckId)} showOwner=${false} />` : 'nessun mazzo'}</span>
                  </div>
                </td>
                <td class="num nowrap"><span class="points">${pilotPoints(r)}</span>${penalized.has(r.pid) && html` <${PenaltyMark} />`}</td>
                <td class="num nowrap">
                  ${r.deckOwnerId
                    ? html`<span class="points">${ownerPoints(r)}</span>${penalized.has(r.deckOwnerId) && html` <${PenaltyMark} />`}
                        <div class="tiny muted" title="Costruttore del mazzo">${ctx.nameOf(r.deckOwnerId)}</div>`
                    : '—'}
                </td>
                <td class="center num hide-sm">${r.matchWins}-${r.matchLosses}</td>
              </tr>`
            )}
          </tbody>
        </table>
      </div>
      ${penalties.length > 0 &&
      html`<${Alert} tone="danger" icon="shield" title="Penalità di fair play">
        <ul style="margin:0;padding-left:18px">
          ${penalties.map(
            (p) => html`<li key=${p.pid}><strong>${ctx.nameOf(p.pid)}</strong>: 0 punti in questo GP in entrambe le classifiche${p.reason ? ` (${p.reason})` : ''}.</li>`
          )}
        </ul>
      </${Alert}>`}
      <p class="tiny muted mb-0">Gli stessi punti del pilota vanno al costruttore del mazzo che ha guidato. I mazzi che nessuno ha scelto non fanno punti.</p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- pilots */

function PilotsCard({ gp, colorsOf, listOf }) {
  const ctx = useLeague();
  const pilots = gp.pilots || [];
  return html`<${Card} title="Piloti e mazzi" icon="users">
    ${pilots.length === 0
      ? html`<p class="muted mb-0">Nessun pilota.</p>`
      : html`<div class="grid-auto">
          ${pilots.map((pid, i) => {
            const deckId = gp.deckByPilot ? gp.deckByPilot[pid] : null;
            const ownerId = deckId ? ctx.ownerOfDeck(deckId) : null;
            const list = deckId && pid === ctx.myPid ? listOf(deckId) : null;
            return html`<div key=${pid} class="card card-flat deck-card" style=${`--team:${ctx.colorById[pid] || 'var(--border-strong)'}`}>
              <div class="row-between">
                <span class="row" style="min-width:0"><span class="pick-num" title=${`Pilota ${i + 1}`}>${i + 1}</span><${PlayerChip} pid=${pid} /></span>
                ${ownerId &&
                ownerId === pid &&
                html`<${Badge} tone="info" title="Guida un suo mazzo: prende i punti in entrambe le classifiche">mazzo suo</${Badge}>`}
              </div>
              ${deckId ? html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} />` : html`<span class="small muted">Nessun mazzo</span>`}
              ${list && html`<div><${CopyListButton} list=${list} label="Copia la lista per Endstep" /></div>`}
            </div>`;
          })}
        </div>`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- my race */

function MyRaceCard({ gp, colorsOf, listOf }) {
  const ctx = useLeague();
  const me = ctx.myPid;
  if (!me || !(gp.pilots || []).includes(me)) return null;
  const deckId = gp.deckByPilot ? gp.deckByPilot[me] : null;
  const list = deckId ? listOf(deckId) : null;
  const mine = (ctx.matchesByGp[gp.number] || []).filter((m) => m.p1 === me || m.p2 === me);
  const toConfirm = mine.find((m) => !m.adminResult && reportOf(m, opponentOf(m, me)) && !reportOf(m, me));
  const disputed = mine.find((m) => m.status === 'disputed' && !m.adminResult);
  const next = mine.find((m) => m.status === 'pending');

  let a;
  if (toConfirm) {
    a = {
      tone: 'accent',
      icon: 'check',
      match: toConfirm,
      title: `Conferma il risultato contro ${ctx.nameOf(opponentOf(toConfirm, me))}`,
      text: 'Il tuo avversario ha segnato il risultato: controllalo e confermalo.',
      cta: 'Vai al match',
    };
  } else if (disputed) {
    a = {
      tone: 'warn',
      icon: 'alert',
      match: disputed,
      title: `Risultato contestato con ${ctx.nameOf(opponentOf(disputed, me))}`,
      text: 'I due risultati segnati non coincidono: correggete il vostro o chiedete a un organizzatore.',
      cta: 'Vai al match',
    };
  } else if (next) {
    const opp = opponentOf(next, me);
    const oppDeck = gp.deckByPilot ? gp.deckByPilot[opp] : null;
    a = {
      tone: 'accent',
      icon: 'swords',
      match: next,
      title: `Turno ${next.round}: contro ${ctx.nameOf(opp)}`,
      text: html`${ctx.nameOf(opp)} guida ${oppDeck ? html`<${DeckChip} deckId=${oppDeck} colors=${colorsOf(oppDeck)} />` : 'un mazzo'}. Al meglio di tre game: segna il risultato appena finite.`,
      cta: 'Segna il risultato',
    };
  } else {
    a = { tone: 'ok', icon: 'check-circle', match: null, title: 'Hai giocato tutti i tuoi match', text: 'Attendi gli ultimi risultati e la chiusura del GP.' };
  }

  const alert = html`<${Alert}
    tone=${a.tone === 'accent' ? 'info' : a.tone}
    icon=${a.icon}
    title=${a.title}
    actions=${a.match &&
    html`<${Button} variant="primary" icon="chevron-down" onClick=${() => scrollToId(`match-${a.match.id}`, 'center')}>${a.cta}</${Button}>`}
  >
    <p>${a.text}</p>
    ${deckId &&
    html`<div class="row small">
      <span>Il tuo mazzo:</span>
      <${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} />
      ${list && html`<${CopyListButton} list=${list} label="Copia la lista per Endstep" />`}
    </div>`}
  </${Alert}>`;
  return a.tone === 'accent' ? html`<div class="card card-highlight">${alert}</div>` : alert;
}

/* ---------------------------------------------------------------- sections */

/** Everything everyone sees while the GP is racing. */
export function RaceSection({ gp }) {
  const ctx = useLeague();
  const { listOf, colorsOf } = useGpLists(raceDecks(ctx, gp), gp.number);
  return html`
    <${MyRaceCard} gp=${gp} listOf=${listOf} colorsOf=${colorsOf} />
    <${RoundsCard} gp=${gp} colorsOf=${colorsOf} />
    <${LiveTable} gp=${gp} colorsOf=${colorsOf} />
    <${PilotsCard} gp=${gp} listOf=${listOf} colorsOf=${colorsOf} />
  `;
}

/** Results of a completed GP: final table (frozen), rounds and pilots. */
export function CompletedSection({ gp }) {
  const ctx = useLeague();
  const { listOf, colorsOf } = useGpLists(raceDecks(ctx, gp), gp.number);
  return html`
    ${gp.final ? html`<${FinalResults} gp=${gp} colorsOf=${colorsOf} />` : html`<${LiveTable} gp=${gp} colorsOf=${colorsOf} />`}
    <${RoundsCard} gp=${gp} colorsOf=${colorsOf} />
    <${PilotsCard} gp=${gp} listOf=${listOf} colorsOf=${colorsOf} />
  `;
}
