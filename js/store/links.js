// Addresses around e-mail link sign-in. The in-app route to return to after signing in (a hash route such as
// '#/l/abc/entra/CODE') travels in the continue URL of the link as ?next=, so it survives when the link opens in
// another browser. Pure helpers (they only read the strings they get): docstore-firebase.js builds and reads the
// links, main.js follows the route when the app starts.

/** Longest return route accepted (the hash routes of this app are far shorter). */
export const MAX_RETURN_ROUTE_LENGTH = 512;

/**
 * True for an in-app hash route ('#/...'), the only kind of return route the app follows.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isReturnRoute(value) {
  return typeof value === 'string' && value.length <= MAX_RETURN_ROUTE_LENGTH && /^#\/[^\s\p{Cc}]*$/u.test(value);
}

/**
 * Continue URL of a sign-in e-mail link: this page (origin + path) with the return route as ?next=<encoded>.
 * @param {{ origin: string, pathname: string }} loc usually `location`
 * @param {unknown} [next] the return route; ignored unless isReturnRoute(next)
 * @returns {string}
 */
export function emailLinkContinueUrl(loc, next) {
  const base = `${loc.origin}${loc.pathname}`;
  return isReturnRoute(next) ? `${base}?next=${encodeURIComponent(next)}` : base;
}

/**
 * The return route carried by a sign-in e-mail link: the `next` parameter of the address, or the one inside its
 * `continueUrl` parameter; null when missing or not a hash route.
 * @param {string} href the address the link opened
 * @returns {string | null}
 */
export function returnRouteOfLink(href) {
  try {
    const url = new URL(href);
    let next = url.searchParams.get('next');
    if (next === null) {
      const continueUrl = url.searchParams.get('continueUrl');
      if (continueUrl) next = new URL(continueUrl, url.href).searchParams.get('next');
    }
    return isReturnRoute(next) ? next : null;
  } catch {
    return null;
  }
}

/**
 * The address the app starts from after an e-mail link: `href` without its `next` parameter and, when it shows
 * the home route (no hash, '#' or '#/'), with the return route as hash: `preferred` (from completeEmailLink)
 * when valid, else the `next` parameter. A route that is not a hash route is never followed.
 * @param {string} href the current address
 * @param {unknown} [preferred] the return route completeEmailLink gave
 * @returns {{ href: string, route: string | null }} `route` = the return route now in the hash, else null
 */
export function addressAfterSignIn(href, preferred = null) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return { href, route: null };
  }
  const fromAddress = url.searchParams.get('next');
  if (fromAddress !== null) url.searchParams.delete('next');
  const route = [preferred, fromAddress].find(isReturnRoute) || null;
  if (!route || (url.hash !== '' && url.hash !== '#/')) return { href: url.href, route: null };
  url.hash = route;
  return { href: url.href, route };
}
