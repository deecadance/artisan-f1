// Race and results of a GP: my next match, the Swiss rounds paired so far with result reporting (each player reports
// from the phone, the opponent confirms; organizers set or clear any result and record forfeits with «Gestisci»),
// the live table of the evening with match points and, once the GP is completed, the frozen results of pilots,
// decks and teams.
import { html, useState } from '../ui/preact.js';
import { Alert, Badge, Button, Card, Modal, Position, confirmDialog } from '../ui/components.js';
import { DeckChip, MatchStatusBadge, PlayerChip } from '../ui/chips.js';
import { scrollToId, useAction, useGpLists, useLeague, useStore } from '../ui/hooks.js';
import { CopyListButton } from '../ui/decklist-view.js';
import { gpRounds, pilotRounds } from '../ui/derive.js';
import { Icon } from '../ui/icons.js';
import { joinNames, matchPointsText, plural, scoreText, signed } from '../ui/format.js';
import { computeGpResults, matchPoints } from '../logic/scoring.js';
import { SCORE_OPTIONS, forfeitOf, hasResult, isValidScore, matchWinner } from '../logic/results.js';

/* ---------------------------------------------------------------- helpers */

/**
 * Results of the GP evening from its matches (computeGpResults): `onlyConfirmed` → only confirmed results and
 * forfeits count, otherwise reported results count too (provisional table); disputed results never count.
 * @param {object} ctx league ctx
 * @param {object} gp
 * @param {boolean} [onlyConfirmed]
 */
export function gpResults(ctx, gp, onlyConfirmed = false) {
  return computeGpResults({
    gp,
    matches: ctx.matchesByGp[gp.number] || [],
    settings: ctx.settings,
    onlyConfirmed,
    decks: ctx.decks,
  });
}

/** Decks raced in the GP (frozen pilot → deck map, plus the final rows). */
function raceDecks(ctx, gp) {
  const ids = new Set(Object.values(gp.deckByPilot || {}));
  for (const r of (gp.final && Array.isArray(gp.final.pilots) ? gp.final.pilots : [])) if (r.deckId) ids.add(r.deckId);
  return ctx.decks.filter((d) => ids.has(d.id));
}

const opponentOf = (match, pid) => (match.p1 === pid ? match.p2 : match.p1);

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
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** "assente Bruno" / "assenti Bruno e Carla" for a forfeit. */
function absentText(ctx, absent) {
  return `${absent.length > 1 ? 'assenti' : 'assente'} ${joinNames(absent.map((pid) => ctx.nameOf(pid)))}`;
}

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

  const absent = forfeitOf(match);
  if (absent.length) {
    let text = `${oppName} era assente: hai vinto a tavolino 2–0.`;
    if (absent.length === 2) text = 'Eravate assenti entrambi: il match è perso a tavolino 0–2 da tutti e due.';
    else if (absent[0] === me) text = 'Risultavi assente: hai perso il match a tavolino 0–2.';
    return html`<p class="small muted mb-0">${text} L’ha segnato un organizzatore: se non torna, parlane con lui.</p>`;
  }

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

/* ---------------------------------------------------------------- organizer: result or forfeit */

function AdminResultModal({ match, onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const n1 = ctx.nameOf(match.p1);
  const n2 = ctx.nameOf(match.p2);
  const absent = forfeitOf(match);
  const touched = match.status !== 'pending' || !!match.adminResult || absent.length > 0 || Object.keys(match.reports || {}).length > 0;

  const setResult = (g1, g2) =>
    run(
      async () => {
        await api.adminSetResult(ctx.lid, match.id, { g1, g2 });
        onClose();
      },
      { success: `Risultato salvato: ${n1} ${g1}–${g2} ${n2}.` }
    );

  const setForfeit = (pids, success) =>
    run(
      async () => {
        await api.setForfeit(ctx.lid, match.id, pids);
        onClose();
      },
      { success }
    );

  const clear = async () => {
    const ok = await confirmDialog({
      title: 'Cancellare il risultato?',
      message: `${n1} – ${n2} torna da giocare: si cancellano anche i risultati segnati dai giocatori e l’eventuale sconfitta a tavolino.`,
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

  let adminLine = null;
  if (absent.length) adminLine = `a tavolino, ${absentText(ctx, absent)} (vale come confermato)`;
  else if (match.adminResult && isValidScore(match.adminResult.g1, match.adminResult.g2)) {
    adminLine = `${scoreText(match.adminResult.g1, match.adminResult.g2)} (vale come confermato)`;
  }

  const forfeits = [
    { pids: [match.p1], top: 'Assente', label: n1, success: `${n1} perde a tavolino 0–2.` },
    { pids: [match.p2], top: 'Assente', label: n2, success: `${n2} perde a tavolino 0–2.` },
    { pids: [match.p1, match.p2], top: 'Assenti', label: 'entrambi', success: 'Entrambi perdono a tavolino 0–2.' },
  ];
  const ellipsis = 'display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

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
        <${MatchStatusBadge} status=${match.status} forfeit=${absent.length > 0} />
      </div>
      <ul class="small" style="margin:0;padding-left:20px">
        ${reportLine(match.p1)}
        ${reportLine(match.p2)}
        ${adminLine && html`<li><strong>Organizzatore</strong>: ${adminLine}</li>`}
      </ul>
      <div class="stack-sm">
        <p class="small strong mb-0">Imposta il risultato (game di ${n1} – game di ${n2})</p>
        <div class="score-picker" role="group" aria-label="Risultato del match">
          ${SCORE_OPTIONS.map(([g1, g2]) => {
            const active = match.status === 'confirmed' && !absent.length && match.g1 === g1 && match.g2 === g2;
            return html`<button
              key=${`${g1}-${g2}`}
              type="button"
              class=${active ? 'active' : ''}
              aria-pressed=${active ? 'true' : 'false'}
              disabled=${busy}
              onClick=${() => setResult(g1, g2)}
            >
              <span class="tiny" style=${`${ellipsis};margin-bottom:3px`}>vince ${g1 > g2 ? n1 : n2}</span> ${g1}–${g2}
            </button>`;
          })}
        </div>
        <p class="tiny muted mb-0">Il risultato dell’organizzatore vale come confermato e prevale su quelli segnati dai giocatori.</p>
      </div>
      <div class="stack-sm">
        <p class="small strong mb-0">Sconfitta a tavolino</p>
        <div class="score-picker score-picker-3" role="group" aria-label="Chi era assente">
          ${forfeits.map((o) => {
            const active = absent.length > 0 && sameSet(absent, o.pids);
            return html`<button
              key=${o.pids.join('|')}
              type="button"
              class=${active ? 'active' : ''}
              aria-pressed=${active ? 'true' : 'false'}
              disabled=${busy}
              onClick=${() => setForfeit(o.pids, o.success)}
            >
              <span class="tiny" style=${`${ellipsis};margin-bottom:3px`}>${o.top}</span>
              <span style=${ellipsis}>${o.label}</span>
            </button>`;
          })}
        </div>
        <p class="tiny muted mb-0">Chi è assente perde 0-2 e l’avversario presente vince 2-0; se mancano entrambi, perdono 0-2 tutti e due.</p>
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
  const absent = forfeitOf(match);
  const winner = disputed ? null : matchWinner(match);
  const counts = hasResult(match) && !disputed;
  const showScore = counts && absent.length < 2;

  const side = (pid, right) => {
    const deckId = (pid === match.p1 ? match.d1 : match.d2) || ctx.deckOf(gp.number, pid);
    const pts = counts ? matchPoints(match, pid, ctx.settings.matchPoints) : null;
    const cls = ['match-side', right && 'right', winner === pid && 'winner'].filter(Boolean).join(' ');
    return html`<div class=${cls}>
      <${PlayerChip} pid=${pid} showRole=${false} />
      ${deckId && html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} showOwner=${false} />`}
      <span class="row" style=${`gap:4px${right ? ';justify-content:flex-end' : ''}`}>
        ${absent.includes(pid) && html`<${Badge} tone="danger">assente</${Badge}>`}
        ${pts != null && html`<span class="tiny muted">${plural(pts, 'punto', 'punti')}</span>`}
      </span>
    </div>`;
  };

  let score = html`<span class="vs">${disputed ? '?' : 'vs'}</span>`;
  if (absent.length === 2) score = html`<span class="vs">a tavolino</span>`;
  else if (showScore) score = scoreText(match.g1, match.g2);

  return html`<div id=${`match-${match.id}`} class=${`match${mine ? ' is-mine' : ''}`}>
    ${side(match.p1, false)}
    <div class="match-score">${score}</div>
    ${side(match.p2, true)}
    <div class="span-2 stack-sm">
      <div class="row-between">
        <span class="tiny muted">Tavolo ${match.table}${match.adminResult && !absent.length ? ' · risultato dell’organizzatore' : ''}</span>
        <div class="row">
          <${MatchStatusBadge} status=${match.status} forfeit=${absent.length > 0} />
          ${racing &&
          ctx.isAdmin &&
          html`<${Button} size="sm" variant="ghost" icon="crown" title="Imposta il risultato, una sconfitta a tavolino o cancellalo" onClick=${() => setManaging(true)}>Gestisci</${Button}>`}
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
  const rounds = gpRounds(ctx, gp.number);
  const racing = gp.status === 'racing';
  const current = racing ? rounds.find((r) => r.matches.some((m) => m.status !== 'confirmed'))?.round : undefined;
  const confirmed = matches.filter((m) => m.status === 'confirmed').length;
  return html`<${Card} title="Turni" icon="swords" actions=${html`<${Badge} tone="outline">${confirmed} di ${matches.length} confermati</${Badge}>`}>
    ${matches.length === 0
      ? html`<p class="muted mb-0">Nessun match ancora.</p>`
      : html`<div class="stack">
          ${rounds.map(
            (r) => html`<section key=${r.round} class="stack-sm">
              <div class="row-between">
                <h3 class="mb-0">Turno ${r.round}</h3>
                ${r.round === current && html`<${Badge} tone="accent">in corso</${Badge}>`}
              </div>
              ${r.matches.map((m) => html`<${MatchCard} key=${m.id} match=${m} gp=${gp} colorsOf=${colorsOf} />`)}
              ${r.byes.map(
                (pid) => html`<div key=${pid} class="row small muted"><${Icon} name="clock" size=${14} /><span>Riposa:</span><${PlayerChip} pid=${pid} /></div>`
              )}
            </section>`
          )}
        </div>`}
    ${racing &&
    html`<p class="tiny muted" style="margin:12px 0 0">
      Match al meglio di tre game, senza limite di tempo; tra un game e l’altro si può usare la sideboard. Ognuno segna il risultato dal telefono e l’avversario lo conferma.
    </p>`}
  </${Card}>`;
}

/* ---------------------------------------------------------------- live table of the evening */

/** The scuderie of a GP evening, each with its decks that raced (`decks`: the deck rows of the results; a deck
 * nobody picked is not listed: it scores nothing). */
function TeamsTable({ teams, decks = [], penalized, winners, complete }) {
  const ctx = useLeague();
  if (!teams.length) return null;
  return html`<div class="stack-sm">
    <h3 class="small muted mb-0" style="text-transform:uppercase;letter-spacing:.06em">Scuderie</h3>
    <div class="table-wrap">
      <table class="table table-compact">
        <tbody>
          ${teams.map(
            (t) => html`<tr key=${t.ownerId} class=${t.ownerId === ctx.myPid ? 'is-me' : ''}>
              <td style="width:44px" class="nowrap">
                <${Position} n=${t.position} tied=${t.tied} />${complete && winners.includes(t.ownerId) && html` <${Icon} name="trophy" size=${14} title="Scuderia vincitrice del GP" />`}
              </td>
              <td>
                <div class="stack-sm" style="gap:2px;min-width:0">
                  <${PlayerChip} pid=${t.ownerId} />
                  <span class="tiny muted">${decks.filter((d) => d.ownerId === t.ownerId).map((d) => ctx.deckName(d.deckId)).join(' · ')}</span>
                </div>
              </td>
              <td class="num nowrap">
                ${penalized.has(t.ownerId)
                  ? html`<span class="points">0</span> <${PenaltyMark} />`
                  : html`<span class="points">${t.points}</span>`}
              </td>
            </tr>`
          )}
        </tbody>
      </table>
    </div>
  </div>`;
}

function LiveTable({ gp, colorsOf }) {
  const ctx = useLeague();
  const res = gpResults(ctx, gp, false);
  const status = res.complete ? { tone: 'ok', label: 'definitiva' } : { tone: 'warn', label: 'provvisoria' };
  const penalized = new Set((gp.penalties || []).map((p) => p.pid));

  return html`<${Card} title="Classifica della serata" icon="trophy" actions=${html`<${Badge} tone=${status.tone}>${status.label}</${Badge}>`}>
    <div class="stack">
      ${res.counted === 0 && html`<p class="small muted mb-0">Ancora nessun risultato: la classifica si muove con i primi match.</p>`}
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Pos</th>
              <th>Pilota</th>
              <th class="hide-sm">Mazzo</th>
              <th class="num">Punti</th>
              <th class="center" title="Match vinti e persi">V-S</th>
              <th class="num" title="Differenza game (vinti meno persi)">Diff.</th>
              <th class="center hide-sm" title="Game vinti e persi">Game</th>
            </tr>
          </thead>
          <tbody>
            ${res.pilots.map((r) => {
              const deckId = r.deckId;
              const winner = res.complete && res.winners.includes(r.pid) && !penalized.has(r.pid);
              return html`<tr key=${r.pid} class=${r.pid === ctx.myPid ? 'is-me' : ''}>
                <td class="nowrap">
                  <${Position} n=${r.position} tied=${r.tied} />${winner && html` <${Icon} name="trophy" size=${14} title="Vincitore del GP" />`}
                </td>
                <td>
                  <div class="stack-sm" style="gap:2px;min-width:0">
                    <${PlayerChip} pid=${r.pid} showRole=${false} />
                    ${r.forfeits > 0 && html`<span class="tiny" style="color:var(--danger)">${plural(r.forfeits, 'sconfitta', 'sconfitte')} a tavolino</span>`}
                  </div>
                </td>
                <td class="hide-sm">${deckId && html`<${DeckChip} deckId=${deckId} colors=${colorsOf(deckId)} showOwner=${false} />`}</td>
                <td class="num nowrap">
                  ${penalized.has(r.pid)
                    ? html`<span class="points">0</span> <${PenaltyMark} />`
                    : html`<span class="points">${r.points}</span>`}
                </td>
                <td class="center num">${r.matchWins}-${r.matchLosses}</td>
                <td class="num">${signed(r.gameWins - r.gameLosses)}</td>
                <td class="center num hide-sm">${r.gameWins}-${r.gameLosses}</td>
              </tr>`;
            })}
          </tbody>
        </table>
      </div>
      <${TeamsTable}
        teams=${res.teams}
        decks=${res.decks}
        penalized=${penalized}
        winners=${res.teamWinners.filter((pid) => !penalized.has(pid))}
        complete=${res.complete}
      />
      <p class="tiny muted mb-0">
        Punti per match: ${matchPointsText(res.matchPoints)}; a tavolino 2-0 per chi è presente e 0-2 per chi è assente. Vince il GP chi
        fa più punti nella serata; a pari punti conta la differenza game, poi la vittoria è condivisa. Le scuderie sommano i punti dei
        loro mazzi, chiunque li guidi. I risultati contestati non contano finché non si risolvono.
      </p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- final results */

function FinalResults({ gp, colorsOf }) {
  const ctx = useLeague();
  const final = gp.final || {};
  const pilots = [...(Array.isArray(final.pilots) ? final.pilots : [])].sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
  const decks = Array.isArray(final.decks) ? final.decks : [];
  const teams = [...(Array.isArray(final.teams) ? final.teams : [])].sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
  const winners = (Array.isArray(final.winners) ? final.winners : []).filter((pid) => typeof pid === 'string');
  const teamWinners = (Array.isArray(final.teamWinners) ? final.teamWinners : []).filter((pid) => typeof pid === 'string');
  const penalties = gp.penalties || [];
  const penalized = new Set(penalties.map((p) => p.pid));
  const pilotPoints = (r) => (penalized.has(r.pid) ? 0 : r.points);
  if (!pilots.length) {
    return html`<${Card} title="Risultati del GP" icon="trophy"><p class="muted mb-0">I risultati finali non sono disponibili.</p></${Card}>`;
  }
  const names = (pids) => joinNames(pids.map((pid) => ctx.nameOf(pid)));
  // A penalized participant does not win the GP (nobody inherits the win).
  const shownWinners = winners.filter((pid) => !penalized.has(pid));
  const winnerRows = pilots.filter((r) => shownWinners.includes(r.pid));
  const shownTeamWinners = teamWinners.filter((pid) => !penalized.has(pid));
  return html`<${Card} title="Risultati del GP" icon="trophy" tone="accent">
    <div class="stack">
      ${(shownWinners.length > 0 || shownTeamWinners.length > 0) &&
      html`<div class="grid-2">
        ${shownWinners.length > 0 &&
        html`<div class="trophy-banner">
          <${Icon} name="trophy" />
          <div>
            <div class="trophy-title">${shownWinners.length > 1 ? 'Vincono il GP' : 'Vince il GP'}</div>
            <div class="trophy-name">${names(shownWinners)}</div>
            ${winnerRows.length === 1 && winnerRows[0].deckId && html`<div class="small">con ${ctx.deckName(winnerRows[0].deckId)}</div>`}
          </div>
        </div>`}
        ${shownTeamWinners.length > 0 &&
        html`<div class="trophy-banner">
          <${Icon} name="crown" />
          <div>
            <div class="trophy-title">${shownTeamWinners.length > 1 ? 'Scuderie vincitrici' : 'Scuderia vincitrice'}</div>
            <div class="trophy-name">${names(shownTeamWinners)}</div>
          </div>
        </div>`}
      </div>`}
      <div class="table-wrap">
        <table class="table table-compact">
          <thead>
            <tr>
              <th>Pos</th>
              <th title="Pilota e mazzo guidato">Pilota</th>
              <th class="num" title="Punti nel campionato piloti">Punti</th>
              <th class="center" title="Match vinti e persi">V-S</th>
              <th class="num" title="Differenza game">Diff.</th>
              <th class="center hide-sm" title="Game vinti e persi">Game</th>
            </tr>
          </thead>
          <tbody>
            ${pilots.map(
              (r) => html`<tr key=${r.pid} class=${r.pid === ctx.myPid ? 'is-me' : ''}>
                <td class="nowrap"><${Position} n=${r.position} tied=${r.tied} /></td>
                <td>
                  <div class="stack-sm" style="gap:2px;min-width:0">
                    <${PlayerChip} pid=${r.pid} showRole=${false} />
                    <span class="small">${r.deckId ? html`<${DeckChip} deckId=${r.deckId} colors=${colorsOf(r.deckId)} showOwner=${false} />` : 'nessun mazzo'}</span>
                    ${r.forfeits > 0 && html`<span class="tiny" style="color:var(--danger)">${plural(r.forfeits, 'sconfitta', 'sconfitte')} a tavolino</span>`}
                  </div>
                </td>
                <td class="num nowrap"><span class="points">${pilotPoints(r)}</span>${penalized.has(r.pid) && html` <${PenaltyMark} />`}</td>
                <td class="center num">${r.matchWins}-${r.matchLosses}</td>
                <td class="num">${signed((r.gameWins || 0) - (r.gameLosses || 0))}</td>
                <td class="center num hide-sm">${r.gameWins}-${r.gameLosses}</td>
              </tr>`
            )}
          </tbody>
        </table>
      </div>
      ${decks.length > 0 &&
      html`<div class="stack-sm">
        <h3 class="small muted mb-0" style="text-transform:uppercase;letter-spacing:.06em">Mazzi</h3>
        <div class="table-wrap">
          <table class="table table-compact">
            <thead>
              <tr>
                <th>Mazzo</th>
                <th class="hide-sm">Pilota</th>
                <th class="center" title="Match vinti e persi">V-S</th>
                <th class="num" title="Punti al costruttore del mazzo, nel campionato costruttori">Punti</th>
              </tr>
            </thead>
            <tbody>
              ${decks.map(
                (d) => html`<tr key=${d.deckId} class=${d.ownerId === ctx.myPid ? 'is-me' : ''}>
                  <td>
                    <div class="stack-sm" style="gap:2px;min-width:0">
                      <${DeckChip} deckId=${d.deckId} colors=${colorsOf(d.deckId)} />
                      <span class="tiny muted show-sm">guidato da ${ctx.nameOf(d.pilotId)}</span>
                    </div>
                  </td>
                  <td class="hide-sm"><${PlayerChip} pid=${d.pilotId} /></td>
                  <td class="center num">${d.matchWins}-${d.matchLosses}</td>
                  <td class="num nowrap">
                    <span class="points">${penalized.has(d.ownerId) ? 0 : d.points}</span>${penalized.has(d.ownerId) && html` <${PenaltyMark} />`}
                  </td>
                </tr>`
              )}
            </tbody>
          </table>
        </div>
      </div>`}
      <${TeamsTable} teams=${teams} decks=${decks} penalized=${penalized} winners=${shownTeamWinners} complete=${true} />
      ${penalties.length > 0 &&
      html`<${Alert} tone="danger" icon="shield" title="Penalità di fair play">
        <ul style="margin:0;padding-left:18px">
          ${penalties.map(
            (p) => html`<li key=${p.pid}><strong>${ctx.nameOf(p.pid)}</strong>: 0 punti in questo GP in entrambe le classifiche${p.reason ? ` (${p.reason})` : ''}.</li>`
          )}
        </ul>
      </${Alert}>`}
      <p class="tiny muted mb-0">
        Punti per match: ${matchPointsText(final.matchPoints || ctx.settings.matchPoints)}. Gli stessi punti del pilota vanno al costruttore
        del mazzo che ha guidato; i mazzi che non corrono non fanno punti in questo GP.
      </p>
    </div>
  </${Card}>`;
}

/* ---------------------------------------------------------------- pilots */

function PilotsCard({ gp, colorsOf, listOf }) {
  const ctx = useLeague();
  const pilots = gp.pilots || [];
  const ordered = [...ctx.participants.map((p) => p.id).filter((id) => pilots.includes(id)), ...pilots.filter((id) => !ctx.participantsById[id])];
  return html`<${Card} title="Piloti e mazzi" icon="users">
    ${pilots.length === 0
      ? html`<p class="muted mb-0">Nessun pilota.</p>`
      : html`<div class="grid-auto">
          ${ordered.map((pid) => {
            const deckId = ctx.deckOf(gp.number, pid);
            const ownerId = deckId ? ctx.ownerOfDeck(deckId) : null;
            const list = deckId && pid === ctx.myPid ? listOf(deckId) : null;
            const inactive = ctx.participantsById[pid]?.active === false;
            return html`<div key=${pid} class="card card-flat deck-card" style=${`--team:${ctx.colorById[pid] || 'var(--border-strong)'}`}>
              <div class="row-between">
                <${PlayerChip} pid=${pid} />
                <span class="row" style="gap:4px">
                  ${ownerId &&
                  ownerId === pid &&
                  html`<${Badge} tone="info" title="Guida un suo mazzo: prende i punti in entrambe le classifiche">mazzo suo</${Badge}>`}
                  ${inactive && html`<${Badge} tone="danger">ritirato</${Badge}>`}
                </span>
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
  const n = gp.number;
  if (!me || !(gp.pilots || []).includes(me)) return null;
  const deckId = ctx.deckOf(n, me);
  const list = deckId ? listOf(deckId) : null;
  const rounds = pilotRounds(ctx, n, me);
  const mine = rounds.filter((r) => r.match);
  const forfeited = (m) => forfeitOf(m).length > 0;
  const toConfirm = mine.find((r) => !r.match.adminResult && !forfeited(r.match) && reportOf(r.match, r.opponent) && !reportOf(r.match, me));
  const disputed = mine.find((r) => r.match.status === 'disputed' && !r.match.adminResult);
  const next = mine.find((r) => r.match.status === 'pending');
  // The round being played: the first one with a match still to confirm.
  const currentRound = gpRounds(ctx, n).find((r) => r.matches.some((m) => m.status !== 'confirmed'))?.round;
  const resting = currentRound != null && rounds.some((r) => r.bye && r.round === currentRound);
  const lost = mine.filter((r) => forfeitOf(r.match).includes(me)).length;

  const versus = (r) =>
    html`${ctx.nameOf(r.opponent)} guida ${r.oppDeckId ? html`<${DeckChip} deckId=${r.oppDeckId} colors=${colorsOf(r.oppDeckId)} />` : 'il suo mazzo'}.`;

  let a;
  if (toConfirm) {
    a = {
      tone: 'accent',
      icon: 'check',
      match: toConfirm.match,
      title: `Conferma il risultato contro ${ctx.nameOf(toConfirm.opponent)}`,
      text: 'Il tuo avversario ha segnato il risultato: controllalo e confermalo.',
      cta: 'Vai al match',
    };
  } else if (disputed) {
    a = {
      tone: 'warn',
      icon: 'alert',
      match: disputed.match,
      title: `Risultato contestato con ${ctx.nameOf(disputed.opponent)}`,
      text: 'I due risultati segnati non coincidono: correggete il vostro o chiedete a un organizzatore.',
      cta: 'Vai al match',
    };
  } else if (resting && !next) {
    a = {
      tone: 'info',
      icon: 'clock',
      match: null,
      title: `Turno ${currentRound}: riposi`,
      text: 'Chi riposa vince il match 2-0. Il turno successivo si genera quando finisce questo.',
    };
  } else if (next) {
    a = {
      tone: 'accent',
      icon: 'swords',
      match: next.match,
      title: `Turno ${next.round}: contro ${ctx.nameOf(next.opponent)}`,
      text: html`${versus(next)} Al meglio di tre game: segna il risultato appena finite.`,
      cta: 'Segna il risultato',
    };
  } else if ((gp.absent || []).includes(me)) {
    a = {
      tone: 'warn',
      icon: 'alert',
      match: null,
      title: 'Risulti assente',
      text: `Non entri negli accoppiamenti dei prossimi turni${lost > 0 ? ` e hai perso a tavolino ${plural(lost, 'match', 'match')}` : ''}. Se c’è un errore, parlane con un organizzatore.`,
    };
  } else {
    a = {
      tone: 'ok',
      icon: 'check-circle',
      match: null,
      title: 'Nessun match da giocare adesso',
      text: `Attendi gli ultimi risultati: poi l’organizzatore genera il turno successivo o chiude il GP.${
        lost > 0 ? ` In questo GP hai perso a tavolino ${plural(lost, 'match', 'match')}.` : ''
      }`,
    };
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
      <span>Guidi</span>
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

/** Results of a completed GP: final results (frozen), rounds and pilots. */
export function CompletedSection({ gp }) {
  const ctx = useLeague();
  const { listOf, colorsOf } = useGpLists(raceDecks(ctx, gp), gp.number);
  const final = gp.final && Array.isArray(gp.final.pilots);
  return html`
    ${final ? html`<${FinalResults} gp=${gp} colorsOf=${colorsOf} />` : html`<${LiveTable} gp=${gp} colorsOf=${colorsOf} />`}
    <${RoundsCard} gp=${gp} colorsOf=${colorsOf} />
    <${PilotsCard} gp=${gp} listOf=${listOf} colorsOf=${colorsOf} />
  `;
}
