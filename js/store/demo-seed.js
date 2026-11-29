// Demo league for demo mode: four demo players (Anna, Bruno, Carla, Dario) who all joined, eight legal decks
// built deterministically from the card pool, GP 1 lists submitted and revealed. Stage 'midseason' also plays
// GP 1 to completion (dice draft, picks, results reported and confirmed by both players), so GP 2 is open.
// Everything goes through the domain API, acting as each player with the DemoAuth helpers.

import { cardCategory, loadPool } from '../logic/cards.js';
import { serializeDecklist } from '../logic/decklist.js';
import { validateDeck } from '../logic/validate.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../logic/settings.js';
import { rollDiceOrder } from '../logic/draft.js';

/** Names of the demo players, in seating order (each one builds two decks). */
export const DEMO_PLAYERS = Object.freeze(['Anna', 'Bruno', 'Carla', 'Dario']);

/** Colour pair of each demo deck (two decks per player, in DEMO_PLAYERS order). */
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
// Who wins the demo GP 1 matches: index into DEMO_PLAYERS, strongest first (Carla, Anna, Dario, Bruno).
const DEMO_STRENGTH = Object.freeze([2, 0, 3, 1]);
const DICE_SEED = 20251129;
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

/**
 * Deterministic float generator in [0, 1) (mulberry32), for reproducible demo dice.
 * @param {number} seed
 * @returns {() => number}
 */
function seededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
 * The demo users Anna..Dario: the signed-in user when they have one of those names, else an existing demo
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
 * Plays GP 1: dice draft, every pilot picks a deck (preferably not their own), race, results reported by
 * both players (deterministic: the stronger demo player wins, alternately 2-0 and 2-1), GP completed.
 */
async function playFirstGp({ api, auth, lid, players, organizer }) {
  auth.demoSwitch(organizer.uid);
  const pids = players.map((p) => p.uid);
  const { order, dice } = rollDiceOrder(pids, seededRng(DICE_SEED));
  await api.startDraft(lid, 1, { order, dice, method: 'dice' });

  const deckIds = players.flatMap((p) => [`${p.uid}_1`, `${p.uid}_2`]);
  const taken = new Set();
  for (const [turn, pid] of order.entries()) {
    const start = (turn * 3 + 1) % deckIds.length;
    const rotated = [...deckIds.slice(start), ...deckIds.slice(0, start)];
    const choice =
      rotated.find((id) => !taken.has(id) && !id.startsWith(`${pid}_`)) || rotated.find((id) => !taken.has(id));
    auth.demoSwitch(pid);
    await api.makePick(lid, 1, choice);
    taken.add(choice);
  }

  auth.demoSwitch(organizer.uid);
  const matches = await api.startRace(lid, 1);
  const rank = new Map(DEMO_STRENGTH.map((index, position) => [players[index].uid, position]));
  for (const [i, match] of matches.entries()) {
    const close = i % 2 === 1;
    const score = rank.get(match.p1) < rank.get(match.p2) ? { g1: 2, g2: close ? 1 : 0 } : { g1: close ? 1 : 0, g2: 2 };
    for (const pid of [match.p1, match.p2]) {
      auth.demoSwitch(pid);
      await api.reportResult(lid, match.id, score);
    }
  }
  auth.demoSwitch(organizer.uid);
  await api.completeGp(lid, 1);
}

/**
 * Creates a ready-made demo league through the API and returns its id.
 * - Demo users Anna, Bruno, Carla and Dario are reused or created; all four join as constructors.
 * - The organizer is the signed-in user (who also plays when they are one of the four), or Anna.
 * - Every player saves two legal decks (buildDemoDecklists) and their GP 1 lists; the lists are revealed
 *   (revealAt one minute in the past by the API clock) and GP 1 stays in development.
 * - stage 'midseason' also plays GP 1 to completion, so GP 2 is open.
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
    auth.demoSwitch(organizer.uid);
    const lid = await api.createLeague({
      name: stage === 'midseason' ? 'Campionato di esempio (dopo il GP 1)' : 'Campionato di esempio',
      settings: DEFAULT_SETTINGS,
      organizerPlays,
      isConstructor: true,
      displayName: organizerPlays ? organizer.displayName : undefined,
    });
    const code = await api.getInviteCode(lid);
    for (const player of players) {
      if (player.uid === organizer.uid) continue;
      auth.demoSwitch(player.uid);
      await api.joinLeague(lid, code, { displayName: player.displayName, isConstructor: true });
    }
    for (const [i, player] of players.entries()) {
      auth.demoSwitch(player.uid);
      for (const slot of [1, 2]) {
        const deck = decks[i * 2 + slot - 1];
        const deckId = await api.saveDeckMeta(lid, { ownerId: player.uid, slot, name: deck.name });
        await api.saveDecklist(lid, { deckId, text: deck.text });
      }
    }
    auth.demoSwitch(organizer.uid);
    const t = typeof api.now === 'function' ? api.now() : Date.now();
    await api.setGpSchedule(lid, 1, {
      date: localDateTime(stage === 'midseason' ? t : t + 3 * DAY_MS, 21),
      revealAt: t - 60 * 1000,
    });
    if (stage === 'midseason') {
      await playFirstGp({ api, auth, lid, players, organizer });
      await api.setGpSchedule(lid, 2, { date: localDateTime(t + 7 * DAY_MS, 21) });
    }
    return lid;
  } finally {
    const back = original || players[0];
    if (back) auth.demoSwitch(back.uid);
  }
}
