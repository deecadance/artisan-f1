// Season standings: drivers' and constructors' championships from the completed GPs.
// Pure module: no DOM, no network, no clock, inputs are never mutated.
//
// Rules (REGOLAMENTO.md "Punteggio", "Spareggi", "Fair play" + "Interpretazioni adottate dall'app"):
// - a pilot scores the GP points of their position in the drivers' championship; the same points go to the
//   owner of the deck they played in the constructors' championship (two decks: 0..16 points per GP);
// - fair-play penalty on pid in GP g: pid gets 0 drivers' and 0 constructors' points in g, and g does not
//   count for pid's wins, second places and last-GP placement; everybody else is unaffected (the owner of
//   the deck a penalized pilot played still scores it);
// - ranking: points, GP wins, second places, placement in the last completed GP (constructors: best
//   placement among their decks there; none = worst); still equal → shared position.

import { normalizeSettings } from './settings.js';

/**
 * @param {unknown} value
 * @returns {number}
 */
function toPoints(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) ? n : 0;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toPosition(value) {
  const n = Number(value);
  return value != null && Number.isInteger(n) && n >= 1 ? n : null;
}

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
 * Placement comparison: lower is better, null (no placement) is worst.
 * @param {number | null} a
 * @param {number | null} b
 * @returns {number}
 */
function comparePlacement(a, b) {
  const x = a == null ? Infinity : a;
  const y = b == null ? Infinity : b;
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

/**
 * Sorts entries with `compare` (stable on input order) and assigns `position` / `tied`
 * (equal entries share the best position; the next one skips, e.g. 1, 1, 3).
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

/**
 * Completed GPs with a final table, by number (a later duplicate replaces an earlier one), ascending.
 * @param {unknown} gps
 * @returns {Object[]}
 */
function completedGpsOf(gps) {
  const byNumber = new Map();
  for (const gp of Array.isArray(gps) ? gps : []) {
    if (!gp || gp.status !== 'completed' || !gp.final || !Array.isArray(gp.final.rows)) continue;
    const n = Number(gp.number);
    if (!Number.isInteger(n) || n < 1) continue;
    byNumber.set(n, gp);
  }
  return [...byNumber.keys()].sort((a, b) => a - b).map((n) => ({ number: n, gp: byNumber.get(n) }));
}

/**
 * Drivers' and constructors' championships from the GPs with `status === 'completed'` and a `final`.
 *
 * - `drivers`: every participant that is active or has a result (plus pids with a result that are no longer
 *   participants). `perGp[gp] = { position, points, rawPoints, deckId, deckOwnerId, penalized }`.
 * - `constructors`: participants with `isConstructor === true`, plus the owners of decks that raced in a
 *   completed GP (also when they are pilots only, or no longer participants); owning decks that never raced
 *   does not count. `perGp[gp] = { points, penalized, decks: [{ deckId, pilotId, position, points }] }` for
 *   each GP where one of their decks raced or they were penalized; deck `points` are the raw points the deck
 *   scored. `wins` / `seconds` count first / second places of their decks; `lastGpBest` is the best placement
 *   of their decks in the last completed GP.
 * - `decks[deckId] = { points, perGp: { [gp]: { pilotId, position, points } } }`: raw points scored by each
 *   deck (a penalty on its owner zeroes the owner's constructors' points, not the deck's own record).
 * - `champions` stay empty until `completedGps.length >= settings.gpCount`; shared only on a full tie.
 *
 * @param {Object} args
 * @param {Object} [args.settings] league settings (normalized internally)
 * @param {Object[]} [args.participants]
 * @param {Object[]} [args.decks]
 * @param {Object[]} [args.gps]
 * @returns {Object} Season
 */
export function computeSeason({ settings, participants, decks, gps } = {}) {
  const cfg = normalizeSettings(settings);
  const completed = completedGpsOf(gps);
  const completedGps = completed.map((c) => c.number);
  const lastGp = completedGps.length ? completedGps[completedGps.length - 1] : null;
  const finished = completedGps.length >= cfg.gpCount;

  const people = (Array.isArray(participants) ? participants : []).filter(
    (p) => p && typeof p.id === 'string' && p.id !== ''
  );
  const deckList = (Array.isArray(decks) ? decks : []).filter((d) => d && typeof d.id === 'string');
  const deckOwnerById = new Map(deckList.map((d) => [d.id, d.ownerId || ownerFromDeckId(d.id)]));

  // Final rows per GP, one per pid (first wins), with the deck owner resolved.
  const gpRows = completed.map(({ number, gp }) => {
    const seen = new Set();
    const rows = [];
    for (const row of gp.final.rows) {
      if (!row || typeof row.pid !== 'string' || seen.has(row.pid)) continue;
      seen.add(row.pid);
      const deckId = typeof row.deckId === 'string' ? row.deckId : null;
      const deckOwnerId =
        row.deckOwnerId || (deckId && (deckOwnerById.get(deckId) || ownerFromDeckId(deckId))) || null;
      rows.push({
        pid: row.pid,
        position: toPosition(row.position),
        rawPoints: toPoints(row.points),
        deckId,
        deckOwnerId,
      });
    }
    const penalized = new Set(
      (Array.isArray(gp.penalties) ? gp.penalties : []).filter((p) => p && p.pid).map((p) => p.pid)
    );
    return { number, rows, penalized };
  });

  // ---- drivers
  const resultPids = [];
  for (const { rows } of gpRows) for (const r of rows) if (!resultPids.includes(r.pid)) resultPids.push(r.pid);
  const driverIds = people.filter((p) => p.active !== false || resultPids.includes(p.id)).map((p) => p.id);
  for (const pid of resultPids) if (!driverIds.includes(pid)) driverIds.push(pid);

  const drivers = new Map(
    driverIds.map((pid) => [
      pid,
      { pid, position: 0, tied: false, points: 0, wins: 0, seconds: 0, lastGpPosition: null, perGp: {} },
    ])
  );
  for (const { number, rows, penalized } of gpRows) {
    for (const r of rows) {
      const d = drivers.get(r.pid);
      const pen = penalized.has(r.pid);
      const points = pen ? 0 : r.rawPoints;
      d.points += points;
      d.perGp[number] = {
        position: r.position,
        points,
        rawPoints: r.rawPoints,
        deckId: r.deckId,
        deckOwnerId: r.deckOwnerId,
        penalized: pen,
      };
      if (pen) continue;
      if (r.position === 1) d.wins += 1;
      if (r.position === 2) d.seconds += 1;
      if (number === lastGp) d.lastGpPosition = r.position;
    }
  }

  // ---- decks (raw points scored by each deck)
  const deckStats = {};
  const deckEntry = (deckId) => {
    if (!deckStats[deckId]) deckStats[deckId] = { points: 0, perGp: {} };
    return deckStats[deckId];
  };
  for (const d of deckList) deckEntry(d.id);
  for (const { number, rows } of gpRows) {
    for (const r of rows) {
      if (!r.deckId) continue;
      const entry = deckEntry(r.deckId);
      entry.points += r.rawPoints;
      entry.perGp[number] = { pilotId: r.pid, position: r.position, points: r.rawPoints };
    }
  }

  // ---- constructors: the constructor role, or a deck that raced (it keeps scoring for its owner even when the
  // owner is no longer a constructor or a participant). Decks that never raced do not make their owner one.
  const owners = [];
  for (const { rows } of gpRows) {
    for (const r of rows) if (r.deckOwnerId && !owners.includes(r.deckOwnerId)) owners.push(r.deckOwnerId);
  }
  const constructorIds = people.filter((p) => p.isConstructor === true || owners.includes(p.id)).map((p) => p.id);
  for (const owner of owners) if (!constructorIds.includes(owner)) constructorIds.push(owner);

  const constructors = new Map(
    constructorIds.map((pid) => [
      pid,
      { pid, position: 0, tied: false, points: 0, wins: 0, seconds: 0, lastGpBest: null, perGp: {} },
    ])
  );
  for (const { number, rows, penalized } of gpRows) {
    const decksByOwner = new Map();
    for (const r of rows) {
      if (!r.deckOwnerId || !constructors.has(r.deckOwnerId)) continue;
      if (!decksByOwner.has(r.deckOwnerId)) decksByOwner.set(r.deckOwnerId, []);
      decksByOwner
        .get(r.deckOwnerId)
        .push({ deckId: r.deckId, pilotId: r.pid, position: r.position, points: r.rawPoints });
    }
    for (const pid of penalized) if (constructors.has(pid) && !decksByOwner.has(pid)) decksByOwner.set(pid, []);
    for (const [owner, ownDecks] of decksByOwner) {
      const c = constructors.get(owner);
      const pen = penalized.has(owner);
      ownDecks.sort((x, y) => comparePlacement(x.position, y.position));
      const points = pen ? 0 : ownDecks.reduce((sum, d) => sum + d.points, 0);
      c.points += points;
      c.perGp[number] = { points, penalized: pen, decks: ownDecks };
      if (pen) continue;
      for (const d of ownDecks) {
        if (d.position === 1) c.wins += 1;
        if (d.position === 2) c.seconds += 1;
      }
      if (number === lastGp && ownDecks.length) c.lastGpBest = ownDecks[0].position;
    }
  }

  const compareBy = (placementKey) => (a, b) =>
    b.points - a.points ||
    b.wins - a.wins ||
    b.seconds - a.seconds ||
    comparePlacement(a[placementKey], b[placementKey]);
  const driverRows = rank([...drivers.values()], compareBy('lastGpPosition'));
  const constructorRows = rank([...constructors.values()], compareBy('lastGpBest'));

  const championsOf = (rows) => (finished ? rows.filter((r) => r.position === 1).map((r) => r.pid) : []);
  return {
    completedGps,
    lastGp,
    finished,
    drivers: driverRows,
    constructors: constructorRows,
    decks: deckStats,
    champions: { drivers: championsOf(driverRows), constructors: championsOf(constructorRows) },
  };
}
