// Entry views: landing / my championships, sign-in, create a championship, join through an invite link.
import { html, useEffect, useState } from '../ui/preact.js';
import { Alert, Avatar, Badge, Button, Card, Checkbox, EmptyState, ErrorBox, Field, Loading, PageHead, Segmented, toast, useFieldId } from '../ui/components.js';
import { href, navigate, useAction, useAsync, useLeagueData, useNow, useStore, useUser } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { joinNames, plural } from '../ui/format.js';
import { DEFAULT_SETTINGS } from '../logic/settings.js';
import { isRevealed } from '../logic/phases.js';
import { loadPool } from '../logic/cards.js';
import { seedDemoLeague } from '../store/demo-seed.js';
import { MatchPointsFields, parseMatchPoints } from './admin.js';

const NEXT_KEY = 'af1.nextAfterLogin';

function rememberNext(next) {
  try {
    if (next) localStorage.setItem(NEXT_KEY, next);
  } catch {
    /* storage unavailable */
  }
}

function takeNext() {
  try {
    const next = localStorage.getItem(NEXT_KEY);
    localStorage.removeItem(NEXT_KEY);
    return next;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- home */

const [WIN_20, WIN_21, LOSS_12] = DEFAULT_SETTINGS.matchPoints;

const STEPS = [
  { icon: 'cards', title: 'Consegna', text: 'Ogni scuderia consegna due mazzi Artisan (DSK, DFT, EOE). Le liste restano nascoste fino alla pubblicazione.' },
  {
    icon: 'dice',
    title: 'Draft',
    text: 'A ogni Gran Premio i piloti scelgono a turno il mazzo da guidare, a partire dall’ultimo in classifica. Nessuno può riprendere un mazzo che ha già guidato.',
  },
  { icon: 'swords', title: 'Gara', text: 'Turni alla svizzera al meglio di tre game, su Endstep. I risultati si segnano dal telefono; chi è assente perde a tavolino.' },
  {
    icon: 'trophy',
    title: 'Punti',
    text: `${WIN_20} punti per un 2-0, ${WIN_21} per un 2-1, ${LOSS_12} per un 1-2, al pilota e al costruttore del mazzo; i mazzi che nessuno sceglie non fanno punti. Alla fine della stagione si assegnano i due titoli.`,
  },
];

function Landing() {
  const { mode } = useStore();
  return html`<div class="stack">
    <section class="hero">
      <h1>Campionato Artisan <span class="accent">F1</span></h1>
      <p>
        Le scuderie costruiscono i mazzi, i piloti li guidano: a ogni Gran Premio si sceglie il mazzo nel draft e si gioca un torneo
        alla svizzera. Si corre per due titoli: il campionato piloti, per tutti, e quello costruttori, per chi costruisce i mazzi.
      </p>
      <div class="row" style="margin-top:18px">
        <${Button} variant="primary" size="lg" icon="login" href=${href('accedi')}>
          ${mode === 'demo' ? 'Prova la demo' : 'Accedi per iniziare'}
        </${Button}>
        <${Button} variant="secondary" size="lg" icon="book" href="#/regolamento">Leggi il regolamento</${Button}>
      </div>
    </section>
    <div class="grid-auto">
      ${STEPS.map(
        (s, i) => html`<${Card} key=${s.title}>
          <div class="stack-sm">
            <div class="row"><span class="num-badge">${i + 1}</span><h3 class="mb-0">${s.title}</h3><${Icon} name=${s.icon} /></div>
            <p class="muted mb-0">${s.text}</p>
          </div>
        </${Card}>`
      )}
    </div>
  </div>`;
}

function LeagueList() {
  const { api, mode, auth } = useStore();
  const { user } = useUser();
  const { value: leagues, error, loading, reload } = useAsync(() => api.listMyLeagues(), [user.uid]);
  const [run, busy] = useAction();

  const seed = (stage) =>
    run(async () => {
      const pool = await loadPool(DEFAULT_SETTINGS.sets);
      const lid = await seedDemoLeague({ api, auth, pool, stage });
      navigate(href('l', lid));
    }, { success: 'Campionato di esempio pronto!' });

  return html`<div class="stack">
    <${PageHead}
      title="I miei campionati"
      subtitle=${`Ciao ${user.displayName}!`}
      actions=${html`<${Button} variant="primary" icon="plus" href="#/nuovo">Crea campionato</${Button}>`}
    />
    ${loading && html`<${Loading} />`}
    ${error && html`<${ErrorBox} error=${error} retry=${reload} />`}
    ${leagues &&
    (leagues.length
      ? html`<div class="grid-auto">
          ${leagues.map(
            (l) => html`<a key=${l.id} class="card deck-card" href=${href('l', l.id)} style="--team:var(--accent)">
              <div class="row-between">
                <span class="deck-card-name">${l.name}</span>
                <${Icon} name="chevron-right" />
              </div>
              <div class="row">
                ${l.status === 'finished'
                  ? html`<${Badge} tone="ok" icon="trophy">Concluso</${Badge}>`
                  : html`<${Badge} tone="outline">GP ${l.currentGp} in corso</${Badge}>`}
                ${l.isOwner ? html`<${Badge} tone="info" icon="crown">Creatore</${Badge}>` : l.isAdmin && html`<${Badge} tone="info" icon="crown">Organizzatore</${Badge}>`}
              </div>
            </a>`
          )}
        </div>`
      : html`<${Card}>
          <${EmptyState}
            icon="flag"
            title="Nessun campionato, per ora"
            action=${html`<${Button} variant="primary" icon="plus" href="#/nuovo">Crea il primo campionato</${Button}>`}
          >
            Hai ricevuto un link d’invito? Aprilo per entrare nel campionato dei tuoi amici.
          </${EmptyState}>
        </${Card}>`)}
    ${mode === 'demo' &&
    html`<${Card} title="Campionato di esempio" icon="star" tone="flat">
      <p class="muted">
        Crea in un attimo un campionato con sei piloti, per provare tutto il flusso: Anna, Bruno, Carla e Dario sono costruttori
        con otto mazzi legali, Elena e Fabio solo piloti. Dal menu utente puoi poi giocare come uno qualsiasi di loro.
      </p>
      <div class="row">
        <${Button} icon="play" loading=${busy} onClick=${() => seed('start')}>Inizio stagione</${Button}>
        <${Button} icon="flag" loading=${busy} onClick=${() => seed('midseason')}>Dopo il primo GP</${Button}>
      </div>
      <p class="small muted mb-0" style="margin-top:10px">
        «Inizio stagione»: liste del GP 1 pubbliche, il draft si può avviare. «Dopo il primo GP»: il GP 1 è concluso e il GP 2 è in
        sviluppo.
      </p>
    </${Card}>`}
  </div>`;
}

export function HomeView() {
  const { user, ready } = useUser();
  useEffect(() => {
    if (user) {
      const next = takeNext();
      if (next && next !== '#/' && next !== location.hash) navigate(next, { replace: true });
    }
  }, [user?.uid]);
  if (!ready) return html`<${Loading} />`;
  return user ? html`<${LeagueList} />` : html`<${Landing} />`;
}

/* ---------------------------------------------------------------- sign-in */

function DemoSignIn() {
  const { auth } = useStore();
  const [name, setName] = useState('');
  const users = auth.demoUsers ? auth.demoUsers() : [];
  const id = useFieldId('demo-name');
  const create = (e) => {
    e.preventDefault();
    const n = name.trim();
    if (n.length < 2) {
      toast('Scrivi un nome di almeno 2 caratteri.', { tone: 'warn' });
      return;
    }
    auth.demoCreateUser(n);
  };
  return html`<${Card} title="Chi sei? (modalità demo)" icon="users" tone="accent">
    <div class="stack">
      <p class="muted mb-0">
        In modalità demo non serve un account: scegli un utente o creane uno. Ogni scheda del browser può essere un giocatore
        diverso.
      </p>
      ${users.length > 0 &&
      html`<div class="row">
        ${users.map(
          (u) => html`<${Button} key=${u.uid} variant="secondary" onClick=${() => auth.demoSwitch(u.uid)}>
            <${Avatar} name=${u.displayName} size=${22} />${u.displayName}
          </${Button}>`
        )}
      </div>`}
      <form class="row" onSubmit=${create} style="align-items:flex-end">
        <${Field} label="Nuovo utente" id=${id} class="span-2">
          <input id=${id} class="input" value=${name} placeholder="es. Marco" onInput=${(e) => setName(e.currentTarget.value)} />
        </${Field}>
        <${Button} type="submit" variant="primary" icon="user-plus">Entra</${Button}>
      </form>
    </div>
  </${Card}>`;
}

function FirebaseSignIn({ next }) {
  const { auth } = useStore();
  const [run, busy] = useAction();
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState(null);
  const id = useFieldId('email');
  const sendLink = (e) => {
    e.preventDefault();
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      toast('Controlla l’indirizzo email.', { tone: 'warn' });
      return;
    }
    rememberNext(next);
    // The return route also travels in the link itself, for when it is opened in another browser.
    const target = typeof next === 'string' && next.startsWith('#/') ? next : null;
    run(async () => {
      await auth.sendEmailLink(value, target ? { next: target } : {});
      setSentTo(value);
    });
  };
  return html`<${Card} title="Accedi" icon="login" tone="accent">
    <div class="stack">
      <p class="muted mb-0">Serve solo per sapere chi sei: il nome che scegli sarà visibile agli altri partecipanti.</p>
      <${Button}
        variant="secondary"
        size="lg"
        block
        loading=${busy}
        onClick=${() => {
          rememberNext(next);
          run(() => auth.signInWithGoogle());
        }}
      >
        <${Icon} name="google" />Accedi con Google
      </${Button}>
      <div class="row" style="justify-content:center"><span class="muted small">oppure ricevi un link via email</span></div>
      ${sentTo
        ? html`<${Alert} tone="ok" title="Controlla la posta">
            Ti abbiamo inviato un link d’accesso a <strong>${sentTo}</strong>. Aprilo da questo dispositivo (guarda anche nello spam).
          </${Alert}>`
        : html`<form class="stack-sm" onSubmit=${sendLink}>
            <${Field} label="Email" id=${id} hint="Le email di accesso sono limitate: se puoi, accedi con Google.">
              <input id=${id} class="input" type="email" autocomplete="email" value=${email} placeholder="nome@esempio.it" onInput=${(e) => setEmail(e.currentTarget.value)} />
            </${Field}>
            <${Button} type="submit" variant="primary" icon="mail" loading=${busy}>Inviami il link</${Button}>
          </form>`}
    </div>
  </${Card}>`;
}

export function SignInView({ next }) {
  const { mode } = useStore();
  const { user, ready } = useUser();
  useEffect(() => {
    if (user) {
      takeNext();
      navigate(next && next.startsWith('#') ? next : '#/', { replace: true });
    }
  }, [user?.uid]);
  if (!ready) return html`<${Loading} />`;
  if (user) return html`<${Loading} label="Accesso effettuato…" />`;
  return html`<div style="max-width:520px;margin:0 auto" class="stack">
    ${mode === 'demo' ? html`<${DemoSignIn} />` : html`<${FirebaseSignIn} next=${next} />`}
  </div>`;
}

/* ---------------------------------------------------------------- create */

function NumberField({ label, hint, value, onChange, min, max }) {
  const id = useFieldId('num');
  return html`<${Field} label=${label} hint=${hint} id=${id}>
    <input id=${id} class="input" type="number" inputmode="numeric" min=${min} max=${max} value=${value} onInput=${(e) => onChange(e.currentTarget.value)} />
  </${Field}>`;
}

export function CreateLeagueView() {
  const { api } = useStore();
  const { user } = useUser();
  const [run, busy] = useAction();
  const d = DEFAULT_SETTINGS;
  const [form, setForm] = useState({
    name: '',
    organizerPlays: true,
    isConstructor: true,
    displayName: user?.displayName || '',
    gpCount: d.gpCount,
    decksPerConstructor: d.decksPerConstructor,
    minMain: d.minMain,
    maxSide: d.maxSide,
    maxCopies: d.maxCopies,
    maxChanges: d.maxChanges,
    matchPoints: [...d.matchPoints].map(String),
    sets: (d.sets || []).join(', '),
  });
  const [errors, setErrors] = useState({});
  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }));
  const nameId = useFieldId('league-name');
  const dnId = useFieldId('display-name');
  const setsId = useFieldId('sets');

  const submit = (e) => {
    e.preventDefault();
    const errs = {};
    const name = form.name.trim();
    if (name.length < 3) errs.name = 'Dai al campionato un nome di almeno 3 caratteri.';
    if (form.organizerPlays && form.displayName.trim().length < 2) errs.displayName = 'Scrivi il nome con cui ti vedranno gli altri.';
    const matchPoints = parseMatchPoints(form.matchPoints);
    if (!matchPoints) errs.matchPoints = 'Servono 4 numeri interi da 0 a 1000, dal più alto al più basso (es. 3, 2, 1, 0).';
    const sets = form.sets
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!sets.length || sets.some((s) => !/^[a-z0-9]{3,6}$/.test(s))) errs.sets = 'Usa i codici Scryfall dei set, es. dsk, dft, eoe.';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const settings = {
      gpCount: Number(form.gpCount),
      decksPerConstructor: Number(form.decksPerConstructor),
      minMain: Number(form.minMain),
      maxSide: Number(form.maxSide),
      maxCopies: Number(form.maxCopies),
      maxChanges: Number(form.maxChanges),
      sets,
      matchPoints,
    };
    run(async () => {
      const lid = await api.createLeague({
        name,
        settings,
        organizerPlays: form.organizerPlays,
        isConstructor: form.isConstructor,
        displayName: form.displayName.trim() || user.displayName,
      });
      navigate(href('l', lid, 'gestione'));
      toast('Campionato creato! Copia il link d’invito e mandalo agli altri partecipanti.', { tone: 'ok', timeout: 7000 });
    });
  };

  return html`<form class="stack" onSubmit=${submit} style="max-width:760px">
    <${PageHead} title="Nuovo campionato" subtitle="Le impostazioni predefinite seguono il regolamento del Campionato Artisan F1." />
    <${Card} title="Il campionato" icon="flag">
      <div class="stack">
        <${Field} label="Nome" id=${nameId} error=${errors.name}>
          <input id=${nameId} class="input" maxlength="60" value=${form.name} placeholder="es. Campionato Artisan F1 — Stagione 1" onInput=${(e) => set('name')(e.currentTarget.value)} />
        </${Field}>
        <${Checkbox} checked=${form.organizerPlays} onChange=${set('organizerPlays')}>
          <strong>Partecipo anche io</strong><br /><span class="small muted">Altrimenti sarai solo l’organizzatore.</span>
        </${Checkbox}>
        ${form.organizerPlays &&
        html`<div class="grid-2">
          <${Field} label="Il tuo nome nel campionato" id=${dnId} error=${errors.displayName}>
            <input id=${dnId} class="input" maxlength="40" value=${form.displayName} onInput=${(e) => set('displayName')(e.currentTarget.value)} />
          </${Field}>
          <${Field} label="Ruolo">
            <${Segmented}
              label="Ruolo"
              value=${form.isConstructor ? 'both' : 'pilot'}
              onChange=${(v) => set('isConstructor')(v === 'both')}
              options=${[
                { value: 'both', label: 'Pilota e costruttore' },
                { value: 'pilot', label: 'Solo pilota' },
              ]}
            />
          </${Field}>
        </div>`}
      </div>
    </${Card}>
    <${Card} title="Regole" icon="sliders" tone="flat">
      <details>
        <summary class="strong" style="cursor:pointer">Modifica le impostazioni (facoltativo)</summary>
        <div class="stack" style="margin-top:14px">
          <div class="grid-3">
            <${NumberField} label="Gran Premi" value=${form.gpCount} min="1" max="12" onChange=${set('gpCount')} />
            <${NumberField} label="Mazzi per costruttore" value=${form.decksPerConstructor} min="1" max="4" onChange=${set('decksPerConstructor')} />
            <${NumberField} label="Cambi per mazzo tra GP" value=${form.maxChanges} min="0" max="30" onChange=${set('maxChanges')} />
            <${NumberField} label="Main deck minimo" value=${form.minMain} min="20" max="100" onChange=${set('minMain')} />
            <${NumberField} label="Sideboard massima" value=${form.maxSide} min="0" max="30" onChange=${set('maxSide')} />
            <${NumberField} label="Copie massime" hint="Terre base escluse" value=${form.maxCopies} min="1" max="20" onChange=${set('maxCopies')} />
          </div>
          <${MatchPointsFields} values=${form.matchPoints} onChange=${set('matchPoints')} error=${errors.matchPoints} />
          <${Field}
            label="Set (comuni e non comuni)"
            id=${setsId}
            error=${errors.sets}
            hint="Codici Scryfall dei set principali. Con set diversi da dsk, dft, eoe il pool di carte viene scaricato da Scryfall."
          >
            <input id=${setsId} class="input" value=${form.sets} onInput=${(e) => set('sets')(e.currentTarget.value)} />
          </${Field}>
        </div>
      </details>
    </${Card}>
    <div class="row">
      <${Button} type="submit" variant="primary" size="lg" icon="flag" loading=${busy}>Crea campionato</${Button}>
      <${Button} variant="ghost" href="#/">Annulla</${Button}>
    </div>
  </form>`;
}

/* ---------------------------------------------------------------- join */

export function JoinView({ lid, code }) {
  const { api } = useStore();
  const { user, ready } = useUser();
  const { data, error, loading } = useLeagueData(lid);
  const [run, busy] = useAction();
  const [displayName, setDisplayName] = useState(user?.displayName || '');
  // No role is preselected: whoever only wants to play must not become a constructor by a distracted tap.
  const [role, setRole] = useState(null);
  const dnId = useFieldId('join-name');
  // Re-renders while the form is open: once the GP 1 publication time passes, only «Solo pilota» is offered.
  useNow(15000);

  // A different account (sign-in, or a demo user switch) starts from its own name.
  useEffect(() => {
    setDisplayName(user?.displayName || '');
  }, [user?.uid]);

  if (loading || !ready) return html`<${Loading} label="Apertura dell’invito…" />`;
  if (error) return html`<${ErrorBox} error=${error} title="Impossibile aprire l’invito" />`;
  if (!data || !data.league) {
    return html`<${Card}>
      <${EmptyState} icon="link" title="Invito non valido">Il campionato non esiste più o il link è sbagliato. Chiedi un nuovo link all’organizzatore.</${EmptyState}>
    </${Card}>`;
  }

  const { league, participants, gps } = data;
  const isMember = !!user && participants.some((p) => p.id === user.uid);
  const gp = gps.find((g) => g.number === league.currentGp);
  // As api.joinLeague: a constructor only in GP 1 before its lists are public.
  const canBeConstructor = league.currentGp === 1 && gp?.status === 'development' && !isRevealed(gp, Date.now());
  const chooseRole = canBeConstructor;
  const effectiveRole = chooseRole ? role : 'pilot';
  const others = participants
    .filter((p) => p.active !== false)
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || String(a.displayName).localeCompare(String(b.displayName), 'it'))
    .map((p) => p.displayName);

  const join = (e) => {
    e.preventDefault();
    const name = displayName.trim();
    if (name.length < 2) {
      toast('Scrivi il nome con cui ti vedranno gli altri (almeno 2 caratteri).', { tone: 'warn' });
      return;
    }
    if (effectiveRole == null) {
      toast('Scegli come partecipi: «Pilota e costruttore» oppure «Solo pilota».', { tone: 'warn' });
      return;
    }
    const wantsToBuild = effectiveRole === 'both';
    run(async () => {
      await api.joinLeague(lid, code, { displayName: name, isConstructor: wantsToBuild });
      // joinLeague stores a constructor only while the GP 1 lists are not public (its own clock, api.now()): the
      // publication time may have passed just before the form was sent.
      const downgraded = wantsToBuild && isRevealed(gp, api.now());
      navigate(href('l', lid));
      if (downgraded) {
        toast(`Ti diamo il benvenuto nel campionato, ${name}! Le liste del GP 1 sono appena state pubblicate: partecipi come solo pilota.`, {
          tone: 'warn',
          timeout: 9000,
        });
      } else {
        toast(`Ti diamo il benvenuto nel campionato, ${name}!`, { tone: 'ok' });
      }
    });
  };

  const watch = html`<${Button} href=${href('l', lid)}>Guarda il campionato</${Button}>`;
  const decks = plural(league.settings?.decksPerConstructor ?? DEFAULT_SETTINGS.decksPerConstructor, 'mazzo', 'mazzi');
  let roleHint;
  if (!canBeConstructor) roleHint = 'Le liste del GP 1 sono già pubbliche: entri come solo pilota e a ogni GP scegli nel draft il mazzo da guidare.';
  else if (effectiveRole === 'both') roleHint = `Consegnerai ${decks} per la tua scuderia e correrai per entrambi i titoli.`;
  else if (effectiveRole === 'pilot') roleHint = 'Giochi solo per il campionato piloti: a ogni GP scegli nel draft il mazzo da guidare.';
  else {
    roleHint = `Scegli «Pilota e costruttore» se costruirai ${decks} per una scuderia (corri per entrambi i titoli), «Solo pilota» se vuoi solo giocare (corri per il campionato piloti).`;
  }
  let body;
  if (isMember) {
    body = html`<${Alert}
      tone="ok"
      title="Fai già parte di questo campionato"
      actions=${html`<${Button} variant="primary" href=${href('l', lid)}>Vai al campionato</${Button}>`}
    />`;
  } else if (league.status === 'finished') {
    body = html`<${Alert} tone="info" icon="trophy" title="Stagione conclusa" actions=${watch}>
      La stagione è finita: non ci si può più iscrivere. Puoi comunque guardare classifiche e risultati.
    </${Alert}>`;
  } else if (!league.registrationOpen) {
    body = html`<${Alert} tone="warn" title="Iscrizioni chiuse" actions=${watch}>
      L’organizzatore ha chiuso le iscrizioni. Se vuoi partecipare, chiedigli di riaprirle.
    </${Alert}>`;
  } else if (!user) {
    body = html`<${Card} tone="accent">
      <div class="stack-sm">
        <p class="mb-0">Accedi per entrare nel campionato: ti servirà per consegnare i mazzi e segnare i risultati.</p>
        <${Button} variant="primary" icon="login" href=${href('accedi', { next: location.hash })}>Accedi per partecipare</${Button}>
      </div>
    </${Card}>`;
  } else {
    body = html`<form onSubmit=${join}>
      <${Card} title="Iscriviti" icon="user-plus" tone="accent" footer=${html`<${Button} type="submit" variant="primary" icon="check" loading=${busy}>Entra nel campionato</${Button}>`}>
        <div class="stack">
          <${Field} label="Il tuo nome nel campionato" id=${dnId}>
            <input id=${dnId} class="input" maxlength="40" value=${displayName} onInput=${(e) => setDisplayName(e.currentTarget.value)} />
          </${Field}>
          <${Field} label="Come partecipi" hint=${roleHint}>
            <${Segmented}
              label="Ruolo"
              value=${effectiveRole}
              onChange=${(v) => chooseRole && setRole(v)}
              options=${chooseRole
                ? [
                    { value: 'both', label: 'Pilota e costruttore' },
                    { value: 'pilot', label: 'Solo pilota' },
                  ]
                : [{ value: 'pilot', label: 'Solo pilota' }]}
            />
          </${Field}>
        </div>
      </${Card}>
    </form>`;
  }

  return html`<div class="stack" style="max-width:640px;margin:0 auto">
    <section class="hero">
      <p class="mb-0" style="text-transform:uppercase;letter-spacing:.08em;font-weight:700">Sei invitato a</p>
      <h1>${league.name}</h1>
      <p class="mb-0">
        ${others.length ? `${others.length === 1 ? 'Partecipa' : 'Partecipano'} già: ${joinNames(others)}.` : 'Sarai tra i primi a iscriverti.'}
        ${league.status === 'finished' ? ' La stagione è conclusa.' : ` Si corre il GP ${league.currentGp} di ${league.settings?.gpCount ?? 4}.`}
      </p>
    </section>
    ${body}
  </div>`;
}
