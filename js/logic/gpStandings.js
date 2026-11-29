// Table of a single GP with the rulebook tiebreakers.
// Pure module: no DOM, no network, no clock, inputs are never mutated.
//
// Ranking (REGOLAMENTO.md "Spareggi" + "Interpretazioni adottate dall'app"):
//   1. match wins;
//   2. exactly two pilots tied on wins: their head-to-head match;
//   3. three or more tied on wins: game difference (games won − games lost over the whole GP);
//      a subgroup still tied with exactly two pilots is split by their head-to-head;
//   4. a subgroup of three or more still tied needs a sudden-death result entered by the organizer
//      (gp.tiebreaks entry whose pid set equals the group exactly); until then the group shares a position.
// Byes are not matches: they give nothing. A pair whose direct match has no result yet stays tied.

import { hasResult } from './results.js';
import { pointsTableFor } from './settings.js';

/**
 * @typedef {Object} Row
 * @property {string} pid
 * @property {number} position     1-based; tied rows share the best position of their group
 * @property {boolean} tied
 * @property {number | null} points null while tied
 * @property {number} matchWins
 * @property {number} matchLosses
 * @property {number} gameWins
 * @property {number} gameLosses
 * @property {number} gameDiff
 * @property {number} played
 * @property {'wins'|'h2h'|'gameDiff'|'tiebreak'|null} decidedBy criterion that fixed the position (null while tied)
 */

/**
 * Head-to-head between two pilots: the pid that won more of their matches with a result, or null
 * (no result yet, or level).
 * @param {Object[]} matches
 * @param {string} a
 * @param {string} b
 * @returns {string | null}
 */
export function headToHead(matches, a, b) {
  if (a == null || b == null || a === b) return null;
  let winsA = 0;
  let winsB = 0;
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!hasResult(m)) continue;
    const forward = m.p1 === a && m.p2 === b;
    const backward = m.p1 === b && m.p2 === a;
    if (!forward && !backward) continue;
    const p1Won = m.g1 > m.g2;
    if (forward === p1Won) winsA += 1;
    else winsB += 1;
  }
  if (winsA > winsB) return a;
  if (winsB > winsA) return b;
  return null;
}

/**
 * Unique non-empty string pids in their first-seen order.
 * @param {unknown} pilots
 * @returns {string[]}
 */
function uniquePids(pilots) {
  const out = [];
  for (const pid of Array.isArray(pilots) ? pilots : []) {
    if (typeof pid === 'string' && pid !== '' && !out.includes(pid)) out.push(pid);
  }
  return out;
}

/**
 * Groups `items` by a numeric key, groups sorted by key descending, items keeping their input order.
 * @template T
 * @param {T[]} items
 * @param {(item: T) => number} key
 * @returns {T[][]}
 */
function groupByDesc(items, key) {
  const groups = new Map();
  for (const item of items) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return [...groups.keys()].sort((x, y) => y - x).map((k) => groups.get(k));
}

/**
 * Exactly two tied pilots: split by head-to-head, or keep them tied when the direct match has no result.
 * @param {string[]} pair
 * @param {Object[]} counted
 * @returns {Object[]} blocks
 */
function splitPair(pair, counted) {
  const [a, b] = pair;
  const winner = headToHead(counted, a, b);
  if (winner === null) return [{ pids: [a, b], tied: true, decidedBy: null }];
  const loser = winner === a ? b : a;
  return [
    { pids: [winner], tied: false, decidedBy: 'h2h' },
    { pids: [loser], tied: false, decidedBy: 'h2h' },
  ];
}

/**
 * The sudden-death order for `group` from the organizer's entries: the last entry whose pid set equals
 * the group exactly and whose `order` lists each member once. Other (stale) entries are ignored.
 * @param {Object[]} tiebreaks
 * @param {string[]} group
 * @returns {string[] | null}
 */
function suddenDeathOrder(tiebreaks, group) {
  const members = new Set(group);
  const sameSet = (list) =>
    Array.isArray(list) &&
    list.length === members.size &&
    new Set(list).size === members.size &&
    list.every((pid) => members.has(pid));
  let found = null;
  for (const entry of Array.isArray(tiebreaks) ? tiebreaks : []) {
    if (!entry) continue;
    const pids = Array.isArray(entry.pids) ? entry.pids : entry.order;
    if (sameSet(pids) && sameSet(entry.order)) found = [...entry.order];
  }
  return found;
}

/**
 * Points for a 1-based position (0 beyond the table).
 * @param {unknown[]} table
 * @param {number} position
 * @returns {number}
 */
function pointsAt(table, position) {
  const value = Number(table[position - 1]);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The GP table with the rulebook tiebreakers.
 *
 * Only matches between two listed pilots with a valid result count (`onlyConfirmed` → only 'confirmed').
 * `complete` is true when every pair of pilots has a match and every such match counts. Groups of three or
 * more that only a sudden-death game can split are listed in `pendingTiebreaks` (pids sorted, plus the
 * position they share) once the table is complete; while the table is provisional such groups, like pairs
 * whose direct match is still unplayed, simply share their best position with `points: null`.
 * `final` = complete and nobody tied (i.e. no pending tiebreak).
 * Rows are sorted by position, ties in `pilots` order.
 *
 * @param {Object} args
 * @param {string[]} args.pilots pids in draft order
 * @param {Object[]} args.matches matches of the GP
 * @param {Object[]} [args.tiebreaks] gp.tiebreaks: { pids, order (best→worst), note, by, at }
 * @param {number[]} [args.pointsTable] points by position (default: pointsTableFor(pilots.length))
 * @param {boolean} [args.onlyConfirmed]
 * @returns {{ rows: Row[], complete: boolean, pendingTiebreaks: { pids: string[], position: number }[],
 *   final: boolean }}
 */
export function computeGpStandings({ pilots, matches, tiebreaks = [], pointsTable, onlyConfirmed = false } = {}) {
  const ids = uniquePids(pilots);
  const listed = new Set(ids);
  const table = Array.isArray(pointsTable) ? pointsTable : pointsTableFor(ids.length);

  const relevant = (Array.isArray(matches) ? matches : []).filter(
    (m) => m && listed.has(m.p1) && listed.has(m.p2) && m.p1 !== m.p2
  );
  // A disputed match has no agreed result (g1/g2 hold the latest claim): it counts once settled.
  const counted = relevant.filter(
    (m) => hasResult(m) && m.status !== 'disputed' && (!onlyConfirmed || m.status === 'confirmed')
  );

  const stats = new Map(ids.map((pid) => [pid, { matchWins: 0, matchLosses: 0, gameWins: 0, gameLosses: 0 }]));
  for (const m of counted) {
    const s1 = stats.get(m.p1);
    const s2 = stats.get(m.p2);
    s1.gameWins += m.g1;
    s1.gameLosses += m.g2;
    s2.gameWins += m.g2;
    s2.gameLosses += m.g1;
    if (m.g1 > m.g2) {
      s1.matchWins += 1;
      s2.matchLosses += 1;
    } else {
      s2.matchWins += 1;
      s1.matchLosses += 1;
    }
  }

  const scheduledPairs = new Set(relevant.map((m) => [m.p1, m.p2].sort().join('\u0000')));
  let everyPairScheduled = true;
  for (let i = 0; i < ids.length && everyPairScheduled; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      if (!scheduledPairs.has([ids[i], ids[j]].sort().join('\u0000'))) {
        everyPairScheduled = false;
        break;
      }
    }
  }
  const complete = everyPairScheduled && counted.length === relevant.length;

  // Blocks of pids in final order; a block with several pids is an unresolved tie.
  const blocks = [];
  const gameDiff = (pid) => stats.get(pid).gameWins - stats.get(pid).gameLosses;
  for (const group of groupByDesc(ids, (pid) => stats.get(pid).matchWins)) {
    if (group.length === 1) {
      blocks.push({ pids: group, tied: false, decidedBy: 'wins' });
    } else if (group.length === 2) {
      blocks.push(...splitPair(group, counted));
    } else {
      for (const sub of groupByDesc(group, gameDiff)) {
        if (sub.length === 1) {
          blocks.push({ pids: sub, tied: false, decidedBy: 'gameDiff' });
        } else if (sub.length === 2) {
          blocks.push(...splitPair(sub, counted));
        } else {
          const order = suddenDeathOrder(tiebreaks, sub);
          if (order) order.forEach((pid) => blocks.push({ pids: [pid], tied: false, decidedBy: 'tiebreak' }));
          else blocks.push({ pids: sub, tied: true, decidedBy: null, needsTiebreak: true });
        }
      }
    }
  }

  const rows = [];
  const pendingTiebreaks = [];
  let position = 1;
  for (const block of blocks) {
    for (const pid of block.pids) {
      const s = stats.get(pid);
      rows.push({
        pid,
        position,
        tied: block.tied,
        points: block.tied ? null : pointsAt(table, position),
        matchWins: s.matchWins,
        matchLosses: s.matchLosses,
        gameWins: s.gameWins,
        gameLosses: s.gameLosses,
        gameDiff: s.gameWins - s.gameLosses,
        played: s.matchWins + s.matchLosses,
        decidedBy: block.decidedBy,
      });
    }
    if (block.needsTiebreak && complete) pendingTiebreaks.push({ pids: [...block.pids].sort(), position });
    position += block.pids.length;
  }

  return { rows, complete, pendingTiebreaks, final: complete && rows.every((r) => !r.tied) };
}
