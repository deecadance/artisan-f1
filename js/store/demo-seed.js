// Demo league for demo mode: six demo players who all joined, the constructors Anna, Bruno, Carla and Dario (two
// legal decks each, built deterministically from the card pool) and the pilots Elena and Fabio; GP 1 lists
// submitted and revealed. Stage 'midseason' also plays GP 1 to completion (draft, Swiss rounds with results
// reported and confirmed by both players, one forfeit), so GP 2 is open.
// Everything goes through the domain API, acting as each player with the DemoAuth helpers.

import { cardCategory, loadPool } from '../logic/cards.js';
import { serializeDecklist } from '../logic/decklist.js';
import { validateDeck } from '../logic/validate.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../logic/settings.js';

/** Names of the demo players: the four constructors, then the two pilot-only players. */
export const DEMO_PLAYERS = Object.freeze(['Anna', 'Bruno', 'Carla', 'Dario', 'Elena', 'Fabio']);

/** The demo players who are constructors (each one builds two decks). */
export const DEMO_CONSTRUCTORS = Object.freeze(['Anna', 'Bruno', 'Carla', 'Dario']);

/** Colour pair of each demo deck (two decks per constructor, in DEMO_CONSTRUCTORS order). */
export const DEMO_COLOR_PAIRS = Object.freeze(['WU', 'UB', 'BR', 'RG', 'GW', 'WB', 'UR', 'BG']);

/** Names of the demo decks, parallel to DEMO_COLOR_PAIRS. */
export const DEMO_DECK_NAMES = Object.freeze([
  'Alba Polare',
  'Abisso Blu',
  'Brace Nera',
  'Giungla Rovente',
  'Prato Sacro',
  'Eclissi',
  'Tempesta Rossa',
  'Palude Verde',
]);

const BASIC_BY_COLOR = Object.freeze({ W: 'Plains', U: 'Island', B: 'Swamp', R: 'Mountain', G: 'Forest' });
const BASIC_LANDS = 17;
const SIDEBOARD_SIZES = Object.freeze([15, 8, 12, 0, 15, 10, 6, 14]);
/** Who wins the demo GP 1 matches, strongest first. */
export const DEMO_STRENGTH = Object.freeze(['Carla', 'Elena', 'Anna', 'Fabio', 'Dario', 'Bruno']);
/** The demo pilot absent in the last round of GP 1 (stage 'midseason'): that match is a forfeit. */
export const DEMO_ABSENT = 'Fabio';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 32-bit FNV-1a hash: a deterministic, well-mixed order for the pool's cards.
 * @param {string} text
 * @returns {number}
 */
function hashString(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * One demo deck: 17 basic lands split between the two colours, then non-land commons/uncommons whose colours
 * are within the pair (mono-coloured or exactly the pair) up to the minimum main deck size, 2 to 4 copies
 * each, plus a sideboard of other cards of the same colours.
 * @param {object} pool
 * @param {object[]} cards pool.all()
 * @param {string} pair e.g. 'WU'
 * @param {number} sideSize
 * @param {object} settings normalized settings
 * @returns {{ colors: string, main: object[], side: object[], text: string }}
 */
function buildDeck(pool, cards, pair, sideSize, settings) {
  const colors = [...'WUBRG'].filter((c) => pair.includes(c)).join('');
  const firstBasic = pool.lookup(BASIC_BY_COLOR[pair[0]]);
  const secondBasic = pool.lookup(BASIC_BY_COLOR[pair[1]]);
  if (!firstBasic || !secondBasic || !firstBasic.basic || !secondBasic.basic) {
    throw new Error('Le terre base non sono nel pool di carte: impossibile preparare i mazzi di esempio.');
  }
  const firstLands = Math.ceil(BASIC_LANDS / 2);
  const main = [
    { name: firstBasic.name, qty: firstLands },
    { name: secondBasic.name, qty: BASIC_LANDS - firstLands },
  ];
  const allowed = new Set([pair[0], pair[1], colors]);
  const candidates = cards
    .filter(
      (c) =>
        !c.basic &&
        !c.anyNumber &&
        (c.rarity === 'common' || c.rarity === 'uncommon') &&
        cardCategory(c) !== 'land' &&
        allowed.has(c.colors) &&
        !c.name.includes('//') &&
        c.cmc >= 1 &&
        c.cmc <= 6
    )
    .map((card) => ({ card, key: hashString(`${pair}|${card.name}`) }))
    .sort((a, b) => a.key - b.key || byName(a.card, b.card));

  const maxCopies = Math.max(1, settings.maxCopies);
  const spells = Math.max(0, settings.minMain - BASIC_LANDS);
  const used = new Set();
  let count = 0;
  for (const { card, key } of candidates) {
    if (count >= spells) break;
    const qty = Math.min(spells - count, 2 + (key % 3), maxCopies);
    main.push({ name: card.name, qty });
    used.add(card.name);
    count += qty;
  }
  const side = [];
  const target = Math.min(sideSize, settings.maxSide);
  let sideCount = 0;
  for (const { card, key } of candidates) {
    if (sideCount >= target) break;
    if (used.has(card.name)) continue;
    const qty = Math.min(target - sideCount, 1 + (key % 3), maxCopies);
    side.push({ name: card.name, qty });
    sideCount += qty;
  }
  const list = { main: main.sort(byName), side: side.sort(byName) };
  const validation = validateDeck(list, pool, settings);
  if (count < spells || !validation.ok) {
    const reasons = validation.errors.map((e) => e.message).join(' ') || 'carte insufficienti nel pool.';
    throw new Error(`Impossibile preparare il mazzo di esempio ${colors}: ${reasons}`);
  }
  return { colors, main: list.main, side: list.side, text: serializeDecklist(list) };
}

/**
 * The eight demo decks (DEMO_COLOR_PAIRS order), built deterministically from the pool: the same pool always
 * gives the same lists. Every deck passes validateDeck with the given settings.
 * @param {object} pool a Pool from createPool/loadPool
 * @param {object} [settings] league settings (defaults: the rulebook's)
 * @returns {{ name: string, colors: string, main: { name: string, qty: number }[],
 *   side: { name: string, qty: number }[], text: string }[]}
 * @throws {Error} (Italian) when the pool cannot provide legal decks
 */
export function buildDemoDecklists(pool, settings = DEFAULT_SETTINGS) {
  if (!pool || typeof pool.all !== 'function' || typeof pool.lookup !== 'function') {
    throw new TypeError('Pool di carte non valido: impossibile preparare i mazzi di esempio.');
  }
  const cfg = normalizeSettings(settings);
  const cards = pool.all();
  return DEMO_COLOR_PAIRS.map((pair, i) => ({
    name: DEMO_DECK_NAMES[i],
    ...buildDeck(pool, cards, pair, SIDEBOARD_SIZES[i], cfg),
  }));
}

/**
 * 'YYYY-MM-DDTHH:00' in local time (GP dates are free local date-times).
 * @param {number} ms
 * @param {number} hour
 * @returns {string}
 */
function localDateTime(ms, hour) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:00`;
}

/**
 * The demo users of DEMO_PLAYERS: the signed-in user when they have one of those names, else an existing demo
 * user with that name, else a new one.
 * @param {object} auth DemoAuth
 * @param {{ uid: string, displayName: string } | null} original
 * @returns {{ uid: string, displayName: string }[]}
 */
function ensurePlayers(auth, original) {
  const existing = auth.demoUsers();
  return DEMO_PLAYERS.map((name) => {
    if (original && original.displayName === name) return { uid: original.uid, displayName: name };
    const found = existing.find((u) => u.displayName === name);
    if (found) return { uid: found.uid, displayName: found.displayName };
    const created = auth.demoCreateUser(name);
    return { uid: created.uid, displayName: created.displayName };
  });
}

/**
 * Plays GP 1: the draft in the rulebook order (dice; the organizer picks for everybody the first deck still free of
 * `deckIds`), then the Swiss rounds of the default settings, every result reported by both players
 * (deterministic: the stronger demo player of DEMO_STRENGTH wins, alternately 2-0 and 2-1), except the last-round
 * match of DEMO_ABSENT, a forfeit recorded by the organizer; GP completed.
 */
async function playFirstGp({ api, auth, lid, players, organizer, deckIds }) {
  auth.demoSwitch(organizer.uid);
  const { order } = await api.startDraft(lid, 1);
  const picked = new Set();
  for (const pid of order) {
    const deckId = deckIds.find((id) => !picked.has(id));
    await api.makePick(lid, 1, deckId, { pid });
    picked.add(deckId);
  }
  const uidOf = (name) => players.find((p) => p.displayName === name).uid;
  const rank = new Map(DEMO_STRENGTH.map((name, position) => [uidOf(name), position]));
  const absent = uidOf(DEMO_ABSENT);
  const rounds = DEFAULT_SETTINGS.roundsPerGp;
  let played = 0;
  for (let r = 1; r <= rounds; r += 1) {
    auth.demoSwitch(organizer.uid);
    const { matches } = r === 1 ? await api.startRace(lid, 1) : await api.pairNextRound(lid, 1);
    const forfeited = r === rounds ? matches.find((m) => m.p1 === absent || m.p2 === absent) || null : null;
    for (const match of matches) {
      if (match === forfeited) continue;
      const close = played % 2 === 1;
      played += 1;
      const score = rank.get(match.p1) < rank.get(match.p2) ? { g1: 2, g2: close ? 1 : 0 } : { g1: close ? 1 : 0, g2: 2 };
      for (const pid of [match.p1, match.p2]) {
        auth.demoSwitch(pid);
        await api.reportResult(lid, match.id, score);
      }
    }
    auth.demoSwitch(organizer.uid);
    if (forfeited) await api.setForfeit(lid, forfeited.id, [absent]);
  }
  await api.completeGp(lid, 1);
}

/**
 * Creates a ready-made demo league through the API and returns its id.
 * - Demo users Anna, Bruno, Carla, Dario, Elena and Fabio are reused or created; the first four join as
 *   constructors, Elena and Fabio as pilots only: six pilots.
 * - The organizer is the signed-in user (who also plays when they are one of the six), or Anna.
 * - Every constructor saves two legal decks (buildDemoDecklists) and their GP 1 lists; the lists are revealed
 *   (revealAt one minute in the past by the API clock); GP 1 stays in development.
 * - stage 'midseason' also plays GP 1 to completion (a mix of 2-0 and 2-1 results and one forfeit), so GP 2 is
 *   open.
 * At the end the originally signed-in user (or Anna if nobody was) is signed in again.
 * Also accepts the positional form seedDemoLeague(api, auth, { pool, stage }).
 * @param {{ api: object, auth: object, pool?: object, stage?: 'start'|'midseason' }} args
 * @returns {Promise<string>} the league id
 * @throws {Error} (Italian) outside demo mode or for an unknown stage
 */
export async function seedDemoLeague(args, legacyAuth, legacyOptions) {
  const positional = !!args && typeof args.createLeague === 'function';
  const { api, auth, pool: givenPool, stage = 'start' } = positional
    ? { api: args, auth: legacyAuth, ...(legacyOptions || {}) }
    : args || {};
  if (!api || !auth) throw new TypeError('seedDemoLeague richiede api e auth.');
  if (stage !== 'start' && stage !== 'midseason') {
    const err = new Error('Fase del campionato di esempio non valida: usa "start" oppure "midseason".');
    err.code = 'invalid-argument';
    throw err;
  }
  if (typeof auth.demoUsers !== 'function' || typeof auth.demoCreateUser !== 'function' || typeof auth.demoSwitch !== 'function') {
    const err = new Error('Il campionato di esempio si può creare solo in modalità demo.');
    err.code = 'failed-precondition';
    throw err;
  }
  const pool = givenPool || (await loadPool(DEFAULT_SETTINGS.sets));
  const decks = buildDemoDecklists(pool, DEFAULT_SETTINGS); // before any write: fails early on a bad pool

  const original = auth.current();
  let players = [];
  try {
    players = ensurePlayers(auth, original); // creating a demo user also signs it in
    const organizer = original || players[0];
    const organizerPlays = players.some((p) => p.uid === organizer.uid);
    const builds = (player) => DEMO_CONSTRUCTORS.includes(player.displayName);
    auth.demoSwitch(organizer.uid);
    const lid = await api.createLeague({
      name: stage === 'midseason' ? 'Campionato di esempio (dopo il GP 1)' : 'Campionato di esempio',
      settings: DEFAULT_SETTINGS,
      organizerPlays,
      isConstructor: organizerPlays && builds(organizer),
      displayName: organizerPlays ? organizer.displayName : undefined,
    });
    const code = await api.getInviteCode(lid);
    for (const player of players) {
      if (player.uid === organizer.uid) continue;
      auth.demoSwitch(player.uid);
      await api.joinLeague(lid, code, { displayName: player.displayName, isConstructor: builds(player) });
    }
    const deckIds = [];
    for (const player of players.filter(builds)) {
      const i = DEMO_CONSTRUCTORS.indexOf(player.displayName);
      auth.demoSwitch(player.uid);
      for (const slot of [1, 2]) {
        const deck = decks[i * 2 + slot - 1];
        const deckId = await api.saveDeckMeta(lid, { ownerId: player.uid, slot, name: deck.name });
        await api.saveDecklist(lid, { deckId, text: deck.text });
        deckIds.push(deckId);
      }
    }
    auth.demoSwitch(organizer.uid);
    const t = typeof api.now === 'function' ? api.now() : Date.now();
    await api.setGpSchedule(lid, 1, {
      date: localDateTime(stage === 'midseason' ? t : t + 3 * DAY_MS, 21),
      revealAt: t - 60 * 1000,
    });
    if (stage === 'midseason') {
      await playFirstGp({ api, auth, lid, players, organizer, deckIds });
      await api.setGpSchedule(lid, 2, { date: localDateTime(t + 7 * DAY_MS, 21) });
    }
    return lid;
  } finally {
    const back = original || players[0];
    if (back) auth.demoSwitch(back.uid);
  }
}
