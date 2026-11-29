// App frame: top bar, demo ribbon, routing, league shell with tabs, footer.
import { html, useEffect, useErrorBoundary, useMemo, useRef, useState } from './preact.js';
import { Icon } from './icons.js';
import { Avatar, Badge, Button, Card, ErrorBox, Loading, OverlayHost, confirmDialog, promptDialog, toast } from './components.js';
import { GpStatusBadge } from './chips.js';
import {
  LeagueContext,
  StoreContext,
  UserContext,
  href,
  navigate,
  useAuthState,
  useLeagueData,
  useNow,
  useRoute,
  useStore,
  useUser,
} from './hooks.js';
import { deriveLeague } from './derive.js';
import { CardPreviewLayer } from './decklist-view.js';
import { HomeView, CreateLeagueView, JoinView, SignInView } from '../views/home.js';
import { OverviewView } from '../views/overview.js';
import { DecksView, DeckView } from '../views/decks.js';
import { GpView } from '../views/gp.js';
import { StandingsView } from '../views/standings.js';
import { AdminView } from '../views/admin.js';
import { RulesView } from '../views/rules.js';

/* ---------------------------------------------------------------- root */

export function App({ store }) {
  const auth = useAuthState(store.auth);
  return html`<${StoreContext.Provider} value=${store}>
    <${UserContext.Provider} value=${auth}>
      <div class="app">
        <${Topbar} />
        ${store.mode === 'demo' && html`<${DemoRibbon} />`}
        <main class="main" id="main">
          <${Routes} />
        </main>
        <${Footer} />
      </div>
      <${OverlayHost} />
      <${CardPreviewLayer} />
    </${UserContext.Provider}>
  </${StoreContext.Provider}>`;
}

/* ---------------------------------------------------------------- routing */

function Routes() {
  const route = useRoute();
  const { path, query } = route;
  const pathKey = path.join('/');
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [pathKey]);

  let content;
  if (path.length === 0) content = html`<${HomeView} />`;
  else if (path[0] === 'accedi') content = html`<${SignInView} next=${query.next} />`;
  else if (path[0] === 'nuovo') content = html`<${RequireSignIn} message="Accedi per creare un campionato."><${CreateLeagueView} /></${RequireSignIn}>`;
  else if (path[0] === 'regolamento') content = html`<${RulesView} />`;
  else if (path[0] === 'l' && path[1] && path[2] === 'entra') content = html`<${JoinView} lid=${path[1]} code=${path[3] || ''} />`;
  else if (path[0] === 'l' && path[1]) content = html`<${LeagueShell} key=${path[1]} lid=${path[1]} rest=${path.slice(2)} query=${query} />`;
  else content = html`<${NotFound} />`;

  // League pages keep one shell (and its live data) across their tabs; each tab has its own error boundary.
  const inLeague = path[0] === 'l' && path[1] && path[2] !== 'entra';
  return html`<${Boundary} key=${inLeague ? `l/${path[1]}` : pathKey}>${content}</${Boundary}>`;
}

function Boundary({ children }) {
  const [error, reset] = useErrorBoundary((err) => console.error(err));
  if (error) {
    return html`<${ErrorBox}
      title="Errore inatteso nella pagina"
      error=${error}
      retry=${() => {
        reset();
      }}
    />`;
  }
  return children;
}

export function NotFound({ title = 'Pagina non trovata', children }) {
  return html`<${Card}>
    <div class="empty">
      <${Icon} name="flag" size=${36} />
      <div class="empty-title">${title}</div>
      <div>${children || 'Il link potrebbe essere sbagliato o non più valido.'}</div>
      <${Button} href="#/" variant="primary" icon="home">Torna alla home</${Button}>
    </div>
  </${Card}>`;
}

/** Renders children only for signed-in users, otherwise a sign-in prompt that comes back here. */
export function RequireSignIn({ children, message = 'Accedi per continuare.' }) {
  const { user, ready } = useUser();
  if (!ready) return html`<${Loading} />`;
  if (!user) {
    const next = location.hash || '#/';
    return html`<${Card} tone="accent">
      <div class="empty">
        <${Icon} name="lock" size=${36} />
        <div class="empty-title">Serve l'accesso</div>
        <div>${message}</div>
        <${Button} variant="primary" icon="login" href=${href('accedi', { next })}>Accedi</${Button}>
      </div>
    </${Card}>`;
  }
  return children;
}

/* ---------------------------------------------------------------- league shell */

const TABS = [
  { key: '', label: 'Panoramica', icon: 'gauge' },
  { key: 'gp', label: 'Gran Premio', icon: 'flag' },
  { key: 'mazzi', label: 'Mazzi', icon: 'cards' },
  { key: 'classifiche', label: 'Classifiche', icon: 'trophy' },
  { key: 'regolamento', label: 'Regolamento', icon: 'book' },
  { key: 'gestione', label: 'Gestione', icon: 'sliders', adminOnly: true },
];

function LeagueShell({ lid, rest, query }) {
  const { user } = useUser();
  const { data, error, loading } = useLeagueData(lid);
  const now = useNow(15000);
  const ctx = useMemo(() => (data && data.league ? deriveLeague(data, user, now) : null), [data, user, now]);

  if (loading) return html`<${Loading} label="Caricamento del campionato…" />`;
  if (error) return html`<${ErrorBox} title="Impossibile caricare il campionato" error=${error} retry=${() => location.reload()} />`;
  if (!ctx) return html`<${NotFound} title="Campionato non trovato">Controlla il link o chiedi all'organizzatore un nuovo invito.</${NotFound}>`;

  const tab = rest[0] || '';
  const { league } = ctx;
  let view;
  if (tab === '') view = html`<${OverviewView} />`;
  else if (tab === 'gp') {
    const n = Number(rest[1] || league.currentGp);
    view = ctx.gpByNumber[n]
      ? html`<${GpView} key=${n} gpNumber=${n} />`
      : html`<${NotFound} title=${`Il GP ${rest[1]} non esiste ancora`}>I Gran Premi si aprono uno alla volta.</${NotFound}>`;
  } else if (tab === 'mazzi') {
    view = rest[1] ? html`<${DeckView} key=${rest[1]} deckId=${rest[1]} query=${query} />` : html`<${DecksView} />`;
  } else if (tab === 'classifiche') view = html`<${StandingsView} />`;
  else if (tab === 'regolamento') view = html`<${RulesView} league=${league} />`;
  else if (tab === 'gestione') {
    view = ctx.isAdmin
      ? html`<${AdminView} />`
      : html`<${NotFound} title="Solo per gli organizzatori">Questa sezione è riservata a chi gestisce il campionato.</${NotFound}>`;
  } else view = html`<${NotFound} />`;

  const gpCount = league.settings?.gpCount ?? 4;
  return html`<${LeagueContext.Provider} value=${ctx}>
    <header class="league-head">
      <div class="league-title-row">
        <h1>${league.name}</h1>
        ${league.status === 'finished'
          ? html`<${Badge} tone="ok" icon="trophy">Stagione conclusa</${Badge}>`
          : html`<${Badge} tone="outline">GP ${league.currentGp} di ${gpCount}</${Badge}>
              ${ctx.currentGp && html`<${GpStatusBadge} status=${ctx.currentGp.status} number=${ctx.currentGp.number} />`}`}
        ${ctx.isAdmin && html`<${Badge} tone="info" icon="crown">Organizzatore</${Badge}>`}
      </div>
      <nav class="tabs" aria-label="Sezioni del campionato">
        ${TABS.filter((t) => !t.adminOnly || ctx.isAdmin).map((t) => {
          const target = t.key === 'gp' ? href('l', lid, 'gp', league.currentGp) : t.key ? href('l', lid, t.key) : href('l', lid);
          const active = t.key === tab;
          return html`<a class=${`tab${active ? ' active' : ''}`} href=${target} aria-current=${active ? 'page' : undefined}>
            <${Icon} name=${t.icon} size=${16} />${t.key === 'gp' ? `GP ${league.currentGp}` : t.label}
          </a>`;
        })}
      </nav>
    </header>
    <${Boundary} key=${rest.join('/')}>${view}</${Boundary}>
  </${LeagueContext.Provider}>`;
}

/* ---------------------------------------------------------------- chrome */

function Topbar() {
  const { user, ready } = useUser();
  // useRoute re-renders the bar on navigation, so «Accedi» always comes back to the page being viewed.
  const route = useRoute();
  const next = route.path[0] === 'accedi' ? route.query.next || '#/' : route.hash;
  return html`<header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="#/" aria-label="Campionato Artisan F1 — home">
        <span class="brand-mark" aria-hidden="true"></span>
        <span>Artisan <span class="brand-f1">F1</span></span>
        <span class="brand-sub">Campionato di Magic</span>
      </a>
      <div class="topbar-spacer"></div>
      <a class="btn btn-ghost btn-sm hide-sm" href="#/regolamento"><${Icon} name="book" size=${16} />Regolamento</a>
      ${ready && (user ? html`<${UserMenu} user=${user} />` : html`<a class="btn btn-primary btn-sm" href=${href('accedi', { next })}>Accedi</a>`)}
    </div>
  </header>`;
}

function UserMenu({ user }) {
  const { auth, mode } = useStore();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const demoUsers = mode === 'demo' && auth.demoUsers ? auth.demoUsers() : [];
  const createDemoUser = async () => {
    setOpen(false);
    const name = await promptDialog({
      title: 'Nuovo utente demo',
      label: 'Nome',
      placeholder: 'es. Marco',
      confirmLabel: 'Crea e usa',
      validate: (v) => (v.trim().length < 2 ? 'Scrivi almeno 2 caratteri.' : null),
    });
    if (name) {
      auth.demoCreateUser(name.trim());
      toast(`Ora stai usando l'app come ${name.trim()}.`, { tone: 'ok' });
    }
  };

  return html`<div class="menu" ref=${ref}>
    <button type="button" class="btn btn-ghost btn-sm" aria-haspopup="menu" aria-expanded=${open ? 'true' : 'false'} onClick=${() => setOpen(!open)}>
      <${Avatar} name=${user.displayName} photoURL=${user.photoURL} size=${26} />
      <span class="hide-sm">${user.displayName}</span>
      <${Icon} name="chevron-down" size=${14} />
    </button>
    ${open &&
    html`<div class="menu-panel" role="menu">
      <div class="menu-label">${mode === 'demo' ? 'Utente demo' : user.email || 'Account'}</div>
      <a class="menu-item" role="menuitem" href="#/" onClick=${() => setOpen(false)}><${Icon} name="home" />I miei campionati</a>
      <a class="menu-item show-sm" role="menuitem" href="#/regolamento" onClick=${() => setOpen(false)}><${Icon} name="book" />Regolamento</a>
      ${mode === 'demo' &&
      html`<div class="menu-sep"></div>
        <div class="menu-label">Gioca come…</div>
        ${demoUsers.map(
          (u) => html`<button
            type="button"
            role="menuitemradio"
            aria-checked=${u.uid === user.uid ? 'true' : 'false'}
            class=${`menu-item${u.uid === user.uid ? ' active' : ''}`}
            onClick=${() => {
              auth.demoSwitch(u.uid);
              setOpen(false);
            }}
          >
            <${Avatar} name=${u.displayName} size=${22} />${u.displayName}${u.uid === user.uid && html`<${Icon} name="check" size=${16} />`}
          </button>`
        )}
        <button type="button" class="menu-item" onClick=${createDemoUser}><${Icon} name="user-plus" />Nuovo utente demo…</button>`}
      <div class="menu-sep"></div>
      <button
        type="button"
        class="menu-item"
        role="menuitem"
        onClick=${async () => {
          setOpen(false);
          await auth.signOut();
          navigate('#/');
        }}
      >
        <${Icon} name="logout" />Esci
      </button>
    </div>`}
  </div>`;
}

function DemoRibbon() {
  const reset = async () => {
    const ok = await confirmDialog({
      title: 'Azzerare i dati demo?',
      message: 'Campionati, mazzi e risultati della modalità demo verranno cancellati da questo browser. Gli utenti demo restano.',
      confirmLabel: 'Azzera',
      danger: true,
    });
    if (!ok) return;
    try {
      localStorage.removeItem('af1.demo.db');
    } catch {
      /* ignore */
    }
    location.hash = '#/';
    location.reload();
  };
  return html`<div class="demo-ribbon">
    <div class="demo-ribbon-inner">
      <${Badge} tone="warn" icon="info">Modalità demo</${Badge}>
      <span>I dati restano solo in questo browser. Apri un'altra scheda e scegli un altro utente per giocare in più persone.</span>
      <button type="button" class="btn btn-ghost btn-sm" onClick=${reset}><${Icon} name="trash" size=${14} />Azzera dati demo</button>
    </div>
  </div>`;
}

function Footer() {
  const { mode } = useStore();
  return html`<footer class="footer">
    <div class="footer-inner">
      <span>Campionato Artisan F1 · Si gioca su Endstep · Dati delle carte da <a href="https://scryfall.com" target="_blank" rel="noopener">Scryfall</a></span>
      <span>${mode === 'demo' ? 'Modalità demo (dati locali)' : 'Dati sincronizzati con Firebase'}</span>
    </div>
  </footer>`;
}
