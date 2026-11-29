import { test, assert } from './harness.js';
import bundled from '../data/cardpool.js';
import { createPool } from '../js/logic/cards.js';
import { parseDecklist, resolveDecklist } from '../js/logic/decklist.js';
import { validateDeck } from '../js/logic/validate.js';

const pool = createPool(bundled);
const SETTINGS = { minMain: 60, maxSide: 15, maxCopies: 4 };
const SET_LIST = 'Duskmourn: House of Horror, Aetherdrift, Edge of Eternities';

// 24 basics + 9 × 4 commons/uncommons = 60; sideboard 4 + 4 + 4 + 3 = 15.
function legalList() {
  return {
    main: [
      { name: 'Annul', qty: 4 },
      { name: 'Balemurk Leech', qty: 4 },
      { name: 'Bottomless Pool // Locker Room', qty: 4 },
      { name: 'Bounce Off', qty: 4 },
      { name: 'Cackling Slasher', qty: 4 },
      { name: 'Clammy Prowler', qty: 4 },
      { name: 'Comet Crawler', qty: 4 },
      { name: 'Dark Endurance', qty: 4 },
      { name: 'Depressurize', qty: 4 },
      { name: 'Island', qty: 12 },
      { name: 'Swamp', qty: 12 },
    ],
    side: [
      { name: 'Divert Disaster', qty: 3 },
      { name: 'Get Out', qty: 4 },
      { name: 'Glimmerburst', qty: 4 },
      { name: 'Gravkill', qty: 4 },
    ],
    unknown: [],
  };
}

function withQty(entries, name, qty) {
  const others = entries.filter((e) => e.name !== name);
  return qty > 0 ? [...others, { name, qty }] : others;
}

const codes = (result) => result.errors.map((e) => e.code);

test('validate: a legal 60 + 15 Artisan deck', () => {
  const result = validateDeck(legalList(), pool, SETTINGS);
  assert.deepEqual(result, { ok: true, errors: [], warnings: [], mainCount: 60, sideCount: 15 });
});

test('validate: MAIN_TOO_SMALL below 60, exactly 60 is fine', () => {
  const list = legalList();
  list.main = withQty(list.main, 'Island', 11);
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.ok, false);
  assert.equal(result.mainCount, 59);
  assert.deepEqual(codes(result), ['MAIN_TOO_SMALL']);
  assert.equal(result.errors[0].message, 'Il main deck ha 59 carte: ne servono almeno 60.');
  assert.equal(validateDeck(legalList(), pool, SETTINGS).ok, true);
});

test('validate: MAIN_TOO_SMALL with an empty main deck but a sideboard', () => {
  const result = validateDeck({ main: [], side: [{ name: 'Get Out', qty: 1 }] }, pool, SETTINGS);
  assert.deepEqual(codes(result), ['MAIN_TOO_SMALL']);
  assert.equal(result.mainCount, 0);
  assert.equal(result.sideCount, 1);
});

test('validate: SIDE_TOO_LARGE above 15, exactly 15 or none is fine', () => {
  const list = legalList();
  list.side = withQty(list.side, 'Divert Disaster', 4);
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.sideCount, 16);
  assert.deepEqual(codes(result), ['SIDE_TOO_LARGE']);
  assert.equal(result.errors[0].message, 'La sideboard ha 16 carte: il massimo è 15.');
  const noSide = { ...legalList(), side: [] };
  assert.equal(validateDeck(noSide, pool, SETTINGS).ok, true);
});

test('validate: TOO_MANY_COPIES counts main and sideboard together', () => {
  const list = legalList();
  list.side = [...withQty(list.side, 'Divert Disaster', 2), { name: 'Annul', qty: 1 }];
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [{
    code: 'TOO_MANY_COPIES',
    card: 'Annul',
    message: 'Annul: 5 copie tra main e sideboard, il massimo è 4.',
  }]);
  // 3 in the main + 1 in the sideboard = 4: legal.
  const ok = legalList();
  ok.main = [...withQty(ok.main, 'Annul', 3), { name: 'Island', qty: 1 }];
  ok.side = [...withQty(ok.side, 'Divert Disaster', 2), { name: 'Annul', qty: 1 }];
  assert.equal(validateDeck(ok, pool, SETTINGS).ok, true);
});

test('validate: copies of one card written in several ways are counted together', () => {
  const list = legalList();
  list.main = [...withQty(list.main, 'Bottomless Pool // Locker Room', 0), { name: 'Bottomless Pool', qty: 2 }, { name: 'Locker Room', qty: 2 }];
  list.side = [...withQty(list.side, 'Divert Disaster', 2), { name: 'bottomless pool/locker room', qty: 1 }];
  const result = validateDeck(list, pool, SETTINGS);
  assert.deepEqual(codes(result), ['TOO_MANY_COPIES']);
  assert.equal(result.errors[0].card, 'Bottomless Pool // Locker Room');
  assert.match(result.errors[0].message, /5 copie/);
});

test('validate: TOO_MANY_COPIES errors are one per card, sorted by name', () => {
  const list = legalList();
  list.main = withQty(withQty(list.main, 'Depressurize', 5), 'Annul', 6);
  list.main = withQty(list.main, 'Island', 9);
  const result = validateDeck(list, pool, SETTINGS);
  assert.deepEqual(result.errors.map((e) => e.card), ['Annul', 'Depressurize']);
  assert.equal(result.mainCount, 60);
});

test('validate: basic lands are exempt from the copy limit', () => {
  const list = legalList();
  list.main = withQty(withQty(list.main, 'Swamp', 0), 'Island', 24);
  list.side = [...withQty(list.side, 'Divert Disaster', 0), { name: 'Island', qty: 3 }];
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('validate: "any number" cards are exempt from the copy limit', () => {
  const testPool = createPool({
    sets: ['tst'],
    setNames: { tst: 'Test Set' },
    cards: [
      { name: 'Relentless Critters', set: 'tst', rarity: 'common', type: 'Creature — Rat', id: 'r1', basic: false, anyNumber: true },
      { name: 'Grizzly Cubs', set: 'tst', rarity: 'common', type: 'Creature — Bear', id: 'r2', basic: false, anyNumber: false },
      { name: 'Forest', set: 'tst', rarity: 'common', type: 'Basic Land — Forest', id: 'r3', basic: true, anyNumber: false },
    ],
  });
  const ok = validateDeck({ main: [{ name: 'Relentless Critters', qty: 36 }, { name: 'Forest', qty: 24 }], side: [] }, testPool, SETTINGS);
  assert.equal(ok.ok, true);
  const bad = validateDeck({ main: [{ name: 'Grizzly Cubs', qty: 36 }, { name: 'Forest', qty: 24 }], side: [] }, testPool, SETTINGS);
  assert.deepEqual(codes(bad), ['TOO_MANY_COPIES']);
});

test('validate: UNKNOWN_CARD names the legal sets; unknown cards count toward the totals', () => {
  const list = legalList();
  list.main = withQty(list.main, 'Depressurize', 0);
  list.unknown = [{ name: 'Lightning Bolt', qty: 4, zone: 'main', line: 7 }];
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.ok, false);
  assert.equal(result.mainCount, 60, 'the 4 unknown cards count');
  assert.deepEqual(result.errors, [{
    code: 'UNKNOWN_CARD',
    card: 'Lightning Bolt',
    message: `Riga 7: "Lightning Bolt" non è tra le comuni e non comuni di ${SET_LIST}.`,
  }]);
});

test('validate: one UNKNOWN_CARD per name, lines collected; sideboard unknowns count in the sideboard', () => {
  const list = legalList();
  list.unknown = [
    { name: 'Lightning Bolt', qty: 2, zone: 'main', line: 9 },
    { name: 'Black Lotus', qty: 1, zone: 'side', line: 70 },
    { name: 'lightning bolt', qty: 1, zone: 'side', line: 3 },
  ];
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.mainCount, 62);
  assert.equal(result.sideCount, 17);
  assert.deepEqual(codes(result), ['SIDE_TOO_LARGE', 'UNKNOWN_CARD', 'UNKNOWN_CARD']);
  assert.equal(result.errors[1].message, `Righe 3, 9: "Lightning Bolt" non è tra le comuni e non comuni di ${SET_LIST}.`);
  assert.equal(result.errors[2].card, 'Black Lotus');
});

test('validate: main/side names missing from the pool are UNKNOWN_CARD too', () => {
  const list = legalList();
  list.main = [...withQty(list.main, 'Depressurize', 0), { name: 'Counterspell', qty: 4 }];
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.mainCount, 60);
  assert.deepEqual(codes(result), ['UNKNOWN_CARD']);
  assert.equal(result.errors[0].message, `"Counterspell" non è tra le comuni e non comuni di ${SET_LIST}.`);
});

test('validate: the UNKNOWN_CARD message uses pool.setNames in league order', () => {
  const testPool = createPool({
    sets: ['b', 'a'].map((s) => `t${s}x`),
    setNames: { tax: 'Alpha Set', tbx: 'Beta Set' },
    cards: [{ name: 'Plains', set: 'tax', rarity: 'common', type: 'Basic Land — Plains', id: 'p1', basic: true }],
  });
  const result = validateDeck({ main: [{ name: 'Plains', qty: 60 }], unknown: [{ name: 'X', qty: 1, zone: 'side', line: 2 }] }, testPool, SETTINGS);
  assert.equal(result.errors[0].message, 'Riga 2: "X" non è tra le comuni e non comuni di Beta Set, Alpha Set.');
});

test('validate: EMPTY is reported alone', () => {
  for (const list of [{ main: [], side: [] }, {}, null, undefined, { main: [{ name: 'Annul', qty: 0 }] }]) {
    const result = validateDeck(list, pool, SETTINGS);
    assert.equal(result.ok, false);
    assert.deepEqual(codes(result), ['EMPTY']);
    assert.equal(result.mainCount, 0);
    assert.equal(result.sideCount, 0);
    assert.deepEqual(result.warnings, []);
  }
});

test('validate: limits come from settings (minMain, maxSide, maxCopies)', () => {
  const settings = { minMain: 40, maxSide: 0, maxCopies: 2 };
  const ok = validateDeck({ main: [{ name: 'Island', qty: 38 }, { name: 'Annul', qty: 2 }] }, pool, settings);
  assert.deepEqual(ok, { ok: true, errors: [], warnings: [], mainCount: 40, sideCount: 0 });
  const bad = validateDeck({
    main: [{ name: 'Island', qty: 36 }, { name: 'Annul', qty: 3 }],
    side: [{ name: 'Get Out', qty: 1 }],
  }, pool, settings);
  assert.deepEqual(codes(bad), ['MAIN_TOO_SMALL', 'SIDE_TOO_LARGE', 'TOO_MANY_COPIES']);
  assert.equal(bad.errors[0].message, 'Il main deck ha 39 carte: ne servono almeno 40.');
  assert.equal(bad.errors[1].message, 'La sideboard ha 1 carta: il massimo è 0.');
  assert.equal(bad.errors[2].message, 'Annul: 3 copie tra main e sideboard, il massimo è 2.');
});

test('validate: missing or invalid settings fall back to 60/15/4; numeric strings are accepted', () => {
  for (const settings of [undefined, null, {}, { minMain: 'abc', maxSide: -1, maxCopies: null }]) {
    assert.equal(validateDeck(legalList(), pool, settings).ok, true);
    const list = legalList();
    list.main = withQty(list.main, 'Island', 11);
    assert.deepEqual(codes(validateDeck(list, pool, settings)), ['MAIN_TOO_SMALL']);
    list.main = withQty(list.main, 'Annul', 5);
    assert.deepEqual(codes(validateDeck(list, pool, settings)), ['TOO_MANY_COPIES']);
  }
  const list = legalList();
  list.main = withQty(list.main, 'Island', 11);
  assert.equal(validateDeck(list, pool, { minMain: '59', maxSide: '15', maxCopies: '4' }).ok, true);
});

test('validate: MAIN_LARGE warning above the minimum (legal)', () => {
  const list = legalList();
  list.main = withQty(list.main, 'Island', 13);
  const result = validateDeck(list, pool, SETTINGS);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map((w) => w.code), ['MAIN_LARGE']);
  assert.match(result.warnings[0].message, /61 carte/);

  const merged = legalList();
  merged.main = [...merged.main, ...merged.side];
  merged.side = [];
  const glued = validateDeck(merged, pool, SETTINGS);
  assert.equal(glued.mainCount, 75);
  assert.match(glued.warnings[0].message, /sideboard è vuota.*"Sideboard"/);
});

test('validate: does not modify its inputs', () => {
  const list = legalList();
  list.unknown = [{ name: 'Lightning Bolt', qty: 2, zone: 'main', line: 9 }];
  const settings = { ...SETTINGS };
  const snapshot = JSON.stringify([list, settings]);
  validateDeck(list, pool, settings);
  assert.equal(JSON.stringify([list, settings]), snapshot);
});

test('validate: needs a pool', () => {
  assert.throws(() => validateDeck(legalList(), null, SETTINGS), /carte non disponibile/);
});

test('validate: parse + resolve + validate of a pasted Arena export', () => {
  const text = [
    'Deck',
    '12 Island (EOE) 263',
    '12 Swamp (EOE) 264',
    '4 Annul (EOE) 49',
    '4 Balemurk Leech (DSK) 1',
    '2 Bottomless Pool (DSK) 43',
    '2 Locker Room (DSK) 43',
    '4 Bounce Off (DFT) 39',
    '4 Cackling Slasher (DSK) 85',
    '4 Clammy Prowler (DSK) 45',
    '4 Comet Crawler (EOE) 90',
    '4 Dark Endurance (EOE) 91',
    '4 Lightning Bolt (M10) 146',
    '',
    'Sideboard',
    '4 Get Out (DSK) 60',
    '2 Annul (EOE) 49',
  ].join('\r\n');
  const parsed = parseDecklist(text);
  assert.deepEqual(parsed.errors, []);
  const resolved = resolveDecklist(parsed, pool);
  const result = validateDeck(resolved, pool, SETTINGS);
  assert.equal(result.mainCount, 60);
  assert.equal(result.sideCount, 6);
  assert.deepEqual(codes(result), ['TOO_MANY_COPIES', 'UNKNOWN_CARD']);
  assert.equal(result.errors[0].message, 'Annul: 6 copie tra main e sideboard, il massimo è 4.');
  assert.equal(result.errors[1].message, `Riga 13: "Lightning Bolt" non è tra le comuni e non comuni di ${SET_LIST}.`);
});
