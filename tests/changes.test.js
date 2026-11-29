import { test, assert } from './harness.js';
import { diffDecklists, checkChanges } from '../js/logic/changes.js';

const SETTINGS = { maxChanges: 5 };

// A 60 + 15 list (names only matter as keys here).
function baseList() {
  return {
    main: [
      { name: 'Annul', qty: 4 },
      { name: 'Balemurk Leech', qty: 4 },
      { name: 'Bounce Off', qty: 4 },
      { name: 'Cackling Slasher', qty: 4 },
      { name: 'Clammy Prowler', qty: 4 },
      { name: 'Comet Crawler', qty: 4 },
      { name: 'Dark Endurance', qty: 4 },
      { name: 'Depressurize', qty: 4 },
      { name: 'Gravkill', qty: 4 },
      { name: 'Island', qty: 12 },
      { name: 'Swamp', qty: 12 },
    ],
    side: [
      { name: 'Divert Disaster', qty: 3 },
      { name: 'Get Out', qty: 4 },
      { name: 'Glimmerburst', qty: 4 },
      { name: 'Innocuous Rat', qty: 4 },
    ],
  };
}

function setQty(entries, name, qty) {
  const out = entries.filter((e) => e.name !== name);
  return qty > 0 ? [...out, { name, qty }] : out;
}

const EMPTY_DIFF = {
  added: [], removed: [], changes: 0, toMain: [], toSide: [],
  main: { added: [], removed: [] }, side: { added: [], removed: [] },
};

test('changes: identical lists = 0 changes', () => {
  assert.deepEqual(diffDecklists(baseList(), baseList()), EMPTY_DIFF);
  assert.deepEqual(checkChanges(baseList(), baseList(), SETTINGS), {
    ok: true, changes: 0, max: 5, message: 'Nessun cambio rispetto alla lista precedente.',
  });
});

test('changes: entry order and split duplicates do not count', () => {
  const next = baseList();
  next.main = [...next.main].reverse();
  next.main = setQty(next.main, 'Island', 7);
  next.main.push({ name: 'Island', qty: 5 });
  assert.deepEqual(diffDecklists(baseList(), next), EMPTY_DIFF);
});

test('changes: swapping 1 main card with 1 sideboard card is free (toMain / toSide)', () => {
  const next = baseList();
  next.main = [...setQty(next.main, 'Annul', 3), { name: 'Get Out', qty: 1 }];
  next.side = [...setQty(next.side, 'Get Out', 3), { name: 'Annul', qty: 1 }];
  const diff = diffDecklists(baseList(), next);
  assert.equal(diff.changes, 0);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.toMain, [{ name: 'Get Out', qty: 1 }]);
  assert.deepEqual(diff.toSide, [{ name: 'Annul', qty: 1 }]);
  assert.deepEqual(diff.main, { added: [{ name: 'Get Out', qty: 1 }], removed: [{ name: 'Annul', qty: 1 }] });
  assert.deepEqual(diff.side, { added: [{ name: 'Annul', qty: 1 }], removed: [{ name: 'Get Out', qty: 1 }] });
  assert.equal(checkChanges(baseList(), next, SETTINGS).ok, true);
});

test('changes: moving the whole sideboard into the main is free', () => {
  const prev = baseList();
  const next = { main: [...prev.main, ...prev.side], side: [] };
  const diff = diffDecklists(prev, next);
  assert.equal(diff.changes, 0);
  assert.equal(diff.toMain.reduce((s, e) => s + e.qty, 0), 15);
  assert.deepEqual(diff.toSide, []);
});

test('changes: replacing 2 copies of X with 2 of Y in the main = 2', () => {
  const next = baseList();
  next.main = [...setQty(next.main, 'Depressurize', 2), { name: 'Final Vengeance', qty: 2 }];
  const diff = diffDecklists(baseList(), next);
  assert.equal(diff.changes, 2);
  assert.deepEqual(diff.added, [{ name: 'Final Vengeance', qty: 2 }]);
  assert.deepEqual(diff.removed, [{ name: 'Depressurize', qty: 2 }]);
  assert.deepEqual(diff.main, { added: [{ name: 'Final Vengeance', qty: 2 }], removed: [{ name: 'Depressurize', qty: 2 }] });
  assert.deepEqual(diff.side, { added: [], removed: [] });
  assert.deepEqual(diff.toMain, []);
  assert.deepEqual(diff.toSide, []);
  assert.deepEqual(checkChanges(baseList(), next, SETTINGS), {
    ok: true, changes: 2, max: 5, message: '2 cambi su 5 consentiti.',
  });
});

test('changes: going from 61 to 60 main cards by removing one card = 1', () => {
  const prev = baseList();
  prev.main = setQty(prev.main, 'Island', 13);
  const diff = diffDecklists(prev, baseList());
  assert.equal(diff.changes, 1);
  assert.deepEqual(diff.removed, [{ name: 'Island', qty: 1 }]);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(checkChanges(prev, baseList(), SETTINGS).message, '1 cambio su 5 consentiti.');
});

test('changes: adding 3 cards to a 12-card sideboard = 3', () => {
  const prev = baseList();
  prev.side = setQty(prev.side, 'Divert Disaster', 0);
  const diff = diffDecklists(prev, baseList());
  assert.equal(diff.changes, 3);
  assert.deepEqual(diff.added, [{ name: 'Divert Disaster', qty: 3 }]);
  assert.deepEqual(diff.side, { added: [{ name: 'Divert Disaster', qty: 3 }], removed: [] });
});

test('changes: replacing 5 cards is allowed, 6 is not (maxChanges 5)', () => {
  const five = baseList();
  five.main = [...setQty(setQty(five.main, 'Annul', 0), 'Gravkill', 3), { name: 'Final Vengeance', qty: 5 }];
  const ok = checkChanges(baseList(), five, SETTINGS);
  assert.deepEqual(ok, { ok: true, changes: 5, max: 5, message: '5 cambi su 5 consentiti.' });

  const six = baseList();
  six.main = [...setQty(setQty(six.main, 'Annul', 0), 'Gravkill', 2), { name: 'Final Vengeance', qty: 6 }];
  const bad = checkChanges(baseList(), six, SETTINGS);
  assert.deepEqual(bad, { ok: false, changes: 6, max: 5, message: '6 cambi: il massimo è 5.' });
});

test('changes: replacements across main and sideboard add up', () => {
  const next = baseList();
  next.main = [...setQty(next.main, 'Annul', 2), { name: 'Final Vengeance', qty: 2 }];
  next.side = [...setQty(next.side, 'Glimmerburst', 0), { name: 'Embrace Oblivion', qty: 4 }];
  const result = checkChanges(baseList(), next, SETTINGS);
  assert.equal(result.changes, 6);
  assert.equal(result.ok, false);
  assert.equal(result.message, '6 cambi: il massimo è 5.');
});

test('changes: unbalanced edits count the larger side (max of added, removed)', () => {
  const cut = baseList();
  cut.main = [...setQty(cut.main, 'Annul', 1), { name: 'Final Vengeance', qty: 1 }];
  const d1 = diffDecklists(baseList(), cut);
  assert.deepEqual([d1.changes, d1.added.length, d1.removed[0].qty], [3, 1, 3]);

  const grow = baseList();
  grow.main = [...setQty(grow.main, 'Annul', 3), { name: 'Final Vengeance', qty: 3 }];
  assert.equal(diffDecklists(baseList(), grow).changes, 3);
});

test('changes: a move combined with a new copy counts only the new copy', () => {
  const prev = { main: [{ name: 'Annul', qty: 2 }], side: [{ name: 'Annul', qty: 1 }] };
  const next = { main: [{ name: 'Annul', qty: 4 }], side: [] };
  const diff = diffDecklists(prev, next);
  assert.equal(diff.changes, 1);
  assert.deepEqual(diff.added, [{ name: 'Annul', qty: 1 }]);
  assert.deepEqual(diff.toMain, [{ name: 'Annul', qty: 1 }]);
  assert.deepEqual(diff.main, { added: [{ name: 'Annul', qty: 2 }], removed: [] });
  assert.deepEqual(diff.side, { added: [], removed: [{ name: 'Annul', qty: 1 }] });
});

test('changes: moving a card to the sideboard while cutting another copy', () => {
  const prev = { main: [{ name: 'Annul', qty: 4 }], side: [] };
  const next = { main: [{ name: 'Annul', qty: 1 }], side: [{ name: 'Annul', qty: 2 }] };
  const diff = diffDecklists(prev, next);
  assert.equal(diff.changes, 1);
  assert.deepEqual(diff.removed, [{ name: 'Annul', qty: 1 }]);
  assert.deepEqual(diff.toSide, [{ name: 'Annul', qty: 2 }]);
});

test('changes: names are compared normalised (case, curly apostrophes); next spelling is shown', () => {
  const prev = { main: [{ name: "Duskmourn's Domination", qty: 2 }, { name: 'annul', qty: 1 }], side: [] };
  const next = { main: [{ name: 'Duskmourn\u{2019}s Domination', qty: 3 }, { name: 'Annul', qty: 1 }], side: [] };
  const diff = diffDecklists(prev, next);
  assert.equal(diff.changes, 1);
  assert.deepEqual(diff.added, [{ name: 'Duskmourn\u{2019}s Domination', qty: 1 }]);
});

test('changes: results are sorted by name', () => {
  const prev = { main: [{ name: 'Zealous Display', qty: 1 }, { name: 'Annul', qty: 1 }], side: [] };
  const next = { main: [{ name: 'Get Out', qty: 1 }, { name: 'Bounce Off', qty: 1 }], side: [] };
  const diff = diffDecklists(prev, next);
  assert.deepEqual(diff.added.map((e) => e.name), ['Bounce Off', 'Get Out']);
  assert.deepEqual(diff.removed.map((e) => e.name), ['Annul', 'Zealous Display']);
  assert.equal(diff.changes, 2);
});

test('changes: no previous list (first version) is not counted', () => {
  assert.deepEqual(checkChanges(null, baseList(), SETTINGS), {
    ok: true, changes: null, max: 5, message: 'Prima versione della lista: i cambi non si contano.',
  });
  assert.equal(checkChanges(undefined, baseList(), SETTINGS).changes, null);
  const diff = diffDecklists(null, baseList());
  assert.equal(diff.changes, 75);
  assert.equal(diff.removed.length, 0);
});

test('changes: maxChanges from settings, default 5, singular/plural messages', () => {
  const next = baseList();
  next.main = [...setQty(next.main, 'Annul', 0), { name: 'Final Vengeance', qty: 4 }];
  assert.deepEqual(checkChanges(baseList(), next, { maxChanges: 3 }), {
    ok: false, changes: 4, max: 3, message: '4 cambi: il massimo è 3.',
  });
  for (const settings of [undefined, null, {}, { maxChanges: 'abc' }, { maxChanges: -2 }]) {
    const r = checkChanges(baseList(), next, settings);
    assert.equal(r.max, 5);
    assert.equal(r.ok, true);
  }
  assert.equal(checkChanges(baseList(), next, { maxChanges: '4' }).ok, true);

  const one = baseList();
  one.main = [...setQty(one.main, 'Annul', 3), { name: 'Final Vengeance', qty: 1 }];
  assert.deepEqual(checkChanges(baseList(), one, { maxChanges: 0 }), {
    ok: false, changes: 1, max: 0, message: '1 cambio: il massimo è 0.',
  });
});

test('changes: inputs are not modified', () => {
  const prev = baseList();
  const next = baseList();
  next.main = [...setQty(next.main, 'Annul', 3), { name: 'Get Out', qty: 1 }];
  next.side = [...setQty(next.side, 'Get Out', 3), { name: 'Annul', qty: 1 }];
  const snapshot = JSON.stringify([prev, next]);
  diffDecklists(prev, next);
  checkChanges(prev, next, SETTINGS);
  assert.equal(JSON.stringify([prev, next]), snapshot);
});

test('changes: tolerates missing zones and invalid quantities', () => {
  const diff = diffDecklists({ main: [{ name: 'Annul', qty: 2 }, { name: 'Gravkill', qty: 0 }] }, { side: [{ name: 'Annul', qty: '2' }] });
  assert.equal(diff.changes, 0);
  assert.deepEqual(diff.toSide, [{ name: 'Annul', qty: 2 }]);
  assert.deepEqual(diffDecklists({}, {}), EMPTY_DIFF);
});
