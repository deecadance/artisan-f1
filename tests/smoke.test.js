import { test, assert } from './harness.js';
import pool from '../data/cardpool.js';

test('harness: deepEqual ignores key order', () => {
  assert.deepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 });
});

test('harness: async tests and WebCrypto work', async () => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc'));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hex.slice(0, 12), 'ba7816bf8f01');
});

test('cardpool: bundled data covers DSK, DFT and EOE commons/uncommons', () => {
  assert.deepEqual(pool.sets, ['dsk', 'dft', 'eoe']);
  assert.ok(pool.cards.length > 500, `only ${pool.cards.length} cards`);
  assert.ok(pool.cards.every((c) => c.rarity === 'common' || c.rarity === 'uncommon'));
  assert.equal(pool.cards.filter((c) => c.basic).length, 5);
});
