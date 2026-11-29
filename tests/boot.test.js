// Tests for the boot helpers: the demo flag of the address (js/store/index.js) and the return route of e-mail
// sign-in links (js/store/links.js). Both only read the strings they get, so no real location is touched.
import { test, assert } from './harness.js';
import { demoFlagAddress, isDemoRequested, keepDemoFlag } from '../js/store/index.js';
import {
  MAX_RETURN_ROUTE_LENGTH,
  addressAfterSignIn,
  emailLinkContinueUrl,
  isReturnRoute,
  returnRouteOfLink,
} from '../js/store/links.js';

const loc = (pathname, search, hash) => ({ pathname, search, hash });

// ------------------------------------------------------------------------------------------------ demo flag

test('isDemoRequested: demo=1 or demo=true in the query string or in the query of the hash route', () => {
  assert.equal(isDemoRequested(loc('/', '?demo=1', '')), true);
  assert.equal(isDemoRequested(loc('/', '?x=2&demo=true', '#/l/abc')), true);
  assert.equal(isDemoRequested(loc('/', '', '#/l/abc?demo=1')), true);
  assert.equal(isDemoRequested(loc('/', '', '#/?tab=2&demo=true')), true);
  assert.equal(isDemoRequested(loc('/', '?demo=0', '#/')), false);
  assert.equal(isDemoRequested(loc('/', '', '#/l/demo=1')), false, 'demo=1 in the path of the hash is not a flag');
  assert.equal(isDemoRequested(loc('/', '', '')), false);
  assert.equal(isDemoRequested({}), false);
  assert.equal(isDemoRequested(null), false);
});

test('demoFlagAddress: a flag found only in the hash moves to the query string, the rest is kept as written', () => {
  assert.equal(demoFlagAddress(loc('/artisan-f1/', '', '#/?demo=1')), '/artisan-f1/?demo=1#/');
  assert.equal(demoFlagAddress(loc('/', '', '#/l/abc?demo=1')), '/?demo=1#/l/abc');
  assert.equal(
    demoFlagAddress(loc('/app/', '?lang=it', '#/accedi?next=%23%2Fl%2Fabc&demo=true&x=a+b')),
    '/app/?lang=it&demo=1#/accedi?next=%23%2Fl%2Fabc&x=a+b'
  );
  assert.equal(demoFlagAddress(loc('/', '?demo=0', '#/?demo=1')), '/?demo=1#/', 'a demo=0 in the query is replaced');
  assert.equal(demoFlagAddress(loc('/', '', '#?demo=1')), '/?demo=1#');
  // Nothing to do: already in the query string, or not requested at all.
  assert.equal(demoFlagAddress(loc('/', '?demo=1', '#/?demo=1')), null);
  assert.equal(demoFlagAddress(loc('/', '', '#/l/abc')), null);
  assert.equal(demoFlagAddress(loc('/', '', '#/l/abc?demo=0')), null);
  assert.equal(demoFlagAddress(loc('/', '?demo=1', '#/')), null);
  assert.equal(demoFlagAddress(null), null);
  // The new address still asks for demo mode, and hash navigation can no longer lose it.
  const moved = new URL(demoFlagAddress(loc('/', '', '#/l/abc?demo=1')), 'https://example.github.io');
  assert.equal(isDemoRequested(moved), true);
  assert.equal(isDemoRequested({ search: moved.search, hash: '#/l/abc/mazzi' }), true);
});

test('keepDemoFlag: replaces the address without a new history entry, only when needed', () => {
  const calls = [];
  const hist = { state: { keep: true }, replaceState: (...args) => calls.push(args) };
  assert.equal(keepDemoFlag(loc('/x/', '', '#/gp/2?demo=1'), hist), true);
  assert.deepEqual(calls, [[{ keep: true }, '', '/x/?demo=1#/gp/2']]);
  assert.equal(keepDemoFlag(loc('/x/', '?demo=1', '#/gp/2'), hist), false);
  assert.equal(calls.length, 1);
  const failing = { state: null, replaceState: () => { throw new Error('SecurityError'); } };
  assert.equal(keepDemoFlag(loc('/x/', '', '#/?demo=1'), failing), false);
  assert.equal(keepDemoFlag(loc('/x/', '', '#/?demo=1'), null), false);
});

// ------------------------------------------------------------------------------------------------ e-mail link return route

test('isReturnRoute: only in-app hash routes', () => {
  for (const ok of ['#/', '#/l/abc', '#/l/abc/entra/K7M2Q9XW3P', '#/accedi?next=%23%2Fl%2Fabc']) assert.ok(isReturnRoute(ok), ok);
  for (const bad of [
    null,
    undefined,
    42,
    '',
    '#',
    '/l/abc',
    'l/abc',
    'https://evil.example/#/l/abc',
    'javascript:alert(1)',
    '#/l/a b',
    '#/l/abc\n',
    `#/${'x'.repeat(MAX_RETURN_ROUTE_LENGTH)}`,
  ]) {
    assert.ok(!isReturnRoute(bad), String(bad));
  }
});

test('emailLinkContinueUrl: this page with the return route as ?next=; no route, no parameter', () => {
  const here = { origin: 'https://anna.github.io', pathname: '/artisan-f1/' };
  assert.equal(
    emailLinkContinueUrl(here, '#/l/abc/entra/K7M2'),
    'https://anna.github.io/artisan-f1/?next=%23%2Fl%2Fabc%2Fentra%2FK7M2'
  );
  assert.equal(emailLinkContinueUrl(here), 'https://anna.github.io/artisan-f1/');
  assert.equal(emailLinkContinueUrl(here, 'https://evil.example/'), 'https://anna.github.io/artisan-f1/');
  assert.equal(emailLinkContinueUrl(here, '#/l/a b'), 'https://anna.github.io/artisan-f1/');
});

test('returnRouteOfLink: the next parameter of the link, or the one inside its continueUrl', () => {
  const continueUrl = emailLinkContinueUrl({ origin: 'https://anna.github.io', pathname: '/af1/' }, '#/l/abc/entra/K7M2');
  const params = 'apiKey=AIza&oobCode=xyz&mode=signIn&lang=it';
  assert.equal(returnRouteOfLink(`${continueUrl}&${params}`), '#/l/abc/entra/K7M2');
  assert.equal(
    returnRouteOfLink(`https://anna.github.io/af1/?${params}&continueUrl=${encodeURIComponent(continueUrl)}`),
    '#/l/abc/entra/K7M2'
  );
  assert.equal(returnRouteOfLink(`https://anna.github.io/af1/?${params}`), null);
  assert.equal(returnRouteOfLink(`https://anna.github.io/af1/?next=${encodeURIComponent('https://evil.example/')}&${params}`), null);
  assert.equal(returnRouteOfLink('not a url'), null);
});

test('addressAfterSignIn: drops ?next= and shows the return route over the home route only', () => {
  const base = 'https://anna.github.io/af1/';
  const route = '#/l/abc/entra/K7M2';
  const withNext = `${base}?next=${encodeURIComponent(route)}`;
  assert.deepEqual(addressAfterSignIn(withNext, route), { href: `${base}${route}`, route });
  assert.deepEqual(addressAfterSignIn(withNext), { href: `${base}${route}`, route }, 'from the address');
  assert.deepEqual(addressAfterSignIn(`${withNext}#/`, null), { href: `${base}${route}`, route });
  assert.deepEqual(addressAfterSignIn(`${base}?demo=1&next=${encodeURIComponent(route)}`, route), {
    href: `${base}?demo=1${route}`,
    route,
  });
  // The completed link's route wins over the parameter; invalid routes are never followed.
  assert.deepEqual(addressAfterSignIn(withNext, '#/nuovo'), { href: `${base}#/nuovo`, route: '#/nuovo' });
  assert.deepEqual(addressAfterSignIn(withNext, 'https://evil.example/'), { href: `${base}${route}`, route });
  const evil = `${base}?next=${encodeURIComponent('//evil.example/x')}`;
  assert.deepEqual(addressAfterSignIn(evil), { href: base, route: null });
  // Another page is open: the parameter goes, the page stays.
  assert.deepEqual(addressAfterSignIn(`${withNext}#/regolamento`, route), { href: `${base}#/regolamento`, route: null });
  // Nothing to do.
  assert.deepEqual(addressAfterSignIn(`${base}#/l/xyz`), { href: `${base}#/l/xyz`, route: null });
  assert.deepEqual(addressAfterSignIn(base, null), { href: base, route: null });
  assert.deepEqual(addressAfterSignIn('not a url', route), { href: 'not a url', route: null });
});
