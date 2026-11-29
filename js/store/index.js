// Storage bootstrap: picks Firebase (Firestore + Auth) when js/config.js has a configuration, otherwise the
// demo store kept in this browser's localStorage. Adding demo=1 to the address (?demo=1, or in the query part
// of the hash route: #/...?demo=1) forces demo mode on any deployment; at boot main.js moves a demo flag found
// only in the hash into the query string (keepDemoFlag), because in-app navigation rebuilds the hash. The
// Firebase SDK is only downloaded in Firebase mode (dynamic import).

import { firebaseConfig } from '../config.js';
import { createDemoAuth, createLocalDocStore, createMemoryStorage, storeError } from './docstore-local.js';
import { createApi } from './api.js';

const isDemoValue = (value) => value === '1' || value === 'true';

/**
 * True when the address asks for demo mode with demo=1 (or demo=true), either in the query string or in the
 * query part of the hash route.
 * @param {{ search?: string, hash?: string }} [loc] defaults to the current page location
 * @returns {boolean}
 */
export function isDemoRequested(loc = globalThis.location) {
  if (!loc) return false;
  const hash = typeof loc.hash === 'string' ? loc.hash : '';
  const queryStart = hash.indexOf('?');
  const queries = [typeof loc.search === 'string' ? loc.search : '', queryStart >= 0 ? hash.slice(queryStart + 1) : ''];
  return queries.some((query) => isDemoValue(new URLSearchParams(query).get('demo')));
}

/** Decoded name of one `name=value` part of a query string. */
function paramName(part) {
  const eq = part.indexOf('=');
  const raw = (eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The address that keeps demo mode when it is requested only in the hash route (#/...?demo=1): demo=1 moves to
 * the query string, before the hash, and leaves the hash; the other parameters are kept as written. In-app
 * navigation rebuilds the hash, while the query string survives navigation, reloads and new tabs.
 * @param {{ pathname?: string, search?: string, hash?: string }} loc
 * @returns {string | null} path + query + hash to switch to, or null when nothing has to change
 */
export function demoFlagAddress(loc) {
  if (!loc) return null;
  const search = typeof loc.search === 'string' ? loc.search : '';
  const hash = typeof loc.hash === 'string' ? loc.hash : '';
  if (isDemoValue(new URLSearchParams(search).get('demo'))) return null;
  const queryStart = hash.indexOf('?');
  if (queryStart < 0 || !isDemoValue(new URLSearchParams(hash.slice(queryStart + 1)).get('demo'))) return null;
  const keep = (part) => part !== '' && paramName(part) !== 'demo';
  const hashParams = hash.slice(queryStart + 1).split('&').filter(keep);
  const searchParams = search.replace(/^\?/, '').split('&').filter(keep);
  const newHash = hashParams.length ? `${hash.slice(0, queryStart)}?${hashParams.join('&')}` : hash.slice(0, queryStart);
  return `${loc.pathname || ''}?${[...searchParams, 'demo=1'].join('&')}${newHash}`;
}

/**
 * Applies demoFlagAddress to the page address with history.replaceState (no reload, no new history entry).
 * Called by main.js before initStore().
 * @param {Location} [loc]
 * @param {History} [hist]
 * @returns {boolean} true when the address changed
 */
export function keepDemoFlag(loc = globalThis.location, hist = globalThis.history) {
  const address = demoFlagAddress(loc);
  if (!address || !hist || typeof hist.replaceState !== 'function') return false;
  try {
    hist.replaceState(hist.state, '', address);
    return true;
  } catch {
    return false;
  }
}

/**
 * Initialises the storage layer and the domain API.
 * Demo mode when js/config.js has no firebaseConfig, when `forceDemo` is true or when the address has demo=1;
 * otherwise Firebase mode (docstore-firebase.js is imported on demand).
 * @param {{ forceDemo?: boolean }} [options]
 * @returns {Promise<{ mode: 'firebase'|'demo', db: import('./docstore-local.js').DocStore, auth: object, api: object }>}
 * @throws {Error} code 'unavailable' when the Firebase SDK cannot be loaded
 */
export async function initStore({ forceDemo = false } = {}) {
  let mode;
  let db;
  let auth;
  if (firebaseConfig && !forceDemo && !isDemoRequested()) {
    let createFirebaseStores;
    try {
      ({ createFirebaseStores } = await import('./docstore-firebase.js'));
    } catch (err) {
      throw storeError('unavailable', 'Impossibile caricare Firebase: controlla la connessione e ricarica la pagina.', err);
    }
    ({ db, auth } = await createFirebaseStores(firebaseConfig));
    mode = 'firebase';
  } else {
    const storage = webStorage('localStorage');
    db = createLocalDocStore({ storage });
    auth = createDemoAuth({ storage, session: webStorage('sessionStorage') });
    mode = 'demo';
  }
  return { mode, db, auth, api: createApi({ db, auth, mode }) };
}

/** The browser storage `name`, or an in-memory replacement when the browser blocks it (e.g. strict privacy). */
function webStorage(name) {
  try {
    const storage = globalThis[name];
    const probe = '__af1_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return createMemoryStorage();
  }
}
