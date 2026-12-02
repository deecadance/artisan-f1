// Season standings: drivers' and constructors' championships (match points) plus the decks' records, GP by GP
// (with who drove each deck).
import { html, useState } from '../ui/preact.js';
import { Alert, Badge, Card, Position, Segmented } from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { href, useLeague } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { matchPointsText, plural, signed } from '../ui/format.js';
import { ChampionsBanner } from './overview.js';

function gpNumbers(ctx) {
  return Array.from({ length: ctx.settings.gpCount }, (_, i) => i + 1);
}

function GpHead({ n, ctx }) {
  const gp = ctx.gpByNumber[n];
  const done = gp?.status === 'completed';
  return html`<th class="center" title=${done ? `GP ${n} concluso` : `GP ${n} non ancora concluso`} style=${done ? '' : 'opacity:.55'}>
    ${gp ? html`<a href=${href('l', ctx.lid, 'gp', n)} style="color:inherit">GP${n}</a>` : `GP${n}`}
  </th>`;
}

function PenaltyMark() {
  return html`<span title="Penalità di fair play: 0 punti in questo GP" style="color:var(--danger)"><${Icon} name="shield" size=${14} /></span>`;
}

const perGpOf = (row, n) => (row && row.perGp ? row.perGp[n] || row.perGp[String(n)] : null) || null;

/* ---------------------------------------------------------------- drivers */

function DriversTable() {
  const ctx = useLeague();
  const rows = ctx.season?.drivers || [];
  const gps = gpNumbers(ctx);
  if (!rows.length) return html`<p class="muted">Nessun pilota iscritto.</p>`;
  return html`<div class="table-wrap">
    <table class="table">
      <thead>
        <tr>
          <th>Pos</th>
          <th>Pilota</th>
          <th class="num">Punti</th>
          ${gps.map((n) => html`<${GpHead} key=${n} n=${n} ctx=${ctx} />`)}
          <th class="center" title="GP vinti">GP vinti</th>
          <th class="center" title="Match vinti e persi">V-S</th>
          <th class="num" title="Differenza game (vinti meno persi)">Diff.</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr key=${r.pid} class=${[r.pid === ctx.myPid && 'is-me', r.position === 1 && 'is-leader'].filter(Boolean).join(' ')}>
            <td><${Position} n=${r.position} tied=${r.tied} /></td>
            <td><${PlayerChip} pid=${r.pid} /></td>
            <td class="num"><span class="points">${r.points}</span></td>
            ${gps.map((n) => {
              const g = perGpOf(r, n);
              if (!g) return html`<td key=${n} class="center muted">—</td>`;
              const title = g.deckId ? `Con ${ctx.deckName(g.deckId)} di ${ctx.nameOf(g.deckOwnerId)}` : '';
              return html`<td key=${n} class="center" title=${title}>
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}${g.penalized && html` <${PenaltyMark} />`}</span>
                  <span class="tiny muted">${g.position && !g.penalized ? `${g.position}°` : ''}</span>
                </div>
              </td>`;
            })}
            <td class="center num">${r.gpWins || 0}</td>
            <td class="center num nowrap">${r.matchWins}-${r.matchLosses}</td>
            <td class="num">${signed(r.gameWins - r.gameLosses)}</td>
          </tr>`
        )}
      </tbody>
    </table>
  </div>`;
}

/* ---------------------------------------------------------------- constructors */

function ConstructorsTable() {
  const ctx = useLeague();
  const rows = ctx.season?.constructors || [];
  const gps = gpNumbers(ctx);
  if (!rows.length) return html`<p class="muted">Nessun costruttore iscritto.</p>`;
  return html`<div class="table-wrap">
    <table class="table">
      <thead>
        <tr>
          <th>Pos</th>
          <th>Costruttore</th>
          <th class="num">Punti</th>
          ${gps.map((n) => html`<${GpHead} key=${n} n=${n} ctx=${ctx} />`)}
          <th class="center" title="GP vinti dalla scuderia">GP vinti</th>
          <th class="center" title="Match vinti e persi dai propri mazzi">V-S</th>
          <th class="num" title="Differenza game dei propri mazzi">Diff.</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr key=${r.pid} class=${[r.pid === ctx.myPid && 'is-me', r.position === 1 && 'is-leader'].filter(Boolean).join(' ')}>
            <td><${Position} n=${r.position} tied=${r.tied} /></td>
            <td>
              <div class="stack-sm" style="gap:2px">
                <${PlayerChip} pid=${r.pid} />
                <span class="tiny muted">${(ctx.decksByOwner[r.pid] || []).map((d) => d.name).join(' · ')}</span>
              </div>
            </td>
            <td class="num"><span class="points">${r.points}</span></td>
            ${gps.map((n) => {
              const g = perGpOf(r, n);
              if (!g) {
                // A completed GP without an entry: none of the team's decks raced in it.
                const completed = ctx.gpByNumber[n]?.status === 'completed';
                return html`<td key=${n} class="center tiny muted">${completed ? 'non corre' : '—'}</td>`;
              }
              const decks = g.decks || [];
              const detail = decks.map((d) => `${ctx.deckName(d.deckId)}: ${plural(d.points, 'punto', 'punti')} (guidato da ${ctx.nameOf(d.pilotId)})`).join('\n');
              return html`<td key=${n} class="center" title=${detail || 'Nessun mazzo in gara'}>
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}${g.penalized && html` <${PenaltyMark} />`}</span>
                  <span class="tiny muted nowrap">${decks.map((d) => d.points).join(' + ') || 'non corre'}</span>
                </div>
              </td>`;
            })}
            <td class="center num">${r.gpWins || 0}</td>
            <td class="center num nowrap">${r.matchWins}-${r.matchLosses}</td>
            <td class="num">${signed(r.gameWins - r.gameLosses)}</td>
          </tr>`
        )}
      </tbody>
    </table>
  </div>`;
}

/* ---------------------------------------------------------------- decks */

function DecksTable() {
  const ctx = useLeague();
  const stats = ctx.season?.decks || {};
  const gps = gpNumbers(ctx);
  const decks = [...ctx.decks]
    .filter((d) => d.active !== false || stats[d.id]?.matchWins || stats[d.id]?.matchLosses)
    .sort(
      (a, b) =>
        (stats[b.id]?.points || 0) - (stats[a.id]?.points || 0) ||
        (stats[b.id]?.matchWins || 0) - (stats[a.id]?.matchWins || 0)
    );
  if (!decks.length) return html`<p class="muted">Nessun mazzo consegnato.</p>`;
  return html`<div class="table-wrap">
    <table class="table">
      <thead>
        <tr>
          <th>Mazzo</th>
          <th class="num">Punti</th>
          <th class="center" title="Match vinti e persi">V-S</th>
          ${gps.map((n) => html`<${GpHead} key=${n} n=${n} ctx=${ctx} />`)}
        </tr>
      </thead>
      <tbody>
        ${decks.map((d) => {
          const s = stats[d.id];
          return html`<tr key=${d.id} class=${d.ownerId === ctx.myPid ? 'is-me' : ''}>
            <td><${DeckChip} deckId=${d.id} /></td>
            <td class="num"><span class="points">${s?.points || 0}</span></td>
            <td class="center num nowrap">${s?.matchWins || 0}-${s?.matchLosses || 0}</td>
            ${gps.map((n) => {
              const g = perGpOf(s, n);
              if (!g) {
                const status = ctx.gpByNumber[n]?.status;
                const raced = status === 'racing' || status === 'completed';
                const pilot = raced ? ctx.pilotOfDeck(n, d.id) : null;
                const text = raced && !pilot ? 'non scelto' : '—';
                return html`<td key=${n} class="center tiny muted" title=${pilot ? `Lo guida ${ctx.nameOf(pilot)}` : undefined}>${text}</td>`;
              }
              return html`<td key=${n} class="center">
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}</span>
                  <span class="tiny muted nowrap">${ctx.nameOf(g.pilotId)}</span>
                </div>
              </td>`;
            })}
          </tr>`;
        })}
      </tbody>
    </table>
  </div>`;
}

/* ---------------------------------------------------------------- view */

const TABS = [
  { value: 'drivers', label: 'Piloti' },
  { value: 'constructors', label: 'Costruttori' },
  { value: 'decks', label: 'Mazzi' },
];

export function StandingsView() {
  const ctx = useLeague();
  const [tab, setTab] = useState('drivers');
  const season = ctx.season;
  const completed = season?.completedGps?.length || 0;
  const titles = {
    drivers: 'Campionato piloti',
    constructors: 'Campionato costruttori',
    decks: 'Rendimento dei mazzi',
  };
  // Hints follow this league's settings (match points), not the default rulebook values.
  const points = matchPointsText(ctx.settings.matchPoints);
  const hints = {
    drivers: `Ogni match dà punti al pilota secondo il risultato (${points}); le sconfitte a tavolino valgono 0-2 e il riposo non dà punti. Sotto ai punti di ogni GP, il piazzamento nella serata.`,
    constructors: 'Ogni costruttore somma i punti fatti dai mazzi della sua scuderia, chiunque li abbia guidati: sotto ai punti di ogni GP, quelli dei singoli mazzi.',
    decks: 'Punti, match vinti e persi di ogni mazzo, chiunque l’abbia guidato, e quanti mazzi delle altre scuderie ha già incontrato. Un mazzo che non corre non fa punti in quel GP.',
  };
  return html`<div class="stack">
    <${ChampionsBanner} />
    ${ctx.seasonError && html`<${Alert} tone="danger" title="Errore nel calcolo delle classifiche">${String(ctx.seasonError.message || ctx.seasonError)}</${Alert}>`}
    ${!completed &&
    html`<${Alert} tone="info" title="Nessun GP concluso, per ora">Le classifiche si aggiornano alla conclusione di ogni Gran Premio.</${Alert}>`}
    <div class="row-between">
      <${Segmented} label="Classifica" value=${tab} onChange=${setTab} options=${TABS} />
      <span class="small muted">
        ${completed} di ${ctx.settings.gpCount} GP conclusi
        ${season?.finished && html` · <${Badge} tone="ok" icon="trophy">titoli assegnati</${Badge}>`}
      </span>
    </div>
    <${Card} title=${titles[tab]} icon=${tab === 'decks' ? 'cards' : 'trophy'}>
      <p class="small muted">${hints[tab]}</p>
      ${tab === 'drivers' && html`<${DriversTable} />`}
      ${tab === 'constructors' && html`<${ConstructorsTable} />`}
      ${tab === 'decks' && html`<${DecksTable} />`}
    </${Card}>
    <${Card} title="Come si rompono i pari merito" icon="info" tone="flat">
      <ol class="small" style="margin:0;padding-left:20px">
        <li>punti totali;</li>
        <li>GP vinti (per i costruttori: GP vinti dalla scuderia);</li>
        <li>match vinti (per i costruttori: dei propri mazzi);</li>
        <li>differenza game, cioè game vinti meno game persi (per i costruttori: dei propri mazzi).</li>
      </ol>
      <p class="small muted" style="margin:8px 0 0">
        Se resta la parità si condivide la posizione (=). Vince un GP chi fa più punti nella serata, a pari punti chi ha la differenza
        game migliore; se la parità resta, la vittoria è condivisa. Con una penalità di fair play il partecipante prende 0 punti in quel GP
        in entrambe le classifiche <${PenaltyMark} />.
      </p>
    </${Card}>
  </div>`;
}
