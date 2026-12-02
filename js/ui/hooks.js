// Shared hooks + contexts: store access, auth state, hash routing, live league data, actions.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from './preact.js';
import { loadPool } from '../logic/cards.js';
import { cardEntries } from '../logic/decklist.js';
import { effectiveVersion } from '../logic/phases.js';
import { toast } from './components.js';

/* ---------------------------------------------------------------- contexts */

/** { mode: 'firebase'|'demo', db, auth, api } from initStore() */
export const StoreContext = createContext(null);
/** { user, ready } */
export const UserContext = createContext({ user: null, ready: false });
/** Derived league data (see js/ui/derive.js) for views under /l/:lid */
export const LeagueContext = createContext(null);

export const useStore = () => useContext(StoreContext);
export const useUser = () => useContext(UserContext);
/** The derived league context `ctx` (null outside a league page). */
export const useLeague = () => useContext(LeagueContext);

/** Subscribes to auth changes. */
export function useAuthState(auth) {
  const [state, setState] = useState(() => ({ user: auth.current(), ready: false }));
  useEffect(() => auth.onChange((user) => setState({ user, ready: true })), [auth]);
  return state;
}

/* ---------------------------------------------------------------- routing (hash based) */

function parseHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const qIndex = raw.indexOf('?');
  const pathPart = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const queryPart = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const path = pathPart
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  return { path, query: Object.fromEntries(new URLSearchParams(queryPart)), hash: location.hash || '#/' };
}

/** Current route: { path: string[], query: object, hash: string } */
export function useRoute() {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

/** Builds a hash link: href('l', lid, 'gp', 2) → "#/l/<lid>/gp/2". Last arg may be a query object. */
export function href(...segments) {
  let query = '';
  if (segments.length && typeof segments[segments.length - 1] === 'object' && segments[segments.length - 1] !== null) {
    const q = new URLSearchParams(segments.pop()).toString();
    if (q) query = `?${q}`;
  }
  return `#/${segments.map((s) => encodeURIComponent(String(s))).join('/')}${query}`;
}

/** Navigates to a hash (e.g. '#/l/abc' or '/l/abc'). */
export function navigate(to, { replace = false } = {}) {
  const hash = to.startsWith('#') ? to : `#${to.startsWith('/') ? to : `/${to}`}`;
  if (replace) {
    history.replaceState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else if (location.hash !== hash) {
    location.hash = hash;
  }
}

/* ---------------------------------------------------------------- data hooks */

/** Live league data from api.watchLeague → { data, error, loading } (data null = not found). */
export function useLeagueData(lid) {
  const { api } = useStore();
  const [state, setState] = useState({ data: undefined, error: null, loading: true });
  useEffect(() => {
    if (!lid) return undefined;
    setState({ data: undefined, error: null, loading: true });
    let active = true;
    const unsubscribe = api.watchLeague(lid, (data, error) => {
      if (!active) return;
      if (error) setState({ data: null, error, loading: false });
      else setState({ data, error: null, loading: false });
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [api, lid]);
  return state;
}

/** Current time, refreshed every `intervalMs`. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** Runs an async function when deps change → { value, error, loading, reload }. */
export function useAsync(fn, deps) {
  const [state, setState] = useState({ value: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let active = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    Promise.resolve()
      .then(fn)
      .then(
        (value) => active && setState({ value, error: null, loading: false }),
        (error) => active && setState({ value: undefined, error, loading: false })
      );
    return () => {
      active = false;
    };
  }, [...deps, tick]);
  return { ...state, reload: () => setTick((t) => t + 1) };
}

/** Legal card pool for the given set codes → { pool, error, loading }. */
export function usePool(sets) {
  const key = (sets || []).join(',');
  const { value, error, loading } = useAsync(() => loadPool(sets), [key]);
  return { pool: value || null, error, loading };
}

/**
 * Wraps async actions: shows a spinner flag, toasts errors (Italian messages from the API) and optional success.
 * const [run, busy] = useAction();  run(() => api.startRace(...), { success: 'Si parte!' })
 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => (mounted.current = false), []);
  const run = useCallback(async (fn, { success, errorPrefix } = {}) => {
    setBusy(true);
    try {
      const result = await fn();
      if (success) toast(success, { tone: 'ok' });
      return result;
    } catch (err) {
      console.error(err);
      const msg = err?.message || String(err);
      toast(errorPrefix ? `${errorPrefix}: ${msg}` : msg, { tone: 'danger', timeout: 7000 });
      return undefined;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, []);
  return [run, busy];
}

/* ---------------------------------------------------------------- decklists */

// Visible lists already fetched. What a list fetch returns depends on who asks (owners and submitters read their
// lists before the reveal), so the cache belongs to one viewer: the uid is part of every key and the whole cache
// is dropped as soon as another viewer fetches (sign-out, another account, demo user switch). A version is
// immutable once written: it is identified by deck, GP version and fingerprint.
const listCache = new Map();
let cacheViewer = null;
const LIST_RETRY_MS = 15000;

/** `viewer` is the signed-in uid, '' for guests. */
function listKey(viewer, lid, deck, version) {
  const fp = deck.submissions?.[String(version)]?.fingerprint || '';
  return `${viewer}|${lid}|${deck.id}|${version}|${fp}`;
}

/** The list cache of `viewer`, emptied first when it was filled for someone else. */
function listCacheOf(viewer) {
  if (cacheViewer !== viewer) {
    listCache.clear();
    cacheViewer = viewer;
  }
  return listCache;
}

/**
 * Effective decklists of the given decks for GP `gpNumber`.
 * Returns { lists: { [deckId]: entry }, loading, error, reload } where entry is { version, list } (visible),
 * { hidden: true, version } (before the reveal), { error, version } (the fetch failed) or null (no list).
 * Failed entries are fetched again every 15 s while the page stays open; `reload()` retries at once.
 */
export function useEffectiveLists(decks, gpNumber) {
  const { api } = useStore();
  const ctx = useLeague();
  const lid = ctx?.lid;
  const viewer = ctx?.uid || '';
  const keys = (decks || []).map((d) => {
    const v = effectiveVersion(d, gpNumber);
    return v == null ? `${d.id}|none` : listKey(viewer, lid, d, v);
  });
  const revealAt = ctx?.gpByNumber?.[gpNumber]?.revealAt ?? null;
  const now = useNow(LIST_RETRY_MS);
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((a) => a + 1), []);
  const revealedFlag = revealAt != null && now >= revealAt ? 'r' : 'h';
  // Clocks differ between devices (and the server decides): for a few minutes after the reveal, retry lists that
  // still came back hidden. Lists that failed to load (e.g. a flaky connection) are retried on the same 15 s tick.
  // Visible lists are cached, so only hidden or failed ones refetch.
  const hadHidden = useRef(false);
  const hadError = useRef(false);
  const retryHidden = hadHidden.current && revealAt != null && now >= revealAt && now - revealAt < 5 * 60 * 1000;
  const retry = retryHidden || hadError.current ? Math.floor(now / LIST_RETRY_MS) : 0;
  const result = useAsyncLists(
    api,
    lid,
    viewer,
    decks,
    gpNumber,
    `${keys.join(';')}#${revealAt}#${revealedFlag}#${retry}#${attempt}#${viewer}`
  );
  const entries = Object.values(result.lists);
  hadHidden.current = entries.some((e) => e && e.hidden);
  hadError.current = entries.some((e) => e && e.error);
  return { ...result, reload };
}

function useAsyncLists(api, lid, viewer, decks, gpNumber, depKey) {
  const { value, error, loading } = useAsync(async () => {
    const cache = listCacheOf(viewer);
    const out = {};
    let firstError = null;
    await Promise.all(
      (decks || []).map(async (deck) => {
        const version = effectiveVersion(deck, gpNumber);
        if (version == null) {
          out[deck.id] = null;
          return;
        }
        const key = listKey(viewer, lid, deck, version);
        if (cache.has(key)) {
          out[deck.id] = cache.get(key);
          return;
        }
        try {
          const res = await api.getDecklist(lid, deck.id, version);
          if (res && !res.hidden) {
            const entry = { version, list: res };
            // Another viewer may have started fetching meanwhile: never leave this list in their cache.
            if (cacheViewer === viewer) cache.set(key, entry);
            out[deck.id] = entry;
          } else out[deck.id] = res && res.hidden ? { hidden: true, version } : null;
        } catch (err) {
          // One unreadable list must not hide all the others.
          console.warn('getDecklist failed', deck.id, version, err);
          firstError ||= err;
          out[deck.id] = { error: err, version };
        }
      })
    );
    return { out, firstError, viewer };
  }, [depKey]);
  // While a new fetch runs the previous result stays on screen, but never one fetched for another viewer: that one
  // counts as still loading (the new fetch starts only after this render).
  const own = value && value.viewer === viewer ? value : null;
  const foreign = !!value && !own;
  return { lists: own?.out || {}, loading: loading || foreign, error: error || own?.firstError || null };
}

/** Effective decklist of one deck for one GP → { entry, loading, error, reload } (entry like useEffectiveLists). */
export function useEffectiveList(deck, gpNumber) {
  const decks = useMemo(() => (deck ? [deck] : []), [deck]);
  const { lists, loading, error, reload } = useEffectiveLists(decks, gpNumber);
  return { entry: deck ? lists[deck.id] : null, loading, error, reload };
}

/**
 * Effective lists of `decks` for GP `gpNumber`, the card pool, `reload()` (fetches failed lists again) and two
 * accessors: `listOf(deckId)` → the resolved list or null (missing, still hidden or not loaded),
 * `colorsOf(deckId)` → 'WU' or null.
 */
export function useGpLists(decks, gpNumber) {
  const ctx = useLeague();
  const { pool } = usePool(ctx.settings.sets);
  const { lists, loading, reload } = useEffectiveLists(decks, gpNumber);
  const listOf = (deckId) => {
    const entry = lists[deckId];
    return entry && !entry.hidden && entry.list ? entry.list : null;
  };
  const colorsOf = (deckId) => listColors(listOf(deckId), pool);
  return { pool, lists, loading, reload, listOf, colorsOf };
}

/** Smoothly scrolls to the element with this id (if it is on the page). */
export function scrollToId(id, block = 'start') {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: 'smooth', block });
}

/**
 * Colour identity of a resolved list ({ main, side }) using the pool → 'WUBRG' subset string. Runs during render:
 * malformed entries are skipped (cardEntries).
 */
export function listColors(list, pool) {
  if (!list || !pool) return null;
  const seen = new Set();
  for (const e of cardEntries(list.main)) {
    const card = pool.lookup(e.name);
    if (card && !card.basic) for (const c of card.colors || '') seen.add(c);
  }
  return 'WUBRG'.split('').filter((c) => seen.has(c)).join('');
}
