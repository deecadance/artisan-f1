// Turns the raw league snapshot from api.watchLeague into the `ctx` object every league view receives
// (via useLeague()). Keep it cheap: it runs on every snapshot.
import { computeSeasonStandings } from '../logic/scoring.js';
import { deckByPilotFromPicks } from '../logic/draft.js';
import { effectiveVersion, isRevealed } from '../logic/phases.js';
import { joinNames } from './format.js';

/** Team colours assigned to participants in join order. */
export const TEAM_COLORS = ['#d7141a', '#1e5bc6', '#f28c00', '#109b5a', '#8e44ad', '#00a0a8', '#c2185b', '#7a7a86', '#b8860b', '#3f51b5'];

/**
 * @param {{ league, participants, decks, gps, matches }} data snapshot from api.watchLeague
 * @param {{ uid: string } | null} user signed-in user
 * @param {number} now
 * @returns {object} ctx — documented field by field below
 */
export function deriveLeague(data, user, now = Date.now()) {
  const { league } = data;
  const participantsRaw = data.participants || [];
  const gps = [...(data.gps || [])].sort((a, b) => a.number - b.number);
  const matches = data.matches || [];
  const settings = league.settings;

  const participants = [...participantsRaw].sort(
    (a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || String(a.displayName).localeCompare(String(b.displayName), 'it')
  );
  const participantsById = Object.fromEntries(participants.map((p) => [p.id, p]));
  const orderIndex = Object.fromEntries(participants.map((p, i) => [p.id, i]));
  const decks = [...(data.decks || [])].sort(
    (a, b) => (orderIndex[a.ownerId] ?? 999) - (orderIndex[b.ownerId] ?? 999) || String(a.ownerId).localeCompare(String(b.ownerId)) || a.slot - b.slot
  );
  const colorById = Object.fromEntries(participants.map((p, i) => [p.id, TEAM_COLORS[i % TEAM_COLORS.length]]));

  const uid = user?.uid ?? null;
  const me = uid ? participantsById[uid] ?? null : null;
  const isAdmin = !!uid && (league.adminUids || []).includes(uid);
  const isOwner = !!uid && league.ownerUid === uid;

  const decksById = Object.fromEntries(decks.map((d) => [d.id, d]));
  const decksByOwner = {};
  for (const d of decks) (decksByOwner[d.ownerId] ||= []).push(d);
  for (const list of Object.values(decksByOwner)) list.sort((a, b) => a.slot - b.slot);

  const gpByNumber = Object.fromEntries(gps.map((g) => [g.number, g]));
  const currentGp = gpByNumber[league.currentGp] ?? null;

  const matchesByGp = {};
  for (const m of matches) (matchesByGp[m.gp] ||= []).push(m);
  for (const list of Object.values(matchesByGp)) {
    list.sort((a, b) => a.round - b.round || String(a.table).localeCompare(String(b.table)));
  }

  let season = null;
  let seasonError = null;
  try {
    season = computeSeasonStandings({ settings, participants, decks, gps });
  } catch (err) {
    seasonError = err;
    console.error('computeSeasonStandings failed', err);
  }

  const nameOf = (pid) => participantsById[pid]?.displayName ?? 'Partecipante rimosso';
  const deckName = (deckId) => decksById[deckId]?.name || 'Mazzo senza nome';
  const ownerOfDeck = (deckId) => decksById[deckId]?.ownerId ?? null;
  const hasList = (deckId, gpNumber) => {
    const d = decksById[deckId];
    return !!d && effectiveVersion(d, gpNumber) != null;
  };
  // Once the race of a GP has started its pilots and decks are frozen on the GP; during the draft they are the draft
  // order and the picks so far; before the draft nobody races yet.
  const raceStarted = (gp) => !!gp && (gp.status === 'racing' || gp.status === 'completed');
  const pilotsOf = (n) => {
    const gp = gpByNumber[n];
    if (raceStarted(gp) && Array.isArray(gp.pilots) && gp.pilots.length) return gp.pilots;
    return gp && gp.status === 'draft' && Array.isArray(gp.draftOrder) ? gp.draftOrder : [];
  };
  const deckByPilotOf = (n) => {
    const gp = gpByNumber[n];
    if (raceStarted(gp) && gp.deckByPilot && Object.keys(gp.deckByPilot).length) return gp.deckByPilot;
    return gp && gp.status === 'draft' ? deckByPilotFromPicks(gp.picks) : {};
  };
  const deckOf = (n, pid) => {
    const id = deckByPilotOf(n)[pid];
    return typeof id === 'string' ? id : null;
  };
  const pilotOfDeck = (n, deckId) => {
    const byPilot = deckByPilotOf(n);
    return Object.keys(byPilot).find((pid) => byPilot[pid] === deckId) || null;
  };

  return {
    lid: league.id,
    league,
    settings,
    now,
    // people
    participants, // sorted by join order
    participantsById,
    colorById, // pid → team colour
    constructors: participants.filter((p) => p.isConstructor),
    uid, // signed-in uid or null
    me, // my participant doc or null
    myPid: me?.id ?? null,
    isAdmin,
    isOwner,
    isMember: !!me,
    // decks
    decks,
    decksById,
    decksByOwner, // pid → decks sorted by slot
    myDecks: me ? decksByOwner[me.id] || [] : [],
    // grand prix
    gps, // sorted by number
    gpByNumber,
    currentGp, // gp doc of league.currentGp
    matches,
    matchesByGp, // gp number → matches sorted by round/table
    // standings
    season,
    seasonError,
    // helpers
    nameOf,
    deckName,
    ownerOfDeck,
    hasList, // (deckId, gpNumber) → a list exists for that GP
    isRevealed: (gp) => !!gp && isRevealed(gp, now),
    pilotsOf, // (n) → pilots of GP n (frozen on the GP once racing, the draft order during the draft, else [])
    deckByPilotOf, // (n) → { [pid]: deckId } of GP n
    deckOf, // (n, pid) → deck driven by pid in GP n, or null
    pilotOfDeck, // (n, deckId) → pilot driving the deck in GP n, or null
  };
}

/**
 * Progress of the lists of GP `n`, counted the same way on every page.
 * - GP 1 (`first`): lists delivered out of the decks expected: the active decks, plus the slots that active
 *   constructors have not created yet (a withdrawn deck frees its slot).
 * - Later GPs: decks really updated for this GP out of the active decks that race with a list. A version with 0
 *   changes (for example only a new Moxfield link) is not an update; a forced late deck (changes null) is.
 * @param {object} ctx derived league context
 * @param {number} n GP number
 * @returns {{ first: boolean, done: number, expected: number }}
 */
export function listProgress(ctx, n) {
  const key = String(n);
  const subOf = (d) => (d.submissions ? d.submissions[key] : null) || null;
  const active = ctx.decks.filter((d) => d.active !== false);
  if (Number(n) === 1) {
    const builders = ctx.constructors.filter((p) => p.active !== false);
    const builderIds = new Set(builders.map((p) => p.id));
    const withdrawn = ctx.decks.filter((d) => d.active === false && builderIds.has(d.ownerId)).length;
    const expected = Math.max(active.length, builders.length * ctx.settings.decksPerConstructor - withdrawn);
    return { first: true, done: active.filter((d) => subOf(d)).length, expected };
  }
  const racing = active.filter((d) => effectiveVersion(d, n) !== null);
  const done = racing.filter((d) => {
    const sub = subOf(d);
    return !!sub && sub.changes !== 0;
  }).length;
  return { first: false, done, expected: racing.length };
}

/**
 * The active constructors with fewer than settings.decksPerConstructor decks in the race (not withdrawn):
 * `[{ pid, decks }]`, in join order.
 * @param {object} ctx derived league context
 * @returns {{ pid: string, decks: object[] }[]}
 */
export function incompleteTeams(ctx) {
  const k = ctx.settings.decksPerConstructor;
  return ctx.constructors
    .filter((p) => p.active !== false)
    .map((p) => ({ pid: p.id, decks: (ctx.decksByOwner[p.id] || []).filter((d) => d.active !== false) }))
    .filter((t) => t.decks.length < k);
}

/**
 * What the publication of the GP 1 lists closes, for the organizer's warnings (REGOLAMENTO «Ruoli» and «Mazzi
 * consegnati in ritardo»): afterwards nobody joins as a constructor (api.joinLeague stores newcomers as
 * pilot-only), constructors no longer create their own decks (only an organizer does) and nobody can be made a
 * constructor. Null when GP 1 is not the GP being prepared (in development, league active).
 * - `revealAt`: the GP 1 publication time (ms) or null; `revealed`: the GP 1 lists are public now;
 * - `incomplete`: incompleteTeams(ctx), `missing`: the same as text («Carla ne ha 0 di 2 e Dario ne ha 1 di 2», ''
 *   when none);
 * - `text`: «Dopo la pubblicazione delle liste del GP 1 nessuno può più iscriversi come costruttore …», followed by
 *   «Mancano ancora dei mazzi: …» when some are missing.
 * @param {object} ctx derived league context
 * @returns {{ revealAt: number | null, revealed: boolean, incomplete: object[], missing: string, text: string } | null}
 */
export function gp1RevealLocks(ctx) {
  const gp1 = ctx.gpByNumber[1];
  if (!gp1 || gp1.status !== 'development' || Number(ctx.league.currentGp) !== 1 || ctx.league.status !== 'active') return null;
  const k = ctx.settings.decksPerConstructor;
  const incomplete = incompleteTeams(ctx);
  const missing = joinNames(incomplete.map((t) => `${ctx.nameOf(t.pid)} ne ha ${t.decks.length} di ${k}`));
  const text =
    'Dopo la pubblicazione delle liste del GP 1 nessuno può più iscriversi come costruttore (chi entra partecipa come solo pilota), ' +
    'i costruttori non possono più creare da soli i loro mazzi (può farlo solo un organizzatore) e da Gestione nessuno può più ' +
    `diventare costruttore.${missing ? ` Mancano ancora dei mazzi: ${missing}.` : ''}`;
  return {
    revealAt: typeof gp1.revealAt === 'number' && Number.isFinite(gp1.revealAt) ? gp1.revealAt : null,
    revealed: isRevealed(gp1, ctx.now),
    incomplete,
    missing,
    text,
  };
}

/**
 * The Swiss rounds of GP `n` paired so far: `[{ round, matches, byes }]` from the match documents and `gp.byes`
 * (`byes` = the pilot resting in that round, [] or one pid). [] before the race.
 * @param {object} ctx derived league context
 * @param {number} n GP number
 * @returns {{ round: number, matches: object[], byes: string[] }[]}
 */
export function gpRounds(ctx, n) {
  const matches = ctx.matchesByGp[n] || [];
  const gp = ctx.gpByNumber[n];
  const byes = gp && gp.byes && typeof gp.byes === 'object' ? gp.byes : {};
  const numbers = new Set(matches.map((m) => Number(m.round)).filter((r) => Number.isInteger(r)));
  for (const key of Object.keys(byes)) if (Number.isInteger(Number(key))) numbers.add(Number(key));
  return [...numbers]
    .sort((a, b) => a - b)
    .map((round) => ({
      round,
      matches: matches.filter((m) => Number(m.round) === round),
      byes: typeof byes[String(round)] === 'string' ? [byes[String(round)]] : [],
    }));
}

/**
 * The opponents of a pilot in GP `n`, round by round: `[{ round, match, opponent, deckId, oppDeckId, bye }]`
 * (`match` = the match document; `bye` = the pilot rests).
 * @param {object} ctx derived league context
 * @param {number} n GP number
 * @param {string} pid
 * @returns {object[]}
 */
export function pilotRounds(ctx, n, pid) {
  const out = [];
  for (const r of gpRounds(ctx, n)) {
    const match = r.matches.find((m) => m.p1 === pid || m.p2 === pid) || null;
    if (match) {
      const opponent = match.p1 === pid ? match.p2 : match.p1;
      out.push({ round: r.round, match, opponent, deckId: ctx.deckOf(n, pid), oppDeckId: ctx.deckOf(n, opponent), bye: false });
    } else if (r.byes.includes(pid)) {
      out.push({ round: r.round, match: null, opponent: null, deckId: ctx.deckOf(n, pid), oppDeckId: null, bye: true });
    }
  }
  return out;
}
