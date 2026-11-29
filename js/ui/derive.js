// Turns the raw league snapshot from api.watchLeague into the `ctx` object every league view receives
// (via useLeague()). Keep it cheap: it runs on every snapshot.
import { computeSeason } from '../logic/season.js';
import { effectiveVersion, isRevealed } from '../logic/phases.js';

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
    season = computeSeason({ settings, participants, decks, gps });
  } catch (err) {
    seasonError = err;
    console.error('computeSeason failed', err);
  }

  const nameOf = (pid) => participantsById[pid]?.displayName ?? 'Partecipante rimosso';
  const deckName = (deckId) => decksById[deckId]?.name || 'Mazzo senza nome';
  const ownerOfDeck = (deckId) => decksById[deckId]?.ownerId ?? null;
  const hasList = (deckId, gpNumber) => {
    const d = decksById[deckId];
    return !!d && effectiveVersion(d, gpNumber) != null;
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
