// Tests for js/ui/derive.js: the pilots and decks of a GP (draft, race), its Swiss rounds (matches and byes) and
// what the GP 1 publication closes.
import { test, assert } from './harness.js';
import { deriveLeague, gp1RevealLocks, gpRounds, incompleteTeams, pilotRounds } from '../js/ui/derive.js';
import { DEFAULT_SETTINGS } from '../js/logic/settings.js';

const NOW = Date.UTC(2026, 11, 1, 18, 0);
const HOUR = 3600 * 1000;
const OWNERS = ['anna', 'bruno', 'carla', 'dario', 'elena'];
const PILOTS_ONLY = ['fabio', 'gino', 'ilaria', 'luca'];
const cap = (s) => s[0].toUpperCase() + s.slice(1);

function participant(pid, i, isConstructor) {
  return { id: pid, uid: pid, displayName: cap(pid), isConstructor, active: true, managed: false, joinedAt: i + 1, joinedGp: 1 };
}

function deck(owner, slot) {
  return {
    id: `${owner}_${slot}`,
    ownerId: owner,
    slot,
    name: `${cap(owner)} ${slot}`,
    active: true,
    submissions: { 1: { main: [], side: [], changes: null } },
  };
}

/**
 * A league snapshot (as api.watchLeague gives it): `teams` constructors (from OWNERS) with `decksOf(owner)` decks
 * each (default 2), then `pilots` pilot-only participants; GP 1 in development unless `gp1` says otherwise.
 */
function snapshot({ teams = 4, pilots = 4, decksOf = () => 2, gp1 = {}, matches = [] } = {}) {
  const owners = OWNERS.slice(0, teams);
  const others = PILOTS_ONLY.slice(0, pilots);
  const participants = [...owners.map((pid, i) => participant(pid, i, true)), ...others.map((pid, i) => participant(pid, 10 + i, false))];
  const decks = owners.flatMap((owner) => Array.from({ length: decksOf(owner) }, (_, i) => deck(owner, i + 1)));
  const gps = [1, 2, 3, 4].map((number) => ({ id: String(number), number, status: 'development', revealAt: null }));
  Object.assign(gps[0], gp1);
  return {
    league: {
      id: 'lega-test',
      name: 'Lega di prova',
      status: 'active',
      currentGp: 1,
      ownerUid: 'anna',
      adminUids: ['anna'],
      registrationOpen: true,
      settings: { ...DEFAULT_SETTINGS },
    },
    participants,
    decks,
    gps,
    matches,
  };
}

const ctxOf = (data, uid = 'anna') => deriveLeague(data, { uid }, NOW);
const match = (round, table, p1, p2) => ({
  id: `g1-r${round}-${table}`, gp: 1, round, table, p1, p2, d1: `${p1}_x`, d2: `${p2}_x`, status: 'pending', reports: {},
});

// ---------------------------------------------------------------------------------------------- pilots and decks

test('pilotsOf / deckOf: nobody before the draft, the draft order and the picks so far, then the race fields', () => {
  assert.deepEqual(ctxOf(snapshot()).pilotsOf(1), []);
  assert.deepEqual(ctxOf(snapshot()).deckByPilotOf(1), {});
  const draft = ctxOf(
    snapshot({ gp1: { status: 'draft', draftOrder: ['carla', 'anna'], picks: [{ pid: 'carla', deckId: 'anna_2' }] } })
  );
  assert.deepEqual(draft.pilotsOf(1), ['carla', 'anna']);
  assert.equal(draft.deckOf(1, 'carla'), 'anna_2');
  assert.equal(draft.deckOf(1, 'anna'), null);
  assert.equal(draft.pilotOfDeck(1, 'anna_2'), 'carla');
  const gp1 = { status: 'racing', draftOrder: ['x'], pilots: ['carla', 'anna'], deckByPilot: { carla: 'anna_2', anna: 'bruno_1' } };
  const racing = ctxOf(snapshot({ gp1 }));
  assert.deepEqual(racing.pilotsOf(1), ['carla', 'anna']);
  assert.equal(racing.deckOf(1, 'anna'), 'bruno_1');
});

// ---------------------------------------------------------------------------------------------- gpRounds

test('gpRounds: the rounds paired so far from the matches and the byes, in order', () => {
  assert.deepEqual(gpRounds(ctxOf(snapshot()), 1), []);
  const matches = [match(2, 'A', 'carla', 'anna'), match(1, 'B', 'dario', 'elena'), match(1, 'A', 'anna', 'bruno')];
  const byes = { 1: 'carla', 2: 'bruno', 9: 7 };
  const ctx = ctxOf(snapshot({ gp1: { status: 'racing', pilots: ['anna', 'bruno', 'carla', 'dario', 'elena'], byes }, matches }));
  assert.deepEqual(
    gpRounds(ctx, 1).map((r) => [r.round, r.matches.map((m) => m.id), r.byes]),
    [
      [1, ['g1-r1-A', 'g1-r1-B'], ['carla']],
      [2, ['g1-r2-A'], ['bruno']],
      [9, [], []],
    ]
  );
  assert.deepEqual(gpRounds(ctx, 2), [], 'other GPs have no rounds');
});

test('pilotRounds: the opponent and the decks of a pilot in every round, or the bye', () => {
  const matches = [match(1, 'A', 'anna', 'bruno'), match(2, 'A', 'carla', 'anna')];
  const gp1 = {
    status: 'racing',
    pilots: ['anna', 'bruno', 'carla'],
    deckByPilot: { anna: 'bruno_1', bruno: 'carla_2', carla: 'anna_1' },
    byes: { 1: 'carla', 2: 'bruno' },
  };
  const ctx = ctxOf(snapshot({ gp1, matches }));
  assert.deepEqual(
    pilotRounds(ctx, 1, 'anna').map((r) => [r.round, r.opponent, r.deckId, r.oppDeckId, r.bye]),
    [
      [1, 'bruno', 'bruno_1', 'carla_2', false],
      [2, 'carla', 'bruno_1', 'anna_1', false],
    ]
  );
  assert.deepEqual(
    pilotRounds(ctx, 1, 'carla').map((r) => [r.round, r.opponent, r.bye]),
    [
      [1, null, true],
      [2, 'anna', false],
    ]
  );
});

// ---------------------------------------------------------------------------------------------- GP 1 publication

test('incompleteTeams: active constructors with fewer decks than the settings ask; withdrawn decks do not count', () => {
  const data = snapshot({ decksOf: (owner) => (owner === 'dario' ? 1 : 2) });
  data.decks.find((d) => d.id === 'bruno_2').active = false;
  data.participants.find((p) => p.id === 'carla').active = false;
  data.decks = data.decks.filter((d) => d.ownerId !== 'carla');
  assert.deepEqual(
    incompleteTeams(ctxOf(data)).map((t) => [t.pid, t.decks.length]),
    [
      ['bruno', 1],
      ['dario', 1],
    ]
  );
});

test('gp1RevealLocks: what the GP 1 publication closes, with the missing decks', () => {
  const data = snapshot({ decksOf: (owner) => (owner === 'dario' ? 1 : 2), gp1: { revealAt: NOW + 2 * HOUR } });
  const locks = gp1RevealLocks(ctxOf(data));
  assert.equal(locks.revealAt, NOW + 2 * HOUR);
  assert.equal(locks.revealed, false);
  assert.equal(locks.missing, 'Dario ne ha 1 di 2');
  assert.deepEqual(
    locks.incomplete.map((t) => t.pid),
    ['dario']
  );
  assert.match(locks.text, /^Dopo la pubblicazione delle liste del GP 1 nessuno può più iscriversi come costruttore/);
  assert.match(locks.text, / Mancano ancora dei mazzi: Dario ne ha 1 di 2\.$/);

  const complete = gp1RevealLocks(ctxOf(snapshot({ gp1: { revealAt: NOW - HOUR } })));
  assert.equal(complete.revealed, true);
  assert.equal(complete.missing, '');
  assert.ok(!/Mancano/.test(complete.text));
  assert.equal(gp1RevealLocks(ctxOf(snapshot())).revealAt, null);
});

test('gp1RevealLocks: null once GP 1 is no longer in development or the season is over', () => {
  assert.equal(gp1RevealLocks(ctxOf(snapshot({ gp1: { status: 'draft' } }))), null);
  assert.equal(gp1RevealLocks(ctxOf(snapshot({ gp1: { status: 'racing' } }))), null);
  const finished = snapshot();
  finished.league.status = 'finished';
  assert.equal(gp1RevealLocks(ctxOf(finished)), null);
});
