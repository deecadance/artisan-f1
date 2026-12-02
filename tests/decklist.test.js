import { test, assert } from './harness.js';
import bundled from '../data/cardpool.js';
import { createPool } from '../js/logic/cards.js';
import {
  parseDecklist, resolveDecklist, serializeDecklist, canonicalText, countCards, isCardEntry, cardEntries,
} from '../js/logic/decklist.js';
import { sha256Hex, fingerprintDecklist, shortFingerprint } from '../js/logic/hash.js';

const pool = createPool(bundled);

// Compact views of the parser output.
const names = (entries) => entries.map((e) => `${e.qty} ${e.name}`);
const lines = (notes) => notes.map((n) => n.line);

// ---------------------------------------------------------------------------------------------
// parseDecklist: real export formats

test('parse: Arena/Endstep export with Deck/Sideboard headers and (SET) number suffixes', () => {
  const text = [
    'Deck',
    '4 Annul (EOE) 49',
    '4 Bottomless Pool // Locker Room (DSK) 43',
    '24 Island (EOE) 263',
    '',
    'Sideboard',
    '2 Get Out (DSK) 60',
  ].join('\n');
  const parsed = parseDecklist(text);
  assert.deepEqual(parsed.main, [
    { name: 'Annul', qty: 4, line: 2 },
    { name: 'Bottomless Pool // Locker Room', qty: 4, line: 3 },
    { name: 'Island', qty: 24, line: 4 },
  ]);
  assert.deepEqual(parsed.side, [{ name: 'Get Out', qty: 2, line: 7 }]);
  assert.deepEqual(parsed.ignored, []);
  assert.deepEqual(parsed.errors, []);
});

test('parse: Arena "About" + "Name" header block is ignored', () => {
  const text = 'About\nName My deck\n\nDeck\n4 Annul (EOE) 49\n\nSideboard\n1 Get Out (DSK) 60\n';
  const parsed = parseDecklist(text);
  assert.deepEqual(names(parsed.main), ['4 Annul']);
  assert.deepEqual(names(parsed.side), ['1 Get Out']);
  assert.deepEqual(parsed.ignored, [{ line: 2, text: 'Name My deck', message: 'Sezione "About" ignorata.' }]);
  assert.deepEqual(parsed.errors, []);
});

test('parse: the "About" block ends at a blank line even when the "Deck" header is missing', () => {
  const parsed = parseDecklist('About\nName My deck\n\n4 Annul\n\n4 Gravkill\n\nSideboard\n2 Get Out');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Gravkill']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
  assert.deepEqual(lines(parsed.ignored), [2]);
});

test('parse: Moxfield plain text, sideboard after the blank line', () => {
  const parsed = parseDecklist('4 Annul\n4 Bottomless Pool // Locker Room\n\n2 Get Out\n1 Island');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Bottomless Pool // Locker Room']);
  assert.deepEqual(parsed.side, [{ name: 'Get Out', qty: 2, line: 4 }, { name: 'Island', qty: 1, line: 5 }]);
  assert.deepEqual(parsed.errors, []);
});

test('parse: "SIDEBOARD:" header (Moxfield text export)', () => {
  const parsed = parseDecklist("4 Annul\n4 Get Out\n\nSIDEBOARD:\n2 Duskmourn's Domination\n");
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Get Out']);
  assert.deepEqual(names(parsed.side), ["2 Duskmourn's Domination"]);
});

test('parse: MTGO style (quantity + name, blank line, sideboard)', () => {
  const text = '20 Island\n4 Annul\n4 Clammy Prowler\n\n3 Get Out\n2 Gravkill\n';
  const parsed = parseDecklist(text);
  assert.deepEqual(names(parsed.main), ['20 Island', '4 Annul', '4 Clammy Prowler']);
  assert.deepEqual(names(parsed.side), ['3 Get Out', '2 Gravkill']);
  assert.deepEqual(lines(parsed.side), [5, 6]);
});

test('parse: "4x Name", "4X Name", "4 x Name" quantities; names starting with X keep it', () => {
  const parsed = parseDecklist('4x Annul\n2X Get Out\n1 x Island\n3 Xenagos, the Reveler\n2x Xira Arien');
  assert.deepEqual(names(parsed.main), [
    '4 Annul', '2 Get Out', '1 Island', '3 Xenagos, the Reveler', '2 Xira Arien',
  ]);
  assert.deepEqual(parsed.errors, []);
});

test('parse: "SB: 2 Name" lines go to the sideboard wherever they are', () => {
  const parsed = parseDecklist('4 Annul\nSB: 2 Get Out\nsb:1 Island\n4 Gravkill');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Gravkill']);
  assert.deepEqual(names(parsed.side), ['2 Get Out', '1 Island']);
});

test('parse: deckstats style ("//Main", "//Sideboard" and SB: lines)', () => {
  const parsed = parseDecklist('//Main\n4 Annul\n\n4 Gravkill\n//Sideboard\nSB: 2 Get Out\n');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Gravkill']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
  assert.deepEqual(parsed.ignored, []);
});

test('parse: foil and etched markers (*F*, *E*)', () => {
  const parsed = parseDecklist('1 Annul (EOE) 49 *F*\n1 Get Out *E*\n2 Gravkill *f*');
  assert.deepEqual(names(parsed.main), ['1 Annul', '1 Get Out', '2 Gravkill']);
});

test('parse: Moxfield "#tag" and "^tag^" annotations', () => {
  const parsed = parseDecklist([
    '1 Annul (EOE) 49 *F* ^Have,#37d67a^ #Removal #!Counterspell',
    '1 Get Out (DSK) 60 #Bounce ^Want,#ff0000^',
    '2 Gravkill #Removal',
    '3 Island ^Proxy',
  ].join('\n'));
  assert.deepEqual(names(parsed.main), ['1 Annul', '1 Get Out', '2 Gravkill', '3 Island']);
});

test('parse: set/collector suffixes "(DSK) 123", "[DSK]", "(dsk) 123a", "(PLST) DSK-123"', () => {
  const parsed = parseDecklist([
    '1 Annul (PLST) EOE-49',
    '1 Get Out [DSK]',
    '1 Gravkill (eoe) 123a',
    '1 Island (EOE)',
    '1 Clammy Prowler (DSK)45',
    '1 Comet Crawler [EOE:88]',
    '1 Dark Endurance (EOE) ★12',
    '1 Depressurize (EOE) 93 (Foil)',
  ].join('\n'));
  assert.deepEqual(parsed.main.map((e) => e.name), [
    'Annul', 'Get Out', 'Gravkill', 'Island', 'Clammy Prowler', 'Comet Crawler', 'Dark Endurance', 'Depressurize',
  ]);
  const onlySuffix = parseDecklist('4 (DSK) 123');
  assert.deepEqual(onlySuffix.main, []);
  assert.match(onlySuffix.errors[0].message, /Nome della carta mancante/);
});

test('parse: Windows CRLF, tabs, UTF-8 BOM and old-Mac CR', () => {
  const parsed = parseDecklist('\u{FEFF}Deck\r\n4\tAnnul\r\n2 \t Get  Out\r\n\r\nSideboard\r\n1 Island\r\n');
  assert.deepEqual(parsed.main, [{ name: 'Annul', qty: 4, line: 2 }, { name: 'Get Out', qty: 2, line: 3 }]);
  assert.deepEqual(parsed.side, [{ name: 'Island', qty: 1, line: 6 }]);
  assert.deepEqual(parsed.errors, []);
  const mac = parseDecklist('4 Annul\r\r2 Get Out');
  assert.deepEqual(names(mac.main), ['4 Annul']);
  assert.deepEqual(mac.side, [{ name: 'Get Out', qty: 2, line: 3 }]);
});

test('parse: curly apostrophes are kept as typed (resolution normalises them)', () => {
  const parsed = parseDecklist('4 Duskmourn\u{2019}s Domination\n2 Derelict Attic // Widow\u{2019}s Walk');
  assert.deepEqual(parsed.main.map((e) => e.name), ['Duskmourn\u{2019}s Domination', 'Derelict Attic // Widow\u{2019}s Walk']);
  const resolved = resolveDecklist(parsed, pool);
  assert.deepEqual(resolved.main, [
    { name: "Derelict Attic // Widow's Walk", qty: 2 },
    { name: "Duskmourn's Domination", qty: 4 },
  ]);
  assert.deepEqual(resolved.unknown, []);
});

test('parse: Commander, Companion and Maybeboard sections are ignored', () => {
  const text = [
    'Commander',
    '1 Alpharael, Dreaming Acolyte (EOE) 1',
    '',
    'Companion',
    '1 Caelorna, Coral Tyrant',
    '',
    'Deck',
    '4 Annul',
    '',
    'Sideboard',
    '2 Get Out',
    '',
    'Maybeboard',
    '1 Glimmerburst',
    '',
    '1 Gravkill',
  ].join('\n');
  const parsed = parseDecklist(text);
  assert.deepEqual(names(parsed.main), ['4 Annul']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
  assert.deepEqual(lines(parsed.ignored), [2, 5, 14, 16]);
  assert.equal(parsed.ignored[0].message, 'Sezione "Commander" ignorata.');
  assert.equal(parsed.ignored[1].message, 'Sezione "Companion" ignorata.');
  assert.equal(parsed.ignored[2].message, 'Sezione "Maybeboard" ignorata.');
  assert.equal(parsed.ignored[2].text, '1 Glimmerburst');
  assert.deepEqual(parsed.errors, []);
});

test('parse: Considering and Tokens sections are ignored; without zone headers they end at a blank line', () => {
  const parsed = parseDecklist('Companion\n1 Caelorna, Coral Tyrant\n\n4 Annul\n4 Gravkill\n\n2 Get Out\n\nTokens\n1 Spirit\n\nConsidering:\n1 Island');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Gravkill']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
  assert.deepEqual(lines(parsed.ignored), [2, 10, 13]);
});

test('parse: comments ("//" and "#" at line start) are ignored, "//" inside a name is not a comment', () => {
  const parsed = parseDecklist('// My deck\n# by someone\n4 Annul\n2 Bottomless Pool // Locker Room');
  assert.deepEqual(names(parsed.main), ['4 Annul', '2 Bottomless Pool // Locker Room']);
  assert.deepEqual(parsed.ignored, [
    { line: 1, text: '// My deck', message: 'Commento ignorato.' },
    { line: 2, text: '# by someone', message: 'Commento ignorato.' },
  ]);
});

test('parse: quantity 0 is ignored; quantity > 99 and garbage lines are errors with line numbers', () => {
  const text = '4 Annul\n0 Get Out\n100 Island\nthis is not a card\n4\n3x\n2 *F*\n99 Swamp\n1e3 Plains';
  const parsed = parseDecklist(text);
  assert.deepEqual(names(parsed.main), ['4 Annul', '99 Swamp']);
  assert.deepEqual(parsed.ignored, [{ line: 2, text: '0 Get Out', message: 'Quantità 0: riga ignorata.' }]);
  assert.deepEqual(lines(parsed.errors), [3, 4, 5, 6, 7, 9]);
  assert.equal(parsed.errors[0].text, '100 Island');
  assert.match(parsed.errors[0].message, /Quantità 100 non valida/);
  assert.equal(
    parsed.errors[1].message,
    'Formato non riconosciuto: ogni carta deve iniziare con la quantità (es. «4 Nome carta»).',
    'the editor and the API prefix "Riga N: ", so the message does not start with "Riga"'
  );
  assert.match(parsed.errors[2].message, /Nome della carta mancante/);
  assert.match(parsed.errors[3].message, /Nome della carta mancante/);
  assert.match(parsed.errors[4].message, /Nome della carta mancante/);
  assert.match(parsed.errors[5].message, /^Formato non riconosciuto/);
  assert.ok(parsed.errors.every((e) => !/^Riga\b/.test(e.message)));
});

test('parse: multiple, leading and trailing blank lines', () => {
  const parsed = parseDecklist('\n\n4 Annul\n\n\n2 Get Out\n\n1 Island\n\n\n');
  assert.deepEqual(parsed.main, [{ name: 'Annul', qty: 4, line: 3 }]);
  assert.deepEqual(parsed.side, [{ name: 'Get Out', qty: 2, line: 6 }, { name: 'Island', qty: 1, line: 8 }]);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.ignored, []);
});

test('parse: whitespace-only lines count as blank lines', () => {
  const parsed = parseDecklist('4 Annul\n   \t \n2 Get Out');
  assert.deepEqual(names(parsed.main), ['4 Annul']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
});

test('parse: a list without sideboard', () => {
  const parsed = parseDecklist('4 Annul\n4 Get Out\n');
  assert.deepEqual(names(parsed.main), ['4 Annul', '4 Get Out']);
  assert.deepEqual(parsed.side, []);
});

test('parse: with any explicit main/side header blank lines never switch zone', () => {
  const onlyMain = parseDecklist('Main\n4 Annul\n\n2 Get Out');
  assert.deepEqual(names(onlyMain.main), ['4 Annul', '2 Get Out']);
  assert.deepEqual(onlyMain.side, []);
  const sideLater = parseDecklist('4 Annul\n\n4 Gravkill\nSIDEBOARD:\n2 Get Out');
  assert.deepEqual(names(sideLater.main), ['4 Annul', '4 Gravkill']);
  assert.deepEqual(names(sideLater.side), ['2 Get Out']);
  const sbPrefix = parseDecklist('4 Annul\n\n4 Gravkill\nSB: 2 Get Out');
  assert.deepEqual(names(sbPrefix.main), ['4 Annul', '4 Gravkill']);
});

test('parse: a blank line before any main card does not start the sideboard', () => {
  const parsed = parseDecklist('// header comment\n\n4 Annul\n\n2 Get Out');
  assert.deepEqual(names(parsed.main), ['4 Annul']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
});

test('parse: header variants in any case, with ":" or a count', () => {
  for (const [mainHeader, sideHeader] of [
    ['deck', 'sideboard'], ['MAINBOARD:', 'SIDE:'], ['Main Deck', 'Side Board'], ['Maindeck (60)', 'Sideboard (15)'],
    ['Mainboard: 60', 'SB:'], ['[Main]', '[Sideboard]'], ['# Main', '# Sideboard'], ['Mazzo principale', 'Sideboard'],
    ['Deck (60 cards)', 'Sideboard (15 cards)'], ['Main: 60 carte', 'Sideboard: 15 carte'],
  ]) {
    const parsed = parseDecklist(`${mainHeader}\n4 Annul\n${sideHeader}\n2 Get Out`);
    assert.deepEqual(names(parsed.main), ['4 Annul'], mainHeader);
    assert.deepEqual(names(parsed.side), ['2 Get Out'], sideHeader);
    assert.deepEqual(parsed.errors, [], `${mainHeader} / ${sideHeader}`);
  }
});

test('parse: card-type group headers ("Creatures (4)") are skipped and do not split on blank lines', () => {
  const parsed = parseDecklist('Creatures (4)\n4 Acrobatic Cheerleader\n\nInstants (4)\n4 Annul\n\nLands (20)\n20 Plains');
  assert.deepEqual(names(parsed.main), ['4 Acrobatic Cheerleader', '4 Annul', '20 Plains']);
  assert.deepEqual(parsed.side, []);
  assert.deepEqual(parsed.errors, []);
  const withSide = parseDecklist('Creature (4)\n4 Acrobatic Cheerleader\n\nSideboard (2)\n2 Get Out');
  assert.deepEqual(names(withSide.side), ['2 Get Out']);
});

test('parse: Archidekt categories ([Sideboard], [Maybeboard{noDeck}], [Commander{top}])', () => {
  const parsed = parseDecklist([
    '1x Annul (eoe) 49 [Removal]',
    '1x Get Out (dsk) 60 [Sideboard]',
    '1x Glimmerburst (dsk) 62 [Maybeboard{noDeck}{noPrice}]',
    '1x Gravkill (eoe) 1 [Commander{top}]',
    '',
    '2x Island (eoe) 263 [Land]',
  ].join('\n'));
  assert.deepEqual(names(parsed.main), ['1 Annul', '2 Island']);
  assert.deepEqual(names(parsed.side), ['1 Get Out']);
  assert.deepEqual(lines(parsed.ignored), [3, 4]);
});

test('parse: Forge .dck style ([metadata], [Main], Name|SET|n)', () => {
  const parsed = parseDecklist('[metadata]\nName=Test deck\n[Main]\n4 Annul|EOE|1\n[Sideboard]\n2 Get Out|DSK');
  assert.deepEqual(names(parsed.main), ['4 Annul']);
  assert.deepEqual(names(parsed.side), ['2 Get Out']);
  assert.deepEqual(parsed.ignored, [{ line: 2, text: 'Name=Test deck', message: 'Sezione "Metadata" ignorata.' }]);
});

test('parse: bullets and zero-width characters', () => {
  const parsed = parseDecklist('- 4 Annul\n\u{2022} 2 Get Out\n1 Grav\u{200B}kill');
  assert.deepEqual(names(parsed.main), ['4 Annul', '2 Get Out', '1 Gravkill']);
});

test('parse: empty, null and non-string input', () => {
  for (const input of ['', '   \n\n', null, undefined]) {
    assert.deepEqual(parseDecklist(input), { main: [], side: [], ignored: [], errors: [] });
  }
  assert.deepEqual(names(parseDecklist({ toString: () => '4 Annul' }).main), ['4 Annul']);
});

// ---------------------------------------------------------------------------------------------
// resolveDecklist

test('resolve: canonical names, Room cards by full name or one door, duplicates merged, sorted', () => {
  const parsed = parseDecklist([
    '2 Bottomless Pool // Locker Room',
    '1 Bottomless Pool',
    '1 Locker Room',
    '2 annul',
    '2 ANNUL (EOE) 49',
    '20 Island',
    '',
    '1 Bottomless Pool/Locker Room',
    '2 Get Out',
  ].join('\n'));
  const resolved = resolveDecklist(parsed, pool);
  assert.deepEqual(resolved.main, [
    { name: 'Annul', qty: 4 },
    { name: 'Bottomless Pool // Locker Room', qty: 4 },
    { name: 'Island', qty: 20 },
  ]);
  assert.deepEqual(resolved.side, [
    { name: 'Bottomless Pool // Locker Room', qty: 1 },
    { name: 'Get Out', qty: 2 },
  ]);
  assert.deepEqual(resolved.unknown, []);
});

test('resolve: names not in the pool go to unknown with zone and line, in line order', () => {
  const parsed = parseDecklist('4 Annul\n2 Lightning Bolt\nSB: 1 Black Lotus\n1 Counterspell\nSB: 3 Get Out');
  const resolved = resolveDecklist(parsed, pool);
  assert.deepEqual(resolved.main, [{ name: 'Annul', qty: 4 }]);
  assert.deepEqual(resolved.side, [{ name: 'Get Out', qty: 3 }]);
  assert.deepEqual(resolved.unknown, [
    { name: 'Lightning Bolt', qty: 2, zone: 'main', line: 2 },
    { name: 'Black Lotus', qty: 1, zone: 'side', line: 3 },
    { name: 'Counterspell', qty: 1, zone: 'main', line: 4 },
  ]);
});

test('resolve: does not modify its input and tolerates hand-made entries', () => {
  const parsed = {
    main: [{ name: 'Annul', qty: 2 }, { name: 'Annul', qty: '2' }, { name: 'Gravkill', qty: 0 }, { name: 'Nope', qty: 1 }],
  };
  const snapshot = JSON.stringify(parsed);
  const resolved = resolveDecklist(parsed, pool);
  assert.equal(JSON.stringify(parsed), snapshot);
  assert.deepEqual(resolved.main, [{ name: 'Annul', qty: 4 }]);
  assert.deepEqual(resolved.side, []);
  assert.deepEqual(resolved.unknown, [{ name: 'Nope', qty: 1, zone: 'main', line: null }]);
  assert.throws(() => resolveDecklist(parsed, null), /carte/);
});

test('resolve: sorting uses plain string comparison', () => {
  const resolved = resolveDecklist(parseDecklist('1 Aetherjacket\n1 Aether Syphon\n1 Annul\n1 All-Fates Scroll'), pool);
  assert.deepEqual(resolved.main.map((e) => e.name), ['Aether Syphon', 'Aetherjacket', 'All-Fates Scroll', 'Annul']);
});

// ---------------------------------------------------------------------------------------------
// serializeDecklist / canonicalText / countCards

test('serialize: main lines, blank line, Sideboard block', () => {
  const list = {
    main: [{ name: 'Annul', qty: 4 }, { name: 'Island', qty: 20 }],
    side: [{ name: 'Get Out', qty: 2 }],
  };
  assert.equal(serializeDecklist(list), '4 Annul\n20 Island\n\nSideboard\n2 Get Out\n');
});

test('serialize: no sideboard block when the sideboard is empty; empty lists', () => {
  assert.equal(serializeDecklist({ main: [{ name: 'Annul', qty: 4 }], side: [] }), '4 Annul\n');
  assert.equal(serializeDecklist({ main: [{ name: 'Annul', qty: 4 }] }), '4 Annul\n');
  assert.equal(serializeDecklist({ main: [], side: [] }), '');
  assert.equal(serializeDecklist(null), '');
  assert.equal(serializeDecklist({ main: [], side: [{ name: 'Get Out', qty: 2 }] }), 'Sideboard\n2 Get Out\n');
  assert.equal(serializeDecklist({ main: [{ name: 'Annul', qty: 0 }, { name: 'Gravkill', qty: 1 }] }), '1 Gravkill\n');
});

test('serialize: round trip through parse + resolve', () => {
  const list = {
    main: [
      { name: 'Annul', qty: 4 },
      { name: 'Bottomless Pool // Locker Room', qty: 3 },
      { name: "Derelict Attic // Widow's Walk", qty: 2 },
      { name: 'Island', qty: 51 },
    ],
    side: [{ name: 'Get Out', qty: 2 }, { name: 'Gravkill', qty: 13 }],
  };
  const resolved = resolveDecklist(parseDecklist(serializeDecklist(list)), pool);
  assert.deepEqual(resolved, { ...list, unknown: [] });
  const noSide = { main: list.main, side: [] };
  assert.deepEqual(resolveDecklist(parseDecklist(serializeDecklist(noSide)), pool), { ...noSide, unknown: [] });
});

test('canonicalText: MAIN/SIDE blocks, entries merged and sorted with plain <', () => {
  const text = canonicalText({
    main: [{ name: 'Island', qty: 10 }, { name: 'Annul', qty: 2 }, { name: 'Island', qty: 10 }, { name: 'Gravkill', qty: 0 }],
    side: [{ name: 'Get Out', qty: 1 }, { name: 'Get Out', qty: 1 }],
  });
  assert.equal(text, 'MAIN\n2 Annul\n20 Island\nSIDE\n2 Get Out\n');
  assert.equal(
    canonicalText({ main: [{ name: 'b', qty: 1 }, { name: 'B', qty: 1 }, { name: 'a', qty: 1 }], side: [] }),
    'MAIN\n1 B\n1 a\n1 b\nSIDE\n'
  );
  assert.equal(canonicalText({ main: [], side: [] }), 'MAIN\nSIDE\n');
  assert.equal(canonicalText({}), 'MAIN\nSIDE\n');
  assert.equal(canonicalText(null), 'MAIN\nSIDE\n');
});

test('canonicalText: does not modify its input', () => {
  const list = { main: [{ name: 'Island', qty: 1 }, { name: 'Annul', qty: 1 }], side: [] };
  const snapshot = JSON.stringify(list);
  canonicalText(list);
  assert.equal(JSON.stringify(list), snapshot);
});

test('countCards: sums quantities, ignores invalid ones', () => {
  assert.equal(countCards([{ name: 'Annul', qty: 4 }, { name: 'Island', qty: 20 }]), 24);
  assert.equal(countCards([]), 0);
  assert.equal(countCards(null), 0);
  assert.equal(countCards(undefined), 0);
  assert.equal(countCards([{ qty: '3' }, { qty: 0 }, { qty: -2 }, { qty: 'x' }, null]), 3);
});

test('isCardEntry / cardEntries: only objects with a non-blank name and a positive integer quantity', () => {
  assert.equal(isCardEntry({ name: 'Annul', qty: 4 }), true);
  assert.equal(isCardEntry({ name: 'Annul', qty: 1, extra: true }), true);
  for (const bad of [null, undefined, 'Annul', 4, [], { name: 'Annul' }, { qty: 4 }, { name: '  ', qty: 4 },
    { name: 7, qty: 4 }, { name: 'Annul', qty: 0 }, { name: 'Annul', qty: -1 }, { name: 'Annul', qty: 1.5 },
    { name: 'Annul', qty: '4' }, { name: 'Annul', qty: 2 ** 53 }]) {
    assert.equal(isCardEntry(bad), false, JSON.stringify(bad) ?? String(bad));
  }
  const good = [{ name: 'Annul', qty: 4 }, { name: 'Island', qty: 20 }];
  assert.deepEqual(cardEntries([good[0], null, { name: '', qty: 2 }, good[1], { name: 'Opt', qty: '3' }]), good);
  assert.deepEqual(cardEntries('4 Annul'), []);
  assert.deepEqual(cardEntries(undefined), []);
});

// ---------------------------------------------------------------------------------------------
// hash.js (fingerprints of the hidden lists)

test('sha256Hex: standard test vectors', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    await sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  );
});

test('sha256Hex: hashes UTF-8 text', async () => {
  const curly = await sha256Hex('Widow\u{2019}s Walk');
  const straight = await sha256Hex("Widow's Walk");
  assert.match(curly, /^[0-9a-f]{64}$/);
  assert.notEqual(curly, straight);
});

test('fingerprintDecklist: sha256 of canonicalText, order-insensitive, duplicates merged', async () => {
  const list = {
    main: [{ name: 'Annul', qty: 4 }, { name: 'Island', qty: 20 }],
    side: [{ name: 'Get Out', qty: 2 }],
  };
  const fp = await fingerprintDecklist(list);
  assert.equal(fp, await sha256Hex(canonicalText(list)));
  const shuffled = {
    side: [{ name: 'Get Out', qty: 1 }, { name: 'Get Out', qty: 1 }],
    main: [{ name: 'Island', qty: 12 }, { name: 'Annul', qty: 4 }, { name: 'Island', qty: 8 }],
  };
  assert.equal(await fingerprintDecklist(shuffled), fp);
});

test('fingerprintDecklist: changes when a card moves zone or a quantity changes', async () => {
  const base = { main: [{ name: 'Annul', qty: 4 }], side: [{ name: 'Get Out', qty: 2 }] };
  const fp = await fingerprintDecklist(base);
  assert.notEqual(await fingerprintDecklist({ main: [{ name: 'Annul', qty: 4 }, { name: 'Get Out', qty: 2 }], side: [] }), fp);
  assert.notEqual(await fingerprintDecklist({ main: [{ name: 'Annul', qty: 3 }], side: [{ name: 'Get Out', qty: 2 }] }), fp);
  assert.equal(await fingerprintDecklist(null), await sha256Hex('MAIN\nSIDE\n'));
});

test('fingerprintDecklist: sha256 of salt + newline + canonicalText; no salt = the unsalted fingerprint', async () => {
  const list = {
    main: [{ name: 'Island', qty: 20 }, { name: 'Annul', qty: 4 }],
    side: [{ name: 'Get Out', qty: 2 }],
  };
  const salt = '0123456789abcdef0123456789abcdef';
  const salted = await fingerprintDecklist(list, salt);
  assert.match(salted, /^[0-9a-f]{64}$/);
  assert.equal(salted, await sha256Hex(`${salt}\n${canonicalText(list)}`));
  assert.equal(salted, await sha256Hex(`${salt}\nMAIN\n4 Annul\n20 Island\nSIDE\n2 Get Out\n`));
  // Same list, another salt: another fingerprint; order and duplicates still do not matter.
  assert.notEqual(await fingerprintDecklist(list, 'fedcba9876543210fedcba9876543210'), salted);
  const shuffled = { side: list.side, main: [{ name: 'Annul', qty: 2 }, { name: 'Island', qty: 20 }, { name: 'Annul', qty: 2 }] };
  assert.equal(await fingerprintDecklist(shuffled, salt), salted);
  // Lists saved without a salt keep verifying with the old, unsalted fingerprint.
  const unsalted = await sha256Hex(canonicalText(list));
  assert.notEqual(salted, unsalted);
  assert.equal(await fingerprintDecklist(list), unsalted);
  assert.equal(await fingerprintDecklist(list, ''), unsalted);
  assert.equal(await fingerprintDecklist(list, undefined), unsalted);
  assert.equal(await fingerprintDecklist(list, null), unsalted);
});

test('shortFingerprint: first 8 characters in upper case', () => {
  assert.equal(shortFingerprint('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), 'BA7816BF');
  assert.equal(shortFingerprint('abc'), 'ABC');
  assert.equal(shortFingerprint(undefined), '');
  assert.equal(shortFingerprint(null), '');
});
