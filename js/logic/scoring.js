// Match points: the results of a GP evening and the season championships (drivers, constructors, decks).
// Pure module: no DOM, no network, no clock, inputs are never mutated.
//
// Rules (REGOLAMENTO.md "Punti", "Assenze", "Spareggi", "Fair play e conflitti d'interesse" and "Interpretazioni
// adottate dall'app"):
// - match points by result: won 2-0, won 2-1, lost 1-2, lost 0-2 → settings.matchPoints (default 3, 2, 1, 0);
// - a forfeit ("sconfitta a tavolino") counts as 2-0 for the present opponent and 0-2 for the absent pilot; a double
//   forfeit is a 0-2 loss for both; a bye (gp.byes) counts as a 2-0 win for the pilot and the deck they drive;
// - drivers' championship: the pilot's match points; constructors' championship: the match points of the team's
//   decks, whoever drove them (a pilot driving a deck of their own team scores in both);
// - GP winner: most points that evening, then the better game difference that evening; still tied → shared.
//   Constructors: the team whose decks made the most points that evening, same ties;
// - season: points → GP wins → match wins → game difference → shared position (constructors: the match wins and
//   game difference of their decks);
// - fair-play penalty on a participant in GP n: 0 points in GP n in both championships (their decks give them 0
//   constructor points that GP) and GP n does not count for their GP wins; everybody else keeps their own points
//   (the owner of the deck a penalized pilot drove keeps the deck's points). Match wins and games still count.

import { forfeitOf, isValidScore } from './results.js';
import { DEFAULT_SETTINGS, normalizeMatchPoints, normalizeSettings } from './settings.js';

/** Points of a match won 2-0, won 2-1, lost 1-2, lost 0-2 (frozen). */
export const DEFAULT_MATCH_POINTS = DEFAULT_SETTINGS.matchPoints;

/**
 * Owner pid from a deck id `${ownerId}_${slot}` (owner ids may contain '_', e.g. 'm_abc').
 * @param {unknown} deckId
 * @returns {string | null}
 */
function ownerFromDeckId(deckId) {
  if (typeof deckId !== 'string') return null;
  const cut = deckId.lastIndexOf('_');
  return cut > 0 ? deckId.slice(0, cut) : null;
}

/**
 * Unique non-empty string ids in their first-seen order.
 * @param {unknown} list
 * @returns {string[]}
 */
function uniqueIds(list) {
  const out = [];
  for (const id of Array.isArray(list) ? list : []) {
    if (typeof id === 'string' && id !== '' && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toCount(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) ? n : 0;
}

/**
 * Sorts entries with `compare` (stable on input order) and assigns `position` / `tied` (equal entries share the
 * best position; the next one skips, e.g. 1, 1, 3).
 * @template T
 * @param {T[]} entries
 * @param {(a: T, b: T) => number} compare
 * @returns {T[]}
 */
function rank(entries, compare) {
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((x, y) => compare(x.entry, y.entry) || x.index - y.index)
    .map((x) => x.entry);
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && compare(sorted[i], sorted[j]) === 0) j += 1;
    for (let k = i; k < j; k += 1) {
      sorted[k].position = i + 1;
      sorted[k].tied = j - i > 1;
    }
    i = j;
  }
  return sorted;
}

// ---------------------------------------------------------------------------------------------- one match

/**
 * The result of a match for one of its players, or null when the match has no result yet (pending, disputed or no
 * valid score) or `pid` does not play it. Uses only g1/g2, forfeit and status. A forfeit is 2-0 for the present
 * player and 0-2 for the absent one (`forfeit: true`); both absent → 0-2 for both. `played` is false for forfeits.
 * @param {Object | null | undefined} match
 * @param {string} pid
 * @returns {{ played: boolean, win: boolean, gamesFor: number, gamesAgainst: number, forfeit: boolean } | null}
 */
export function matchOutcome(match, pid) {
  if (!match || pid == null || match.p1 === match.p2 || (pid !== match.p1 && pid !== match.p2)) return null;
  const absent = forfeitOf(match);
  if (absent.length > 0) {
    const lost = absent.includes(pid);
    return { played: false, win: !lost, gamesFor: lost ? 0 : 2, gamesAgainst: lost ? 2 : 0, forfeit: lost };
  }
  if (match.status === 'pending' || match.status === 'disputed' || !isValidScore(match.g1, match.g2)) return null;
  const mine = pid === match.p1 ? match.g1 : match.g2;
  const theirs = pid === match.p1 ? match.g2 : match.g1;
  return { played: true, win: mine > theirs, gamesFor: mine, gamesAgainst: theirs, forfeit: false };
}

/**
 * Index in the match points table: 0 = won 2-0, 1 = won 2-1, 2 = lost 1-2, 3 = lost 0-2.
 * @param {{ win: boolean, gamesFor: number, gamesAgainst: number }} outcome
 * @returns {number}
 */
function pointsIndex(outcome) {
  if (outcome.win) return outcome.gamesAgainst === 0 ? 0 : 1;
  return outcome.gamesFor === 0 ? 3 : 2;
}

/**
 * Match points of `pid` for the match, or null without a result (see matchOutcome).
 * @param {Object | null | undefined} match
 * @param {string} pid
 * @param {number[]} [table] points of won 2-0, won 2-1, lost 1-2, lost 0-2 (normalized; default 3, 2, 1, 0)
 * @returns {number | null}
 */
export function matchPoints(match, pid, table = DEFAULT_MATCH_POINTS) {
  const outcome = matchOutcome(match, pid);
  if (!outcome) return null;
  return normalizeMatchPoints(table)[pointsIndex(outcome)];
}

// ---------------------------------------------------------------------------------------------- one GP

/**
 * True when the match has its final result: a forfeit, or confirmed with a valid score.
 * @param {Object} match
 * @returns {boolean}
 */
function isFinal(match) {
  return forfeitOf(match).length > 0 || (match.status === 'confirmed' && isValidScore(match.g1, match.g2));
}

/**
 * The results of a GP evening.
 *
 * Pilots come from `gp.pilots` (else the keys of `gp.deckByPilot`, else the players of the matches); only matches
 * of the GP between two of them count. `onlyConfirmed` counts confirmed results and forfeits; otherwise
 * (provisional table) reported results count too. Disputed results never count. Every bye of `gp.byes` (round →
 * pilot) counts as a 2-0 win of that pilot. `complete` = the GP has matches and all of them have their final
 * result (confirmed or forfeit).
 *
 * - `pilots`: `[{ pid, deckId, deckOwnerId, points, matchWins, matchLosses, gameWins, gameLosses, byes, forfeits,
 *   position, tied }]` ranked by points, then game difference; equal → shared position (ties in pilot order).
 *   `byes` = rounds the pilot rested (each one already counted as a 2-0 win); `forfeits` = matches lost by absence.
 * - `decks`: `[{ deckId, ownerId, pilotId, points, matchWins, matchLosses, gameWins, gameLosses }]` (the record of
 *   the pilot who drove it), in the order of `pilots`.
 * - `teams`: `[{ ownerId, points, position, tied }]`: the owners of the decks that raced, by the points of their
 *   decks, then their game difference; equal → shared.
 * - `winners` / `teamWinners`: the pilots / owners in first position (empty while no result counts).
 * - `matchPoints` (the table used), `counted` (matches counted), `total` (matches of the GP).
 *
 * @param {Object} args
 * @param {Object} args.gp the GP document (number, pilots, deckByPilot)
 * @param {Object[]} args.matches matches (those of other GPs are ignored)
 * @param {Object} [args.settings] league settings (matchPoints)
 * @param {boolean} [args.onlyConfirmed]
 * @param {Object[]} [args.decks] deck documents, to resolve owners (default: from the deck id)
 * @returns {{ pilots: Object[], decks: Object[], teams: Object[], winners: string[], teamWinners: string[],
 *   complete: boolean, counted: number, total: number, matchPoints: number[] }}
 */
export function computeGpResults({ gp, matches, settings, onlyConfirmed = false, decks } = {}) {
  const table = normalizeSettings(settings).matchPoints;
  const number = gp && gp.number != null && Number.isInteger(Number(gp.number)) ? Number(gp.number) : null;
  const deckByPilot = gp && gp.deckByPilot && typeof gp.deckByPilot === 'object' ? gp.deckByPilot : {};
  const ownerById = new Map();
  for (const d of Array.isArray(decks) ? decks : []) {
    if (d && typeof d.id === 'string' && typeof d.ownerId === 'string') ownerById.set(d.id, d.ownerId);
  }
  const ownerOf = (deckId) => (deckId === null ? null : ownerById.get(deckId) || ownerFromDeckId(deckId));

  const ofGp = (Array.isArray(matches) ? matches : []).filter(
    (m) => m && typeof m === 'object' && (number === null || m.gp == null || Number(m.gp) === number)
  );
  let pids = uniqueIds(gp && gp.pilots);
  if (pids.length === 0) pids = uniqueIds(Object.keys(deckByPilot));
  if (pids.length === 0) pids = uniqueIds(ofGp.flatMap((m) => [m.p1, m.p2]));
  const listed = new Set(pids);
  const relevant = ofGp.filter((m) => listed.has(m.p1) && listed.has(m.p2) && m.p1 !== m.p2);
  const counted = relevant.filter((m) => {
    if (isFinal(m)) return true;
    return !onlyConfirmed && m.status === 'reported' && isValidScore(m.g1, m.g2);
  });

  const deckOfPilot = (pid) => {
    if (typeof deckByPilot[pid] === 'string') return deckByPilot[pid];
    for (const m of relevant) {
      if (m.p1 === pid && typeof m.d1 === 'string') return m.d1;
      if (m.p2 === pid && typeof m.d2 === 'string') return m.d2;
    }
    return null;
  };
  // Byes of the Swiss rounds (gp.byes: round → pilot): each one is a 2-0 win.
  const byeCount = new Map();
  const byes = gp && gp.byes && typeof gp.byes === 'object' ? gp.byes : {};
  for (const round of Object.keys(byes)) {
    const pid = byes[round];
    if (listed.has(pid)) byeCount.set(pid, (byeCount.get(pid) || 0) + 1);
  }
  const rows = pids.map((pid) => {
    const deckId = deckOfPilot(pid);
    const rested = byeCount.get(pid) || 0;
    return {
      pid,
      deckId,
      deckOwnerId: ownerOf(deckId),
      points: table[0] * rested,
      matchWins: rested,
      matchLosses: 0,
      gameWins: 2 * rested,
      gameLosses: 0,
      byes: rested,
      forfeits: 0,
      position: 0,
      tied: false,
    };
  });
  const rowOf = new Map(rows.map((r) => [r.pid, r]));
  for (const m of counted) {
    for (const pid of [m.p1, m.p2]) {
      const outcome = matchOutcome(m, pid);
      const row = rowOf.get(pid);
      row.points += table[pointsIndex(outcome)];
      if (outcome.win) row.matchWins += 1;
      else row.matchLosses += 1;
      row.gameWins += outcome.gamesFor;
      row.gameLosses += outcome.gamesAgainst;
      if (outcome.forfeit) row.forfeits += 1;
    }
  }
  const byScore = (a, b) => b.points - a.points || b.gameWins - b.gameLosses - (a.gameWins - a.gameLosses);
  const pilots = rank(rows, byScore);

  const deckRows = pilots
    .filter((r) => r.deckId !== null)
    .map((r) => ({
      deckId: r.deckId,
      ownerId: r.deckOwnerId,
      pilotId: r.pid,
      points: r.points,
      matchWins: r.matchWins,
      matchLosses: r.matchLosses,
      gameWins: r.gameWins,
      gameLosses: r.gameLosses,
    }));
  const teamTotals = new Map();
  for (const pid of pids) {
    const row = rowOf.get(pid);
    if (row.deckOwnerId === null) continue;
    if (!teamTotals.has(row.deckOwnerId)) {
      teamTotals.set(row.deckOwnerId, { ownerId: row.deckOwnerId, points: 0, gameWins: 0, gameLosses: 0 });
    }
    const team = teamTotals.get(row.deckOwnerId);
    team.points += row.points;
    team.gameWins += row.gameWins;
    team.gameLosses += row.gameLosses;
  }
  const teams = rank([...teamTotals.values()], byScore).map((t) => ({
    ownerId: t.ownerId,
    points: t.points,
    position: t.position,
    tied: t.tied,
  }));

  const anyResult = counted.length > 0;
  return {
    pilots,
    decks: deckRows,
    teams,
    winners: anyResult ? pilots.filter((r) => r.position === 1).map((r) => r.pid) : [],
    teamWinners: anyResult ? teams.filter((t) => t.position === 1).map((t) => t.ownerId) : [],
    complete: relevant.length > 0 && relevant.every(isFinal),
    counted: counted.length,
    total: relevant.length,
    matchPoints: [...table],
  };
}

// ---------------------------------------------------------------------------------------------- season

/**
 * Completed GPs with a `final` (pilots rows), by number (a later duplicate replaces an earlier one), ascending.
 * @param {unknown} gps
 * @returns {{ number: number, gp: Object }[]}
 */
function completedGpsOf(gps) {
  const byNumber = new Map();
  for (const gp of Array.isArray(gps) ? gps : []) {
    if (!gp || gp.status !== 'completed' || !gp.final || !Array.isArray(gp.final.pilots)) continue;
    const n = Number(gp.number);
    if (!Number.isInteger(n) || n < 1) continue;
    byNumber.set(n, gp);
  }
  return [...byNumber.keys()].sort((a, b) => a - b).map((n) => ({ number: n, gp: byNumber.get(n) }));
}

/**
 * The rows of a GP final, cleaned: pilots (one per pid), decks (one per deck; from the pilots when the final has
 * none), winners and team winners (from the positions when missing), penalized pids.
 * @param {Object} gp
 * @param {(deckId: string | null) => string | null} ownerOf
 */
function finalOf(gp, ownerOf) {
  const final = gp.final;
  const seen = new Set();
  const pilots = [];
  for (const row of final.pilots) {
    if (!row || typeof row.pid !== 'string' || seen.has(row.pid)) continue;
    seen.add(row.pid);
    const deckId = typeof row.deckId === 'string' ? row.deckId : null;
    pilots.push({
      pid: row.pid,
      deckId,
      deckOwnerId: typeof row.deckOwnerId === 'string' ? row.deckOwnerId : ownerOf(deckId),
      points: toCount(row.points),
      matchWins: toCount(row.matchWins),
      matchLosses: toCount(row.matchLosses),
      gameWins: toCount(row.gameWins),
      gameLosses: toCount(row.gameLosses),
      position: Number.isInteger(row.position) && row.position >= 1 ? row.position : null,
    });
  }
  const sourceDecks = Array.isArray(final.decks)
    ? final.decks
    : pilots.map((r) => ({ ...r, ownerId: r.deckOwnerId, pilotId: r.pid }));
  const seenDecks = new Set();
  const decks = [];
  for (const row of sourceDecks) {
    if (!row || typeof row.deckId !== 'string' || seenDecks.has(row.deckId)) continue;
    seenDecks.add(row.deckId);
    decks.push({
      deckId: row.deckId,
      ownerId: typeof row.ownerId === 'string' ? row.ownerId : ownerOf(row.deckId),
      pilotId: typeof row.pilotId === 'string' ? row.pilotId : null,
      points: toCount(row.points),
      matchWins: toCount(row.matchWins),
      matchLosses: toCount(row.matchLosses),
      gameWins: toCount(row.gameWins),
      gameLosses: toCount(row.gameLosses),
    });
  }
  const winners = Array.isArray(final.winners)
    ? uniqueIds(final.winners)
    : pilots.filter((r) => r.position === 1).map((r) => r.pid);
  let teamWinners = [];
  if (Array.isArray(final.teamWinners)) teamWinners = uniqueIds(final.teamWinners);
  else if (Array.isArray(final.teams)) {
    teamWinners = uniqueIds(final.teams.filter((t) => t && t.position === 1).map((t) => t.ownerId));
  }
  const penalized = new Set(
    (Array.isArray(gp.penalties) ? gp.penalties : []).filter((p) => p && typeof p.pid === 'string').map((p) => p.pid)
  );
  return { pilots, decks, winners, teamWinners, penalized };
}

/**
 * Drivers' and constructors' championships and the decks' records, from the `final` of the GPs with
 * `status === 'completed'` and the penalties of those GPs (`gp.penalties`, applied here, so a penalty added after
 * the GP was completed counts).
 *
 * - `drivers`: active participants plus anyone with a result: `{ pid, position, tied, points, gpWins, matchWins,
 *   matchLosses, gameWins, gameLosses, perGp: { [n]: { points, rawPoints, deckId, deckOwnerId, penalized,
 *   position } } }`.
 * - `constructors`: participants with `isConstructor === true` plus the owners of decks that raced: `{ pid,
 *   position, tied, points, gpWins, matchWins, matchLosses, gameWins, gameLosses, perGp: { [n]: { points,
 *   rawPoints, penalized, decks: [{ deckId, pilotId, points }] } } }` (match and game counts of their decks).
 * - `decks`: `{ [deckId]: { ownerId, points, matchWins, matchLosses, gameWins, gameLosses, perGp: { [n]:
 *   { pilotId, points } } } }`: every deck given plus every deck that raced, raw records (penalties do not touch them).
 * - ranking: points → GP wins → match wins → game difference → shared position; `champions` (position 1) only
 *   once `finished` (completed GPs ≥ settings.gpCount).
 *
 * @param {Object} args
 * @param {Object} [args.settings] league settings (gpCount)
 * @param {Object[]} [args.participants]
 * @param {Object[]} [args.decks]
 * @param {Object[]} [args.gps]
 * @returns {{ completedGps: number[], finished: boolean, drivers: Object[], constructors: Object[],
 *   decks: Object, champions: { drivers: string[], constructors: string[] } }}
 */
export function computeSeasonStandings({ settings, participants, decks, gps } = {}) {
  const cfg = normalizeSettings(settings);
  const completed = completedGpsOf(gps);
  const completedGps = completed.map((c) => c.number);
  const finished = completedGps.length >= cfg.gpCount;
  const people = (Array.isArray(participants) ? participants : []).filter(
    (p) => p && typeof p.id === 'string' && p.id !== ''
  );
  const deckList = (Array.isArray(decks) ? decks : []).filter((d) => d && typeof d.id === 'string' && d.id !== '');
  const ownerById = new Map(deckList.map((d) => [d.id, typeof d.ownerId === 'string' ? d.ownerId : null]));
  const ownerOf = (deckId) => (deckId === null ? null : ownerById.get(deckId) || ownerFromDeckId(deckId));
  const finals = completed.map(({ number, gp }) => ({ number, ...finalOf(gp, ownerOf) }));
  const emptyRecord = () => ({ points: 0, gpWins: 0, matchWins: 0, matchLosses: 0, gameWins: 0, gameLosses: 0 });
  const addGames = (target, row) => {
    target.matchWins += row.matchWins;
    target.matchLosses += row.matchLosses;
    target.gameWins += row.gameWins;
    target.gameLosses += row.gameLosses;
  };

  // ---- drivers
  const resultPids = uniqueIds(finals.flatMap((f) => f.pilots.map((r) => r.pid)));
  const driverIds = people.filter((p) => p.active !== false || resultPids.includes(p.id)).map((p) => p.id);
  for (const pid of resultPids) if (!driverIds.includes(pid)) driverIds.push(pid);
  const drivers = new Map(
    driverIds.map((pid) => [pid, { pid, position: 0, tied: false, ...emptyRecord(), perGp: {} }])
  );
  for (const { number, pilots, winners, penalized } of finals) {
    for (const row of pilots) {
      const d = drivers.get(row.pid);
      const pen = penalized.has(row.pid);
      d.points += pen ? 0 : row.points;
      addGames(d, row);
      if (!pen && winners.includes(row.pid)) d.gpWins += 1;
      d.perGp[number] = {
        points: pen ? 0 : row.points,
        rawPoints: row.points,
        deckId: row.deckId,
        deckOwnerId: row.deckOwnerId,
        penalized: pen,
        position: row.position,
      };
    }
    for (const pid of penalized) {
      const d = drivers.get(pid);
      if (d && !d.perGp[number]) {
        d.perGp[number] = { points: 0, rawPoints: 0, deckId: null, deckOwnerId: null, penalized: true, position: null };
      }
    }
  }

  // ---- decks (raw records)
  const deckStats = {};
  const deckEntry = (deckId, ownerId) => {
    if (!deckStats[deckId]) {
      deckStats[deckId] = { ownerId, points: 0, matchWins: 0, matchLosses: 0, gameWins: 0, gameLosses: 0, perGp: {} };
    }
    return deckStats[deckId];
  };
  for (const d of deckList) deckEntry(d.id, ownerOf(d.id));
  for (const { number, decks: rows } of finals) {
    for (const row of rows) {
      const entry = deckEntry(row.deckId, row.ownerId);
      entry.points += row.points;
      addGames(entry, row);
      entry.perGp[number] = { pilotId: row.pilotId, points: row.points };
    }
  }

  // ---- constructors: the constructor role, or a deck that raced (it keeps scoring for its owner even when the
  // owner is no longer a constructor or a participant).
  const owners = uniqueIds(finals.flatMap((f) => f.decks.map((r) => r.ownerId)));
  const constructorIds = people.filter((p) => p.isConstructor === true || owners.includes(p.id)).map((p) => p.id);
  for (const owner of owners) if (!constructorIds.includes(owner)) constructorIds.push(owner);
  const constructors = new Map(
    constructorIds.map((pid) => [pid, { pid, position: 0, tied: false, ...emptyRecord(), perGp: {} }])
  );
  for (const { number, decks: rows, teamWinners, penalized } of finals) {
    const byOwner = new Map();
    for (const row of rows) {
      if (!constructors.has(row.ownerId)) continue;
      if (!byOwner.has(row.ownerId)) byOwner.set(row.ownerId, []);
      byOwner.get(row.ownerId).push(row);
    }
    for (const pid of penalized) if (constructors.has(pid) && !byOwner.has(pid)) byOwner.set(pid, []);
    for (const [owner, ownRows] of byOwner) {
      const c = constructors.get(owner);
      const pen = penalized.has(owner);
      const raw = ownRows.reduce((sum, r) => sum + r.points, 0);
      c.points += pen ? 0 : raw;
      for (const row of ownRows) addGames(c, row);
      if (!pen && teamWinners.includes(owner)) c.gpWins += 1;
      c.perGp[number] = {
        points: pen ? 0 : raw,
        rawPoints: raw,
        penalized: pen,
        decks: ownRows.map((r) => ({ deckId: r.deckId, pilotId: r.pilotId, points: r.points })),
      };
    }
  }

  const compare = (a, b) =>
    b.points - a.points ||
    b.gpWins - a.gpWins ||
    b.matchWins - a.matchWins ||
    b.gameWins - b.gameLosses - (a.gameWins - a.gameLosses);
  const driverRows = rank([...drivers.values()], compare);
  const constructorRows = rank([...constructors.values()], compare);
  const championsOf = (rows) => (finished ? rows.filter((r) => r.position === 1).map((r) => r.pid) : []);
  return {
    completedGps,
    finished,
    drivers: driverRows,
    constructors: constructorRows,
    decks: deckStats,
    champions: { drivers: championsOf(driverRows), constructors: championsOf(constructorRows) },
  };
}
