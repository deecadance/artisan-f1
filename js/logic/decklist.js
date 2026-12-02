// Decklist text: forgiving parser for real exports (Arena/Endstep, Moxfield, MTGO, Archidekt, MWS,
// Forge...), resolution against the card pool, serialisation and the canonical fingerprint text.

/**
 * @typedef {{ name: string, qty: number, line: number }} RawEntry   A parsed card line (line is 1-based).
 * @typedef {{ line: number, text: string, message: string }} Note   An ignored or invalid line.
 * @typedef {{ name: string, qty: number }} CardEntry                A card with its canonical pool name.
 * @typedef {{ main: RawEntry[], side: RawEntry[], ignored: Note[], errors: Note[] }} ParsedDecklist
 * @typedef {{ name: string, qty: number, zone: 'main'|'side', line: number|null }} UnknownEntry
 */

const MAX_LINE_QTY = 99;

// Header words (lower case, without ":" or counts) → zone.
const ZONE_HEADERS = new Map([
  ['deck', 'main'], ['main', 'main'], ['maindeck', 'main'], ['main deck', 'main'],
  ['mainboard', 'main'], ['main board', 'main'], ['mazzo', 'main'], ['mazzo principale', 'main'],
  ['sideboard', 'side'], ['side board', 'side'], ['side', 'side'], ['sb', 'side'],
]);

// Sections whose lines are skipped entirely (header word → label shown to the user).
const IGNORED_SECTIONS = new Map([
  ['commander', 'Commander'], ['commanders', 'Commander'],
  ['companion', 'Companion'], ['companions', 'Companion'],
  ['maybeboard', 'Maybeboard'], ['maybe board', 'Maybeboard'], ['maybe', 'Maybeboard'],
  ['considering', 'Considering'],
  ['tokens', 'Tokens'], ['token', 'Tokens'],
  ['about', 'About'],
  ['metadata', 'Metadata'],
]);
// Metadata sections ("About" / "Name My deck") never contain cards: they always end at a blank line.
const METADATA_SECTIONS = new Set(['About', 'Metadata']);

// Card-type group headers some sites print ("Creatures (20)"): they never change the zone.
const CATEGORY_HEADERS = new Set([
  'creature', 'creatures', 'planeswalker', 'planeswalkers', 'battle', 'battles',
  'instant', 'instants', 'sorcery', 'sorceries', 'instants and sorceries', 'artifact', 'artifacts',
  'enchantment', 'enchantments', 'land', 'lands', 'spell', 'spells', 'noncreature spells',
  'other', 'others', 'other spells',
  'battaglie', 'istantanei', 'stregonerie', 'artefatti', 'incantesimi', 'terre', 'magie', 'altro', 'altre',
]);

// Zero-width space/joiners, word joiner and stray byte-order marks.
const INVISIBLE = /[\u{200B}-\u{200D}\u{2060}\u{FEFF}]/gu;
const LINE_BREAK = /\r\n|\r|\n|\u{2028}|\u{2029}/u;
const COMMENT = /^(?:\/\/|#)/;
// List bullets: "-", "•", "·", "*" followed by a space.
const BULLET = /^[-\u{2022}\xB7*]\s+/u;
const SB_PREFIX = /^sb\s*:\s*/i;
const SB_CARD_LINE = /^sb\s*:\s*\d/i;
const SIDE_BRACKET = /\[[^\]]*\bside ?board\b[^\]]*\]/i;
// "4 Name", "4x Name", "4 x Name", "4× Name" (but "4 Xenagos" keeps its X).
const QTY_LINE = /^(\d+)(?:[x\xD7]|\s+[x\xD7](?=\s))?\s+(\S.*)$/i;
const QTY_ONLY = /^\d+\s*[x\xD7]?$/i;

const MSG = {
  unrecognized: 'Formato non riconosciuto: ogni carta deve iniziare con la quantità (es. «4 Nome carta»).',
  missingName: 'Nome della carta mancante.',
  tooMany: (qty) => `Quantità ${qty} non valida: al massimo ${MAX_LINE_QTY} copie per riga.`,
  zero: 'Quantità 0: riga ignorata.',
  comment: 'Commento ignorato.',
  section: (label) => `Sezione "${label}" ignorata.`,
  maybe: 'Carta fuori dal mazzo (maybeboard): riga ignorata.',
  commander: 'Carta del commander: riga ignorata.',
};

function cleanLine(line) {
  return line.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

// Recognises section headers: "Deck", "SIDEBOARD:", "Sideboard (15)", "// Sideboard", "[Main]"...
function classifyHeader(text) {
  let s = text.toLowerCase().replace(/^(?:\/\/+|#+)\s*/, '');
  const bracket = /^\[\s*([^\]]*?)\s*\]$/.exec(s);
  if (bracket) s = bracket[1];
  s = s
    .replace(/\s*\(\s*\d+\s*(?:cards?|carte)?\s*\)\s*$/, '') // "(15)", "(15 cards)"
    .replace(/\s*:\s*(?:\d+\s*(?:cards?|carte)?\s*)?$/, '') // ":", ": 15", ": 15 cards"
    .replace(/\s+/g, ' ')
    .trim();
  if (ZONE_HEADERS.has(s)) return { kind: ZONE_HEADERS.get(s) };
  if (IGNORED_SECTIONS.has(s)) return { kind: 'ignore', label: IGNORED_SECTIONS.get(s) };
  if (CATEGORY_HEADERS.has(s)) return { kind: 'category' };
  return null;
}

// Strips everything that is not part of the card name and reads Archidekt-style [category] markers.
function cleanCardName(rest) {
  let marker = null;
  let s = rest
    .replace(/\^[^^]*\^/g, ' ') // Moxfield "^Have,#37d67a^"
    .replace(/\s\^.*$/, ' ') // unterminated "^tag"
    .replace(/(?:^|\s)#.*$/, ' ') // Moxfield "#tag #!global"
    .replace(/\|.*$/, ' ') // Forge "Name|SET|1"
    .replace(/\*[^*\s]{1,10}\*/g, ' '); // "*F*" foil, "*E*" etched
  s = s.replace(/\[([^\]]*)\]/g, (_, inner) => {
    if (/maybe|consider|\{nodeck\}/i.test(inner)) marker = 'maybe';
    else if (/\bcommander\b/i.test(inner)) {
      if (marker !== 'maybe') marker = 'commander';
    } else if (/\bside ?board\b/i.test(inner)) {
      if (!marker) marker = 'side';
    }
    return ' '; // "[DSK]", "[DSK:123]", "[Removal]"
  });
  s = s.replace(/\s+/g, ' ').trim();
  // Set / collector suffixes: "(DSK) 123", "(dsk) 123a", "(PLST) DSK-123", "(DSK)", "(foil)"...
  for (let i = 0; i < 3 && s; i += 1) {
    const stripped = s.replace(/\s*\(\s*[a-z0-9]{2,6}\s*\)(?:\s*\S+)?$/i, '').trim();
    if (stripped === s) break;
    s = stripped;
  }
  return { name: s, marker };
}

function parseCardLine(text) {
  let s = text.replace(BULLET, '');
  let side = false;
  const sb = SB_PREFIX.exec(s);
  if (sb) {
    side = true;
    s = s.slice(sb[0].length);
  }
  const m = QTY_LINE.exec(s);
  if (!m) return { kind: 'error', message: QTY_ONLY.test(s) ? MSG.missingName : MSG.unrecognized };
  const qty = Number.parseInt(m[1], 10);
  const { name, marker } = cleanCardName(m[2]);
  if (!name || !/[\p{L}\p{N}]/u.test(name)) return { kind: 'error', message: MSG.missingName };
  if (qty > MAX_LINE_QTY) return { kind: 'error', message: MSG.tooMany(m[1].replace(/^0+(?=\d)/, '')) };
  if (qty === 0) return { kind: 'ignore', message: MSG.zero };
  if (marker === 'maybe') return { kind: 'ignore', message: MSG.maybe };
  if (marker === 'commander') return { kind: 'ignore', message: MSG.commander };
  return { kind: 'card', qty, name, side: side || marker === 'side' };
}

/**
 * Parses a pasted decklist. Accepted, also mixed:
 * - Arena/Endstep: "Deck"/"Sideboard" headers, "4 Name (DSK) 123", "About"/"Name ..." block;
 * - Moxfield/MTGO plain text: "4 Name", sideboard after a blank line or a "SIDEBOARD:" header;
 * - "4x Name", "SB: 2 Name", foil/etched markers ("*F*", "*E*"), Moxfield tags ("#tag", "^tag^"),
 *   set/collector suffixes ("(DSK) 123", "[DSK]", "(dsk) 123a", "(PLST) DSK-123");
 * - comments ("//" or "#" at line start), headers in any case with optional ":" or count;
 * - "Commander", "Companion", "Maybeboard", "Considering", "Tokens", "About" sections (ignored):
 *   a section ends at the next header, or at a blank line for "About" or when the text has no
 *   main/side header.
 * Blank lines: only when the text has no explicit main/side marker (header, "SB:" prefix or
 * "[Sideboard]" category) nor card-type headers, the first blank line after at least one main card
 * starts the sideboard; every other blank line is ignored.
 * Quantity 0 goes to `ignored`; unreadable lines and quantities above 99 go to `errors`.
 * @param {string} text
 * @returns {ParsedDecklist}
 */
export function parseDecklist(text) {
  const source = String(text ?? '').replace(/^\u{FEFF}/u, ''); // UTF-8 byte-order mark
  const lines = source.split(LINE_BREAK).map(cleanLine);

  let explicitZones = false;
  let hasCategories = false;
  for (const t of lines) {
    if (!t) continue;
    const header = classifyHeader(t);
    if (header) {
      if (header.kind === 'main' || header.kind === 'side') explicitZones = true;
      else if (header.kind === 'category') hasCategories = true;
    } else if (!COMMENT.test(t) && (SB_CARD_LINE.test(t.replace(BULLET, '')) || SIDE_BRACKET.test(t))) {
      explicitZones = true;
    }
  }
  const blankStartsSideboard = !explicitZones && !hasCategories;

  const main = [];
  const side = [];
  const ignored = [];
  const errors = [];
  let zone = 'main';
  let section = null; // label of the ignored section being skipped
  let mainSeen = false;
  let switched = false;

  lines.forEach((t, index) => {
    const line = index + 1;
    if (!t) {
      if (section) {
        // An ignored section ends at the next header; metadata ("About"), and any section in a
        // text without zone headers, also end at the first blank line.
        if (!explicitZones || METADATA_SECTIONS.has(section)) section = null;
      } else if (blankStartsSideboard && !switched && zone === 'main' && mainSeen) {
        zone = 'side';
        switched = true;
      }
      return;
    }
    const header = classifyHeader(t);
    if (header) {
      if (header.kind === 'main' || header.kind === 'side') {
        zone = header.kind;
        section = null;
      } else if (header.kind === 'ignore') {
        section = header.label;
      }
      return;
    }
    if (section) {
      ignored.push({ line, text: t, message: MSG.section(section) });
      return;
    }
    if (COMMENT.test(t)) {
      ignored.push({ line, text: t, message: MSG.comment });
      return;
    }
    const parsed = parseCardLine(t);
    if (parsed.kind === 'error') {
      errors.push({ line, text: t, message: parsed.message });
    } else if (parsed.kind === 'ignore') {
      ignored.push({ line, text: t, message: parsed.message });
    } else if (parsed.side || zone === 'side') {
      side.push({ name: parsed.name, qty: parsed.qty, line });
    } else {
      main.push({ name: parsed.name, qty: parsed.qty, line });
      mainSeen = true;
    }
  });

  return { main, side, ignored, errors };
}

function positiveQty(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function compareByName(a, b) {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

function mergeEntries(entries) {
  const totals = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const qty = positiveQty(entry && entry.qty);
    if (!qty) continue;
    const name = String(entry.name);
    totals.set(name, (totals.get(name) || 0) + qty);
  }
  return [...totals].map(([name, qty]) => ({ name, qty })).sort(compareByName);
}

/**
 * Maps parsed entries to canonical pool names (a Room door name resolves to the full card), merges
 * duplicates per zone and sorts by name. Names that are not in the pool go to `unknown`
 * (in line order) and are not merged.
 * @param {{ main?: RawEntry[], side?: RawEntry[] }} parsed  Usually the parseDecklist() result.
 * @param {import('./cards.js').Pool} pool
 * @returns {{ main: CardEntry[], side: CardEntry[], unknown: UnknownEntry[] }}
 */
export function resolveDecklist(parsed, pool) {
  if (!pool || typeof pool.lookup !== 'function') {
    throw new TypeError('Elenco delle carte non disponibile.');
  }
  const resolved = { main: [], side: [] };
  const unknown = [];
  for (const zone of ['main', 'side']) {
    const entries = parsed && Array.isArray(parsed[zone]) ? parsed[zone] : [];
    for (const entry of entries) {
      const qty = positiveQty(entry && entry.qty);
      if (!qty) continue;
      const name = String(entry.name ?? '').trim();
      const card = pool.lookup(name);
      if (card) resolved[zone].push({ name: card.name, qty });
      else unknown.push({ name, qty, zone, line: Number.isInteger(entry.line) ? entry.line : null });
    }
  }
  const lineOf = (u) => (u.line === null ? Number.MAX_SAFE_INTEGER : u.line);
  unknown.sort((a, b) => lineOf(a) - lineOf(b));
  return { main: mergeEntries(resolved.main), side: mergeEntries(resolved.side), unknown };
}

/**
 * Plain-text export: "4 Name" lines, then a blank line and a "Sideboard" block when the sideboard
 * is not empty. Entries keep their order; entries without a positive quantity are skipped.
 * @param {{ main?: CardEntry[], side?: CardEntry[] }} list
 * @returns {string} e.g. "4 Name\n…\n\nSideboard\n2 Name\n"
 */
export function serializeDecklist(list) {
  const { main, side } = list || {};
  const toLines = (entries) => (Array.isArray(entries) ? entries : [])
    .filter((e) => e && positiveQty(e.qty))
    .map((e) => `${positiveQty(e.qty)} ${e.name}`);
  const mainLines = toLines(main);
  const sideLines = toLines(side);
  let text = mainLines.length > 0 ? `${mainLines.join('\n')}\n` : '';
  if (sideLines.length > 0) text += `${text ? '\n' : ''}Sideboard\n${sideLines.join('\n')}\n`;
  return text;
}

/**
 * Deterministic text used for fingerprints: entries merged by name and sorted with plain `<`.
 * @param {{ main?: CardEntry[], side?: CardEntry[] }} list
 * @returns {string} "MAIN\n4 Name\n…\nSIDE\n2 Name\n"
 */
export function canonicalText(list) {
  const { main, side } = list || {};
  const block = (entries) => mergeEntries(entries).map((e) => `${e.qty} ${e.name}\n`).join('');
  return `MAIN\n${block(main)}SIDE\n${block(side)}`;
}

/**
 * Total number of cards (sum of the positive quantities).
 * @param {Array<{ qty: number }>} entries
 * @returns {number}
 */
export function countCards(entries) {
  let total = 0;
  for (const entry of Array.isArray(entries) ? entries : []) total += positiveQty(entry && entry.qty);
  return total;
}

/**
 * True for a well-formed list entry: an object with a non-blank string `name` and a positive (safe) integer `qty`.
 * The app writes only such entries, but the security rules can check only that `main` and `side` are lists: the
 * store returns only these (api.getDecklist) and the helpers that run during render skip anything else.
 * @param {unknown} entry
 * @returns {boolean}
 */
export function isCardEntry(entry) {
  return (
    !!entry &&
    typeof entry === 'object' &&
    typeof entry.name === 'string' &&
    entry.name.trim() !== '' &&
    Number.isSafeInteger(entry.qty) &&
    entry.qty > 0
  );
}

/**
 * The entries of a list zone that pass isCardEntry, in their order ([] when `entries` is not an array).
 * @param {unknown} entries
 * @returns {CardEntry[]}
 */
export function cardEntries(entries) {
  return Array.isArray(entries) ? entries.filter(isCardEntry) : [];
}
