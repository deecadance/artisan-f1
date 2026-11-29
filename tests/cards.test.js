import { test, assert } from './harness.js';
import bundled from '../data/cardpool.js';
import {
  normalizeName, createPool, loadPool, imageUrl, scryfallSearchUrl, cardCategory,
  CATEGORY_ORDER, CATEGORY_LABELS,
} from '../js/logic/cards.js';

const pool = createPool(bundled);
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// normalizeName

test('normalizeName: lower case, trimmed, collapsed spaces (tabs, NBSP)', () => {
  assert.equal(normalizeName('  Bottomless   Pool  '), 'bottomless pool');
  assert.equal(normalizeName('Bottomless\tPool\xA0'), 'bottomless pool');
  assert.equal(normalizeName('ANNUL'), 'annul');
});

test('normalizeName: strips diacritics (NFKD) and maps æ/Æ to ae', () => {
  assert.equal(normalizeName('Lim-D\xFBl the Necromancer'), 'lim-dul the necromancer');
  assert.equal(normalizeName('J\xF6tun Grunt'), 'jotun grunt');
  assert.equal(normalizeName('\xC6ther Vial'), 'aether vial');
  assert.equal(normalizeName('\xC6therize'), 'aetherize');
  assert.equal(normalizeName('S\xE9ance'), 'seance');
  assert.equal(normalizeName('Se\u{301}ance'), 'seance', 'decomposed accent');
  assert.equal(normalizeName('\u{FF21}\u{FF2E}\u{FF2E}\u{FF35}\u{FF2C}'), 'annul', 'full-width letters');
});

test('normalizeName: curly quotes, acute accents and backticks become straight quotes', () => {
  const expected = "derelict attic // widow's walk";
  assert.equal(normalizeName('Derelict Attic // Widow\u{2019}s Walk'), expected);
  assert.equal(normalizeName('Derelict Attic // Widow\u{2018}s Walk'), expected);
  assert.equal(normalizeName('Derelict Attic // Widow\u{2BC}s Walk'), expected);
  assert.equal(normalizeName('Derelict Attic // Widow\xB4s Walk'), expected);
  assert.equal(normalizeName('Derelict Attic // Widow`s Walk'), expected);
  assert.equal(normalizeName('\u{201C}Ach! Hans, Run!\u{201D}'), '"ach! hans, run!"');
});

test('normalizeName: en and em dashes become hyphens', () => {
  assert.equal(normalizeName('Altanak, the Thrice\u{2013}Called'), 'altanak, the thrice-called');
  assert.equal(normalizeName('Altanak, the Thrice\u{2014}Called'), 'altanak, the thrice-called');
  assert.equal(normalizeName('Altanak, the Thrice\u{2011}Called'), 'altanak, the thrice-called', 'non-breaking hyphen');
});

test('normalizeName: any "/" or "//" face separator becomes " // "', () => {
  const expected = 'bottomless pool // locker room';
  for (const v of [
    'Bottomless Pool // Locker Room', 'Bottomless Pool/Locker Room', 'Bottomless Pool / Locker Room',
    'Bottomless Pool//Locker Room', 'Bottomless Pool ///  Locker Room',
  ]) {
    assert.equal(normalizeName(v), expected, v);
  }
});

test('normalizeName: non-string input', () => {
  assert.equal(normalizeName(null), '');
  assert.equal(normalizeName(undefined), '');
  assert.equal(normalizeName(42), '42');
});

// ---------------------------------------------------------------------------------------------
// createPool

test('createPool: bundled pool metadata', () => {
  assert.equal(pool.size, 568);
  assert.equal(pool.size, bundled.cards.length);
  assert.deepEqual(pool.sets, ['dsk', 'dft', 'eoe']);
  assert.deepEqual(pool.setNames, {
    dsk: 'Duskmourn: House of Horror', dft: 'Aetherdrift', eoe: 'Edge of Eternities',
  });
  assert.equal(pool.all().length, 568);
});

test('createPool: lookup by name ignores case, spacing and returns the PoolCard', () => {
  const card = pool.lookup('Annul');
  assert.ok(card);
  assert.equal(card.name, 'Annul');
  assert.equal(card.set, 'eoe');
  assert.equal(card.rarity, 'uncommon');
  assert.equal(pool.lookup('  aNNul '), card);
  assert.equal(pool.lookup('Island').basic, true);
  assert.equal(pool.lookup('Island').anyNumber, false);
});

test('createPool: Rooms match the full name, either door, either separator, reversed doors', () => {
  const room = pool.lookup('Bottomless Pool // Locker Room');
  assert.ok(room);
  assert.deepEqual(room.faces, ['Bottomless Pool', 'Locker Room']);
  for (const v of [
    'Bottomless Pool', 'Locker Room', 'bottomless pool/locker room', 'Bottomless Pool / Locker Room',
    'Locker Room // Bottomless Pool', 'BOTTOMLESS POOL//LOCKER ROOM',
  ]) {
    assert.equal(pool.lookup(v), room, v);
  }
});

test('createPool: apostrophes (straight, curly, missing) in full names and door names', () => {
  const attic = pool.lookup("Derelict Attic // Widow's Walk");
  assert.ok(attic);
  assert.equal(pool.lookup('Derelict Attic // Widow\u{2019}s Walk'), attic);
  assert.equal(pool.lookup('Widow\u{2019}s Walk'), attic);
  assert.equal(pool.lookup('Widows Walk'), attic, 'punctuation-insensitive fallback');
  assert.equal(pool.lookup("Painter's Studio").name, "Painter's Studio // Defaced Gallery");
  assert.equal(pool.lookup('Duskmourn\u{2019}s Domination').name, "Duskmourn's Domination");
  assert.equal(pool.lookup("Let's Play a Game").name, "Let's Play a Game");
  assert.equal(pool.lookup('Altanak the Thrice Called').name, 'Altanak, the Thrice-Called');
});

test('createPool: unknown or invalid names return null and has() is false', () => {
  assert.equal(pool.lookup('Lightning Bolt'), null);
  assert.equal(pool.lookup(''), null);
  assert.equal(pool.lookup('   '), null);
  assert.equal(pool.lookup(null), null);
  assert.equal(pool.lookup(undefined), null);
  assert.equal(pool.lookup(42), null);
  assert.equal(pool.lookup('Bottomless Pool // Lightning Bolt'), null);
  assert.equal(pool.lookup('Bottomless Pool // Annul'), null, 'parts of different cards');
  assert.equal(pool.lookup('Annul // Annul'), null, 'only multi-face cards have faces');
  assert.equal(pool.has('Lightning Bolt'), false);
  assert.equal(pool.has('Locker Room'), true);
  assert.equal(pool.has('annul'), true);
});

test('createPool: all() returns a fresh copy and cards are frozen copies of the input', () => {
  const list = pool.all();
  list.pop();
  assert.equal(pool.all().length, 568);
  assert.notEqual(pool.all(), pool.all());
  const card = pool.lookup('Annul');
  assert.ok(Object.isFrozen(card));
  assert.ok(Object.isFrozen(pool));
  assert.ok(Object.isFrozen(pool.lookup('Locker Room').faces));
  const source = bundled.cards.find((c) => c.name === 'Annul');
  assert.notEqual(card, source);
  assert.deepEqual(card, source);
  assert.equal(Object.isFrozen(source), false, 'the input data must not be frozen');
});

test('createPool: does not modify the input data', () => {
  const data = {
    sets: ['tst'],
    setNames: { tst: 'Test Set' },
    cards: [
      { name: 'Front Face // Back Face', faces: ['Front Face', 'Back Face'], set: 'tst', rarity: 'common', type: 'Sorcery // Sorcery', id: 'a1' },
      { name: 'Plain Card', set: 'tst', rarity: 'common', type: 'Instant', id: 'b2' },
    ],
  };
  const snapshot = JSON.stringify(data);
  const p = createPool(data);
  assert.equal(JSON.stringify(data), snapshot);
  assert.equal(p.size, 2);
  assert.equal(Object.isFrozen(data.cards[0]), false);
  assert.equal(Object.isFrozen(data.cards[0].faces), false);
});

test('createPool: full names win over face names, front faces over back faces', () => {
  const p = createPool({
    sets: ['tst'],
    setNames: { tst: 'Test Set' },
    cards: [
      { name: 'Gamma // Alpha', faces: ['Gamma', 'Alpha'], set: 'tst', rarity: 'common', type: 'Instant // Instant', id: 'c1' },
      { name: 'Alpha', set: 'tst', rarity: 'common', type: 'Instant', id: 'c2' },
      { name: 'Delta // Gamma', faces: ['Delta', 'Gamma'], set: 'tst', rarity: 'common', type: 'Sorcery // Sorcery', id: 'c3' },
    ],
  });
  assert.equal(p.lookup('Alpha').id, 'c2', 'full name beats a back face');
  assert.equal(p.lookup('Gamma').id, 'c1', 'front face beats a back face');
  assert.equal(p.lookup('Delta').id, 'c3');
  assert.equal(p.lookup('Delta // Gamma').id, 'c3');
});

test('createPool: punctuation-insensitive fallback only when unambiguous', () => {
  const p = createPool({
    sets: ['tst'],
    cards: [
      { name: 'Ab-c', set: 'tst', rarity: 'common', type: 'Instant', id: 'd1' },
      { name: 'Abc', set: 'tst', rarity: 'common', type: 'Instant', id: 'd2' },
      { name: "Widow's Walk", set: 'tst', rarity: 'common', type: 'Instant', id: 'd3' },
    ],
  });
  assert.equal(p.lookup('ab-c').id, 'd1');
  assert.equal(p.lookup('ABC').id, 'd2');
  assert.equal(p.lookup('A B C'), null, 'ambiguous loose key');
  assert.equal(p.lookup('widows walk').id, 'd3');
});

test('createPool: derives faces from " // " names, set list and set names when missing', () => {
  const p = createPool({
    cards: [
      { name: 'Fire // Ice', set: 'tst', rarity: 'uncommon', type: 'Instant // Instant', id: 'e1' },
      { name: 'Other', set: 'xyz', rarity: 'common', type: 'Instant', id: 'e2' },
    ],
  });
  assert.deepEqual(p.sets, ['tst', 'xyz']);
  assert.deepEqual(p.setNames, { tst: 'TST', xyz: 'XYZ' });
  assert.equal(p.lookup('Ice').id, 'e1');
  assert.equal(p.lookup('Fire').id, 'e1');
});

test('createPool: rejects invalid data with an Italian message', () => {
  assert.throws(() => createPool(null), /non valido/);
  assert.throws(() => createPool({}), /non valido/);
  assert.throws(() => createPool({ cards: 'nope' }), /non valido/);
});

// ---------------------------------------------------------------------------------------------
// URLs

test('imageUrl: Scryfall CDN front image, default "normal"', () => {
  const card = pool.lookup('Abandoned Campground');
  assert.equal(
    imageUrl(card),
    'https://cards.scryfall.io/normal/front/e/e/ee0565f5-ebdb-43f9-bbb4-0485b1968937.jpg'
  );
  assert.equal(
    imageUrl(card, 'small'),
    'https://cards.scryfall.io/small/front/e/e/ee0565f5-ebdb-43f9-bbb4-0485b1968937.jpg'
  );
  assert.equal(
    imageUrl(card, 'art_crop'),
    'https://cards.scryfall.io/art_crop/front/e/e/ee0565f5-ebdb-43f9-bbb4-0485b1968937.jpg'
  );
  assert.equal(
    imageUrl(card, 'png'),
    'https://cards.scryfall.io/png/front/e/e/ee0565f5-ebdb-43f9-bbb4-0485b1968937.png'
  );
});

test('imageUrl: empty string without a card id', () => {
  assert.equal(imageUrl(null), '');
  assert.equal(imageUrl({}), '');
  assert.equal(imageUrl({ id: '' }), '');
});

test('scryfallSearchUrl: exact-name search, encoded', () => {
  assert.equal(scryfallSearchUrl('Annul'), 'https://scryfall.com/search?q=!%22Annul%22');
  assert.equal(
    scryfallSearchUrl("Let's Play a Game"),
    `https://scryfall.com/search?q=${encodeURIComponent('!"Let\'s Play a Game"')}`
  );
  const room = pool.lookup('Locker Room');
  assert.equal(
    scryfallSearchUrl(room),
    `https://scryfall.com/search?q=${encodeURIComponent('!"Bottomless Pool // Locker Room"')}`
  );
});

// ---------------------------------------------------------------------------------------------
// Categories

test('cardCategory: real cards of the pool', () => {
  const cases = {
    'Acrobatic Cheerleader': 'creature',
    Aetherjacket: 'creature', // Artifact Creature
    'Fear of Isolation': 'creature', // Enchantment Creature
    'Alpharael, Dreaming Acolyte': 'creature', // Legendary Creature
    Annul: 'instant',
    'Ancient Vendetta': 'sorcery',
    'Aether Syphon': 'artifact',
    'Air Response Unit': 'artifact', // Vehicle
    'Cracked Skull': 'enchantment', // Aura
    'Bottomless Pool // Locker Room': 'enchantment', // Room
    'Abandoned Campground': 'land',
    Island: 'land', // Basic Land
  };
  for (const [name, category] of Object.entries(cases)) {
    assert.equal(cardCategory(pool.lookup(name)), category, name);
  }
});

test('cardCategory: precedence Land > Creature > Planeswalker > Battle > Instant > Sorcery > Artifact > Enchantment', () => {
  assert.equal(cardCategory({ type: 'Land Creature — Forest Dryad' }), 'land');
  assert.equal(cardCategory({ type: 'Artifact Land' }), 'land');
  assert.equal(cardCategory({ type: 'Legendary Planeswalker — Jace' }), 'planeswalker');
  assert.equal(cardCategory({ type: 'Creature Planeswalker' }), 'creature');
  assert.equal(cardCategory({ type: 'Battle — Siege' }), 'battle');
  assert.equal(cardCategory({ type: 'Kindred Instant — Elf' }), 'instant');
  assert.equal(cardCategory({ type: 'Tribal Sorcery — Goblin' }), 'sorcery');
  assert.equal(cardCategory({ type: 'Legendary Enchantment Artifact' }), 'artifact');
  assert.equal(cardCategory({ type: 'Enchantment — Shrine' }), 'enchantment');
});

test('cardCategory: uses the front face and ignores subtypes', () => {
  assert.equal(cardCategory({ type: 'Sorcery // Land' }), 'sorcery');
  assert.equal(cardCategory({ type: 'Land // Creature — Elf' }), 'land');
  assert.equal(cardCategory({ type: 'Enchantment — Creature Land' }), 'enchantment');
  assert.equal(cardCategory({ type: 'Enchantment - Creature' }), 'enchantment', 'plain hyphen separator');
  assert.equal(cardCategory('Creature — Human Rogue'), 'creature', 'accepts a type line');
});

test('cardCategory: anything else is "other"', () => {
  assert.equal(cardCategory({ type: 'Scheme' }), 'other');
  assert.equal(cardCategory({ type: 'Conspiracy' }), 'other');
  assert.equal(cardCategory({ type: '' }), 'other');
  assert.equal(cardCategory({}), 'other');
  assert.equal(cardCategory(null), 'other');
  assert.equal(cardCategory(undefined), 'other');
});

test('CATEGORY_ORDER and CATEGORY_LABELS (Italian plural)', () => {
  assert.deepEqual(CATEGORY_ORDER, [
    'creature', 'planeswalker', 'battle', 'instant', 'sorcery', 'artifact', 'enchantment', 'land', 'other',
  ]);
  assert.deepEqual(CATEGORY_LABELS, {
    creature: 'Creature',
    planeswalker: 'Planeswalker',
    battle: 'Battaglie',
    instant: 'Istantanei',
    sorcery: 'Stregonerie',
    artifact: 'Artefatti',
    enchantment: 'Incantesimi',
    land: 'Terre',
    other: 'Altro',
  });
  assert.ok(Object.isFrozen(CATEGORY_ORDER));
  assert.ok(Object.isFrozen(CATEGORY_LABELS));
  for (const card of pool.all()) assert.ok(CATEGORY_ORDER.includes(cardCategory(card)), card.name);
});

// ---------------------------------------------------------------------------------------------
// loadPool: bundled sets

test('loadPool: bundled sets (any order/case, or none) give the memoised bundled pool', async () => {
  const a = await loadPool(['dsk', 'dft', 'eoe']);
  assert.equal(a.size, 568);
  assert.deepEqual(a.sets, ['dsk', 'dft', 'eoe']);
  assert.equal(await loadPool(['EOE', 'dsk', 'DFT']), a);
  assert.equal(await loadPool(['eoe', 'eoe', 'dft', 'dsk']), a, 'duplicates ignored');
  assert.equal(await loadPool('dsk, dft, eoe'), a);
  assert.equal(await loadPool(), a);
  assert.equal(await loadPool([]), a);
});

test('loadPool: invalid set codes are rejected in Italian', async () => {
  await assert.rejects(() => loadPool(['d$k']), /Codice set non valido/);
});

// ---------------------------------------------------------------------------------------------
// loadPool: other sets through an injected fake Scryfall (no real network in tests)

function printing(over) {
  return {
    object: 'card',
    id: 'aa000000-0000-0000-0000-000000000000',
    name: 'Test Card',
    set: 'tst',
    set_name: 'Test Set',
    rarity: 'common',
    booster: true,
    cmc: 2,
    colors: ['U'],
    type_line: 'Creature — Test',
    mana_cost: '{1}{U}',
    oracle_text: '',
    ...over,
  };
}

function scryfallPages() {
  return [
    {
      object: 'list',
      has_more: true,
      next_page: 'https://api.scryfall.com/cards/search?page=2&q=whatever',
      data: [
        printing({ name: 'Alpha Card', id: 'a1000000-0000-0000-0000-000000000000', rarity: 'uncommon' }),
        printing({ name: 'Alpha Card', id: 'a2000000-0000-0000-0000-000000000000', rarity: 'common' }),
        printing({ name: 'Beta Card', id: 'b1000000-0000-0000-0000-000000000000', set: 'tst2', set_name: 'Second Set', rarity: 'common' }),
        printing({ name: 'Beta Card', id: 'b2000000-0000-0000-0000-000000000000', set: 'tst', rarity: 'common' }),
        printing({ name: 'Promo Only', id: 'c1000000-0000-0000-0000-000000000000', booster: false }),
        printing({ name: 'Rare Card', id: 'c2000000-0000-0000-0000-000000000000', rarity: 'rare' }),
        printing({ name: 'Other Set Card', id: 'c3000000-0000-0000-0000-000000000000', set: 'zzz' }),
      ],
    },
    {
      object: 'list',
      has_more: false,
      data: [
        printing({
          name: 'Day Side // Night Side',
          id: 'd1000000-0000-0000-0000-000000000000',
          set: 'tst2',
          set_name: 'Second Set',
          colors: undefined,
          mana_cost: undefined,
          oracle_text: undefined,
          type_line: 'Creature — Wolf // Creature — Werewolf',
          card_faces: [
            { name: 'Day Side', mana_cost: '{1}{G}', colors: ['G'], type_line: 'Creature — Wolf', oracle_text: 'Daybound' },
            { name: 'Night Side', mana_cost: '', colors: ['R'], type_line: 'Creature — Werewolf', oracle_text: 'Nightbound' },
          ],
        }),
        printing({ name: 'Plains', id: 'e1000000-0000-0000-0000-000000000000', type_line: 'Basic Land — Plains', colors: [], mana_cost: '', cmc: 0 }),
        printing({
          name: 'Relentless Critters',
          id: 'f1000000-0000-0000-0000-000000000000',
          colors: ['B', 'W'],
          oracle_text: 'A deck can have any number of cards named Relentless Critters.',
        }),
      ],
    },
  ];
}

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    if (typeof r === 'number') {
      return { ok: r >= 200 && r < 300, status: r, json: async () => ({ object: 'error', status: r }) };
    }
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(r)) };
  };
  fn.calls = calls;
  return fn;
}

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
  };
}

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

test('loadPool: downloads other sets from Scryfall (query, headers, pages, 120 ms pause)', async () => {
  const fetch = fakeFetch(scryfallPages());
  const waits = [];
  const storage = memoryStorage();
  const p = await loadPool(['TST', 'tst2'], { fetch, storage, now: NOW, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(fetch.calls.length, 2);
  const first = fetch.calls[0];
  assert.ok(first.url.startsWith('https://api.scryfall.com/cards/search?'), first.url);
  assert.match(first.url, /unique=prints/);
  const q = new URL(first.url).searchParams.get('q');
  assert.equal(q, '(set:tst or set:tst2) (rarity:common or rarity:uncommon) game:paper');
  assert.equal(first.init.headers.Accept, 'application/json');
  assert.equal(fetch.calls[1].url, 'https://api.scryfall.com/cards/search?page=2&q=whatever');
  assert.deepEqual(waits, [120]);
  assert.deepEqual(p.sets, ['tst', 'tst2']);
  assert.deepEqual(p.setNames, { tst: 'Test Set', tst2: 'Second Set' });
});

test('loadPool: keeps booster commons/uncommons of the sets, one per name preferring common', async () => {
  const fetch = fakeFetch(scryfallPages());
  const p = await loadPool(['tst', 'tst2'], { fetch, storage: memoryStorage(), now: NOW, sleep: async () => {} });
  assert.deepEqual(
    p.all().map((c) => c.name),
    ['Alpha Card', 'Beta Card', 'Day Side // Night Side', 'Plains', 'Relentless Critters']
  );
  assert.equal(p.lookup('Alpha Card').id, 'a2000000-0000-0000-0000-000000000000', 'common beats uncommon');
  assert.equal(p.lookup('Alpha Card').rarity, 'common');
  assert.equal(p.lookup('Beta Card').set, 'tst', 'same rarity: first set of the league wins');
  assert.equal(p.lookup('Promo Only'), null, 'non-booster printing');
  assert.equal(p.lookup('Rare Card'), null);
  assert.equal(p.lookup('Other Set Card'), null);
});

test('loadPool: maps Scryfall cards to the PoolCard shape like build-cardpool.ps1', async () => {
  const fetch = fakeFetch(scryfallPages());
  const p = await loadPool(['tst', 'tst2'], { fetch, storage: memoryStorage(), now: NOW, sleep: async () => {} });
  assert.deepEqual(p.lookup('Night Side'), {
    name: 'Day Side // Night Side',
    faces: ['Day Side', 'Night Side'],
    set: 'tst2',
    rarity: 'common',
    cmc: 2,
    colors: 'RG',
    type: 'Creature — Wolf // Creature — Werewolf',
    cost: '{1}{G}',
    id: 'd1000000-0000-0000-0000-000000000000',
    basic: false,
    anyNumber: false,
  });
  assert.deepEqual(p.lookup('Plains'), {
    name: 'Plains', set: 'tst', rarity: 'common', cmc: 0, colors: '', type: 'Basic Land — Plains',
    cost: '', id: 'e1000000-0000-0000-0000-000000000000', basic: true, anyNumber: false,
  });
  const critters = p.lookup('Relentless Critters');
  assert.equal(critters.anyNumber, true);
  assert.equal(critters.colors, 'WB', 'WUBRG order');
  assert.equal(critters.cost, '{1}{U}');
});

test('loadPool: caches the download for 7 days under "af1.pool.<sets>"', async () => {
  const storage = memoryStorage();
  await loadPool(['tst2', 'tst'], { fetch: fakeFetch(scryfallPages()), storage, now: NOW, sleep: async () => {} });
  const raw = storage.data['af1.pool.tst,tst2'];
  assert.ok(raw, `cache keys: ${Object.keys(storage.data).join(', ')}`);
  const entry = JSON.parse(raw);
  assert.equal(entry.savedAt, NOW);
  assert.equal(entry.data.cards.length, 5);
  assert.equal(entry.data.generatedAt, '2026-11-29');

  const offline = fakeFetch([new TypeError('Failed to fetch')]);
  const cached = await loadPool(['tst', 'tst2'], { fetch: offline, storage, now: NOW + 6 * DAY, sleep: async () => {} });
  assert.equal(offline.calls.length, 0, 'served from the cache');
  assert.equal(cached.size, 5);
  assert.deepEqual(cached.sets, ['tst', 'tst2'], 'requested order kept');
  assert.equal(cached.lookup('Night Side').name, 'Day Side // Night Side');
});

test('loadPool: an expired cache is refreshed; if Scryfall fails the stale copy is used', async () => {
  const storage = memoryStorage();
  await loadPool(['tst', 'tst2'], { fetch: fakeFetch(scryfallPages()), storage, now: NOW, sleep: async () => {} });

  const offline = fakeFetch([new TypeError('Failed to fetch')]);
  const stale = await loadPool(['tst', 'tst2'], { fetch: offline, storage, now: NOW + 8 * DAY, sleep: async () => {} });
  assert.equal(offline.calls.length, 1, 'tried to refresh');
  assert.equal(stale.size, 5);

  const pages = scryfallPages();
  pages[1].data = pages[1].data.slice(0, 1);
  const online = fakeFetch(pages);
  const fresh = await loadPool(['tst', 'tst2'], { fetch: online, storage, now: NOW + 8 * DAY, sleep: async () => {} });
  assert.equal(online.calls.length, 2);
  assert.equal(fresh.size, 3);
  assert.equal(JSON.parse(storage.data['af1.pool.tst,tst2']).savedAt, NOW + 8 * DAY);
});

test('loadPool: works when localStorage throws (disabled or full)', async () => {
  const broken = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
    removeItem: () => { throw new Error('SecurityError'); },
  };
  const p = await loadPool(['tst', 'tst2'], { fetch: fakeFetch(scryfallPages()), storage: broken, now: NOW, sleep: async () => {} });
  assert.equal(p.size, 5);
  const garbage = memoryStorage({ 'af1.pool.tst,tst2': '{not json' });
  const q = await loadPool(['tst', 'tst2'], { fetch: fakeFetch(scryfallPages()), storage: garbage, now: NOW, sleep: async () => {} });
  assert.equal(q.size, 5);
});

test('loadPool: network and HTTP failures reject with Italian messages', async () => {
  const opts = (fetch) => ({ fetch, storage: memoryStorage(), now: NOW, sleep: async () => {} });
  await assert.rejects(() => loadPool(['tst'], opts(fakeFetch([new TypeError('Failed to fetch')]))), /Impossibile contattare Scryfall/);
  await assert.rejects(() => loadPool(['tst'], opts(fakeFetch([500]))), /Scryfall ha risposto con un errore \(500\)/);
  await assert.rejects(() => loadPool(['tst'], opts(fakeFetch([429]))), /Troppe richieste/);
  await assert.rejects(() => loadPool(['tst'], opts(fakeFetch([400]))), /codici dei set/);
  await assert.rejects(() => loadPool(['tst'], opts(fakeFetch([404]))), /Nessuna carta comune o non comune trovata per TST/);
  const broken = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } });
  await assert.rejects(() => loadPool(['tst'], opts(broken)), /non leggibile/);
});

test('loadPool: a 404 after the first page is an error, not a truncated pool', async () => {
  const pages = scryfallPages();
  const fetch = fakeFetch([pages[0], 404]);
  await assert.rejects(
    () => loadPool(['tst', 'tst2'], { fetch, storage: memoryStorage(), now: NOW, sleep: async () => {} }),
    /errore \(404\)/
  );
  assert.equal(fetch.calls.length, 2);
});

test('loadPool: a set without results is reported by code', async () => {
  const pages = [{ object: 'list', has_more: false, data: [printing({ name: 'Only Tst' })] }];
  await assert.rejects(
    () => loadPool(['tst', 'nope'], { fetch: fakeFetch(pages), storage: memoryStorage(), now: NOW, sleep: async () => {} }),
    /NOPE/
  );
});

test('loadPool: never follows a next_page outside api.scryfall.com', async () => {
  const pages = [{
    object: 'list',
    has_more: true,
    next_page: 'https://evil.example.com/cards',
    data: [printing({ name: 'Only Tst' })],
  }];
  const fetch = fakeFetch(pages);
  const p = await loadPool(['tst'], { fetch, storage: memoryStorage(), now: NOW, sleep: async () => {} });
  assert.equal(fetch.calls.length, 1);
  assert.equal(p.size, 1);
});
