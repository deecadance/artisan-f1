// SHA-256 fingerprints of decklists (public receipts of the hidden lists, salted with a secret of the list).
import { canonicalText } from './decklist.js';

/**
 * SHA-256 of the UTF-8 encoding of `text`, as lower-case hex (64 characters).
 * @param {string} text
 * @returns {Promise<string>}
 * @throws {Error} Italian message when WebCrypto is unavailable (e.g. page not served over https).
 */
export async function sha256Hex(text) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) {
    throw new Error("Impossibile calcolare l'impronta della lista: il browser non supporta la crittografia (serve una pagina https).");
  }
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(String(text ?? '')));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Fingerprint of a decklist: sha256 of `${salt}\n${canonicalText()}`, so it ignores entry order and merges
 * duplicate entries. The salt is a random secret stored with the hidden list (a new one for every version):
 * without it anybody could find a small update by hashing the likely variants of the previous, public list.
 * Once the list is public, anybody can recompute the fingerprint with its salt. An empty or missing salt gives
 * the unsalted sha256 of canonicalText(), so versions saved without a salt still verify.
 * @param {{ main?: import('./decklist.js').CardEntry[], side?: import('./decklist.js').CardEntry[] }} list
 * @param {string} [salt] the list's salt ('' = none)
 * @returns {Promise<string>}
 */
export async function fingerprintDecklist(list, salt = '') {
  const { main, side } = list || {};
  const text = canonicalText({ main, side });
  return sha256Hex(typeof salt === 'string' && salt !== '' ? `${salt}\n${text}` : text);
}

/**
 * Short form shown to people: the first 8 hex characters, upper case.
 * @param {string} fp
 * @returns {string}
 */
export function shortFingerprint(fp) {
  return String(fp ?? '').slice(0, 8).toUpperCase();
}
