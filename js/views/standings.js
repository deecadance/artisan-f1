// Season standings: drivers' and constructors' championships plus a per-deck breakdown.
import { html, useState } from '../ui/preact.js';
import { Alert, Badge, Card, Position, Segmented } from '../ui/components.js';
import { DeckChip, PlayerChip } from '../ui/chips.js';
import { href, useLeague } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { pointsTableFor } from '../logic/settings.js';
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
          <th class="center" title="GP vinti">Vitt.</th>
          <th class="center" title="Secondi posti">2°</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr key=${r.pid} class=${[r.pid === ctx.myPid && 'is-me', r.position === 1 && 'is-leader'].filter(Boolean).join(' ')}>
            <td><${Position} n=${r.position} tied=${r.tied} /></td>
            <td><${PlayerChip} pid=${r.pid} /></td>
            <td class="num"><span class="points">${r.points}</span></td>
            ${gps.map((n) => {
              const g = r.perGp?.[n] || r.perGp?.[String(n)];
              if (!g) return html`<td key=${n} class="center muted">—</td>`;
              return html`<td key=${n} class="center" title=${g.deckId ? `Con ${ctx.deckName(g.deckId)} di ${ctx.nameOf(g.deckOwnerId)}` : ''}>
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}${g.penalized && html` <${PenaltyMark} />`}</span>
                  <span class="tiny muted">${g.position ? `${g.position}°` : ''}</span>
                </div>
              </td>`;
            })}
            <td class="center num">${r.wins || 0}</td>
            <td class="center num">${r.seconds || 0}</td>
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
          <th class="center" title="GP vinti dai propri mazzi">Vitt.</th>
          <th class="center" title="Secondi posti dei propri mazzi">2°</th>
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
              const g = r.perGp?.[n] || r.perGp?.[String(n)];
              if (!g) return html`<td key=${n} class="center muted">—</td>`;
              const detail = (g.decks || [])
                .map((d) => `${ctx.deckName(d.deckId)}: ${d.points} pt (${ctx.nameOf(d.pilotId)}, ${d.position}°)`)
                .join('\n');
              return html`<td key=${n} class="center" title=${detail || 'Nessun mazzo scelto'}>
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}${g.penalized && html` <${PenaltyMark} />`}</span>
                  <span class="tiny muted">${(g.decks || []).map((d) => `${d.position}°`).join(' + ') || 'non scelti'}</span>
                </div>
              </td>`;
            })}
            <td class="center num">${r.wins || 0}</td>
            <td class="center num">${r.seconds || 0}</td>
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
  const decks = [...ctx.decks].sort((a, b) => (stats[b.id]?.points || 0) - (stats[a.id]?.points || 0));
  if (!decks.length) return html`<p class="muted">Nessun mazzo consegnato.</p>`;
  return html`<div class="table-wrap">
    <table class="table">
      <thead>
        <tr>
          <th>Mazzo</th>
          <th class="num">Punti</th>
          ${gps.map((n) => html`<${GpHead} key=${n} n=${n} ctx=${ctx} />`)}
        </tr>
      </thead>
      <tbody>
        ${decks.map((d) => {
          const s = stats[d.id];
          return html`<tr key=${d.id} class=${d.ownerId === ctx.myPid ? 'is-me' : ''}>
            <td><${DeckChip} deckId=${d.id} /></td>
            <td class="num"><span class="points">${s?.points || 0}</span></td>
            ${gps.map((n) => {
              const g = s?.perGp?.[n] || s?.perGp?.[String(n)];
              const completed = ctx.gpByNumber[n]?.status === 'completed';
              if (!g) return html`<td key=${n} class="center tiny muted">${completed ? 'non scelto' : '—'}</td>`;
              return html`<td key=${n} class="center">
                <div class="stack-sm" style="gap:2px;align-items:center">
                  <span class="strong num">${g.points}</span>
                  <span class="tiny muted">${ctx.nameOf(g.pilotId)}, ${g.position}°</span>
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
  // Hints follow this league's settings (points tables, decks per constructor), not the default rulebook values.
  const p4 = pointsTableFor(4, ctx.settings);
  const p5 = pointsTableFor(5, ctx.settings);
  const decksEach = Math.max(1, Number(ctx.settings.decksPerConstructor) || 1);
  const best = (table) => [...table].sort((a, b) => b - a).slice(0, decksEach).reduce((sum, v) => sum + v, 0);
  const maxPerGp = Math.max(best(p4), best(p5));
  const hints = {
    drivers: `Il pilota prende i punti della sua posizione nel GP: ${p4.join('-')} (con cinque piloti ${p5.join('-')}).`,
    constructors: `Ogni costruttore somma i punti fatti dai suoi mazzi, chiunque li abbia pilotati (da 0 a ${maxPerGp} per GP).`,
    decks: 'Punti portati da ogni mazzo in ogni GP. I mazzi che nessuno sceglie non fanno punti.',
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
        <li>numero di GP vinti (per i costruttori: GP vinti dai propri mazzi);</li>
        <li>numero di secondi posti;</li>
        <li>miglior piazzamento nell’ultimo GP.</li>
      </ol>
      <p class="small muted" style="margin:8px 0 0">
        Se resta la parità si condivide la posizione (=). Con una penalità di fair play il partecipante prende 0 punti in quel GP
        in entrambe le classifiche <${PenaltyMark} />.
      </p>
    </${Card}>
  </div>`;
}
