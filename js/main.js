// Entry point: keeps a demo flag given in the hash, picks the backend (Firebase or demo), completes e-mail link
// sign-in (following the return route of the link), mounts the app and reports a failed sign-in link.
import { html, render } from './ui/preact.js';
import { initStore, keepDemoFlag } from './store/index.js';
import { addressAfterSignIn } from './store/links.js';
import { App } from './ui/app.js';
import { toast } from './ui/components.js';

// Return route that views/home.js remembers before signing in (its NEXT_KEY): once the route carried by the
// e-mail link has been followed, the remembered one must not send the user there again later.
const REMEMBERED_ROUTE_KEY = 'af1.nextAfterLogin';

const root = document.getElementById('app');

function showFatal(err) {
  console.error(err);
  const box = document.createElement('div');
  box.className = 'boot boot-error';
  const title = document.createElement('p');
  title.textContent = 'Impossibile avviare il Campionato Artisan F1.';
  const detail = document.createElement('p');
  detail.className = 'small';
  detail.textContent = String((err && err.message) || err);
  const hint = document.createElement('p');
  hint.className = 'small muted';
  hint.textContent = 'Controlla la connessione e ricarica la pagina. Se il problema continua, avvisa l’organizzatore.';
  box.append(title, detail, hint);
  root.replaceChildren(box);
}

const askEmail = async () =>
  window.prompt('Per completare l’accesso, inserisci l’indirizzo email a cui è arrivato il link:') || '';

/**
 * Completes the sign-in when the page is an e-mail link. Afterwards the address loses its ?next= and shows the
 * return route of the link (only an in-app '#/...' route, and only over the home route), unless a reload must
 * retry the link: then the whole address stays as it is.
 * @param {object} auth the Auth adapter
 * @returns {Promise<Error | null>} the failure to show, or null
 */
async function completeSignInLink(auth) {
  let result = false;
  let failure = null;
  try {
    result = await auth.completeEmailLink(askEmail);
  } catch (err) {
    console.warn('Accesso tramite link non completato', err);
    failure = err || new Error('Accesso tramite link non riuscito.');
  }
  if (failure && failure.retryable) return failure;
  const signedIn = !!result && typeof result === 'object';
  const { href, route } = addressAfterSignIn(location.href, signedIn ? result.next : null);
  if (href !== location.href) {
    try {
      history.replaceState(history.state, '', href);
    } catch {
      // the address stays as it is: purely cosmetic
    }
  }
  if (signedIn && route) {
    try {
      localStorage.removeItem(REMEMBERED_ROUTE_KEY);
    } catch {
      // storage blocked: nothing was remembered
    }
  }
  return failure;
}

try {
  keepDemoFlag();
  const store = await initStore();
  const linkFailure = await completeSignInLink(store.auth);
  root.replaceChildren();
  render(html`<${App} store=${store} />`, root);
  if (linkFailure) {
    toast(linkFailure.message || 'Accesso tramite link non riuscito.', { tone: 'danger', timeout: 12000 });
  }
} catch (err) {
  showFatal(err);
}
