// Rulebook page: renders docs/REGOLAMENTO.md (single source of truth) and, inside a league,
// the settings that championship actually uses.
import { html } from '../ui/preact.js';
import { Badge, Card, ErrorBox, Loading } from '../ui/components.js';
import { useAsync } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { DEFAULT_SETTINGS, normalizeSettings, pointsTableFor } from '../logic/settings.js';

const SET_NAMES = {
  dsk: 'Duskmourn: House of Horror',
  dft: 'Aetherdrift',
  eoe: 'Edge of Eternities',
};

let rulesCache = null;
async function loadRules() {
  if (rulesCache) return rulesCache;
  const res = await fetch('docs/REGOLAMENTO.md', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Impossibile caricare il regolamento (errore ${res.status}).`);
  rulesCache = await res.text();
  return rulesCache;
}

/* ---------------------------------------------------------------- tiny markdown → vnodes (no innerHTML) */

const INLINE = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;

function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(html`<strong>${inline(tok.slice(2, -2))}</strong>`);
    else if (tok.startsWith('`')) out.push(html`<code>${tok.slice(1, -1)}</code>`);
    else if (tok.startsWith('[')) {
      const [, label, url] = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const safe = /^(https?:|#|\.{0,2}\/|[\w-]+\.md)/i.test(url) ? url : '#';
      out.push(html`<a href=${safe} target=${safe.startsWith('http') ? '_blank' : undefined} rel="noopener">${label}</a>`);
    } else out.push(html`<em>${inline(tok.slice(1, -1))}</em>`);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/** Parses the subset of Markdown used by the rulebook into blocks. */
export function parseMarkdown(md) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: 'h', level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    const listMatch = line.match(/^\s*([-*]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[1]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^\s*([-*]|\d+\.)\s+(.*)$/);
        if (!m || /\d+\./.test(m[1]) !== ordered) break;
        items.push(m[2]);
        i += 1;
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items });
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4})\s/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s/.test(lines[i]) && !/^\s*\|/.test(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'p', text: para.join(' ') });
  }
  return blocks;
}

function slug(text) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

function renderBlock(b, i) {
  switch (b.type) {
    case 'h':
      if (b.level === 1) return html`<h1 key=${i}>${inline(b.text)}</h1>`;
      if (b.level === 2) return html`<h2 key=${i} id=${slug(b.text)}>${inline(b.text)}</h2>`;
      return html`<h3 key=${i} id=${slug(b.text)}>${inline(b.text)}</h3>`;
    case 'ul':
      return html`<ul key=${i}>${b.items.map((t, j) => html`<li key=${j}>${inline(t)}</li>`)}</ul>`;
    case 'ol':
      return html`<ol key=${i}>${b.items.map((t, j) => html`<li key=${j}>${inline(t)}</li>`)}</ol>`;
    case 'table':
      return html`<div class="table-wrap" key=${i}>
        <table>
          <thead><tr>${b.head.map((c, j) => html`<th key=${j}>${inline(c)}</th>`)}</tr></thead>
          <tbody>${b.rows.map((r, j) => html`<tr key=${j}>${r.map((c, k) => html`<td key=${k}>${inline(c)}</td>`)}</tr>`)}</tbody>
        </table>
      </div>`;
    default:
      return html`<p key=${i}>${inline(b.text)}</p>`;
  }
}

/* ---------------------------------------------------------------- views */

function pointsText(settings, n) {
  return pointsTableFor(n, settings).join('-');
}

/** The values of the settings table, comparable between leagues (missing values = defaults). */
function settingsKey(settings) {
  const s = normalizeSettings(settings);
  const rules = [s.gpCount, s.decksPerConstructor, s.minMain, s.maxSide, s.maxCopies, s.maxChanges, [...s.sets].sort()];
  return JSON.stringify([...rules, pointsTableFor(4, s), pointsTableFor(5, s)]);
}

function LeagueSettings({ league }) {
  const s = league.settings || {};
  const differs = settingsKey(s) !== settingsKey(DEFAULT_SETTINGS);
  const note =
    (differs
      ? 'Alcuni valori sono diversi dal regolamento qui sotto: in questo campionato valgono questi.'
      : 'Questi valori seguono il regolamento qui sotto.') +
    ' L’organizzatore li può cambiare solo prima della pubblicazione delle liste del GP 1.';
  const sets = (s.sets || []).map((code) => SET_NAMES[code] || code.toUpperCase());
  const rows = [
    ['Gran Premi', s.gpCount],
    ['Mazzi per costruttore', s.decksPerConstructor],
    ['Main deck', `almeno ${s.minMain} carte`],
    ['Sideboard', `massimo ${s.maxSide} carte`],
    ['Copie per carta', `massimo ${s.maxCopies} (terre base escluse)`],
    ['Cambi tra un GP e l’altro', `fino a ${s.maxChanges} per mazzo, contati sulle 75`],
    ['Punti con 4 piloti', pointsText(s, 4)],
    ['Punti con 5 piloti', pointsText(s, 5)],
    ['Set (comuni e non comuni)', sets.join(', ')],
  ];
  return html`<${Card} title="Impostazioni di questo campionato" icon="sliders" tone="accent">
    <div class="table-wrap">
      <table class="table table-compact">
        <tbody>
          ${rows.map(
            ([k, v]) => html`<tr key=${k}>
              <th scope="row" style="text-transform:none;letter-spacing:0;font-size:.9rem">${k}</th>
              <td>${v ?? '—'}</td>
            </tr>`
          )}
        </tbody>
      </table>
    </div>
    <p class="small muted" style="margin-top:10px">${note}</p>
  </${Card}>`;
}

/** Rulebook page. `league` (optional) adds the championship's own settings. */
export function RulesView({ league = null }) {
  const { value: md, error, loading, reload } = useAsync(loadRules, []);
  return html`<div class="stack">
    ${league && html`<${LeagueSettings} league=${league} />`}
    <${Card}>
      ${loading && html`<${Loading} label="Caricamento del regolamento…" />`}
      ${error && html`<${ErrorBox} error=${error} retry=${reload} />`}
      ${md &&
      html`<article class="prose">
        ${parseMarkdown(md).map(renderBlock)}
        <p class="small muted" style="margin-top:2em">
          <${Icon} name="info" size=${14} /> Le dispute sul regolamento le decidono a maggioranza i partecipanti non coinvolti.${" "}
          <${Badge} tone="outline">Regolamento ufficiale</${Badge}>
        </p>
      </article>`}
    </${Card}>
  </div>`;
}
