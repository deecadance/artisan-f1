// Shared UI components. Every view builds on these so the app looks and behaves consistently.
import { html, useState, useEffect, useErrorBoundary, useRef } from './preact.js';
import { Icon } from './icons.js';
import { formatDuration, formatDateTime, initials, ordinal } from './format.js';
import { shortFingerprint } from '../logic/hash.js';

const cx = (...parts) => parts.filter(Boolean).join(' ');

/* ---------------------------------------------------------------- buttons */

/**
 * Button or link styled as a button.
 * @param {{ variant?: 'primary'|'secondary'|'ghost'|'danger'|'ok', size?: 'sm'|'lg', block?: boolean,
 *   icon?: string, loading?: boolean, href?: string, type?: string, class?: string }} props
 */
export function Button({ variant = 'secondary', size, block, icon, loading, children, class: cls, type = 'button', href, ...rest }) {
  const hasText = children != null && children !== false && !(Array.isArray(children) && children.length === 0);
  const classes = cx('btn', `btn-${variant}`, size && `btn-${size}`, block && 'btn-block', !hasText && icon && 'btn-icon', cls);
  const iconEl = loading
    ? html`<span class="spinner" aria-hidden="true"></span>`
    : icon
      ? html`<${Icon} name=${icon} size=${size === 'sm' ? 16 : 18} />`
      : null;
  if (href) {
    return html`<a ...${rest} class=${classes} href=${href}>${iconEl}${children}</a>`;
  }
  return html`<button
    ...${rest}
    type=${type}
    class=${classes}
    disabled=${rest.disabled || loading}
    aria-busy=${loading ? 'true' : undefined}
  >
    ${iconEl}${children}
  </button>`;
}

/* ---------------------------------------------------------------- layout */

/** Card with optional title, icon, header actions and footer. tone: 'accent' | 'highlight' | 'flat' */
export function Card({ title, icon, actions, children, footer, tone, class: cls, id, bodyClass }) {
  return html`<section id=${id} class=${cx('card', tone && `card-${tone}`, cls)}>
    ${(title || actions) &&
    html`<div class="card-head">
      ${title && html`<h2 class="card-title">${icon && html`<${Icon} name=${icon} />`}${title}</h2>`}
      ${actions && html`<div class="row">${actions}</div>`}
    </div>`}
    <div class=${cx('card-body', bodyClass)}>${children}</div>
    ${footer && html`<div class="card-foot">${footer}</div>`}
  </section>`;
}

/** Page heading with optional subtitle and actions. */
export function PageHead({ title, subtitle, actions, level = 1 }) {
  const heading = level === 1 ? html`<h1>${title}</h1>` : html`<h2>${title}</h2>`;
  return html`<div class="page-head">
    <div>
      ${heading}
      ${subtitle && html`<p class="muted mb-0">${subtitle}</p>`}
    </div>
    ${actions && html`<div class="row">${actions}</div>`}
  </div>`;
}

/* ---------------------------------------------------------------- feedback */

/** tone: neutral | accent | ok | warn | danger | info | outline */
export function Badge({ tone = 'neutral', icon, children, title }) {
  return html`<span class=${cx('badge', tone !== 'neutral' && `badge-${tone}`)} title=${title}>
    ${icon && html`<${Icon} name=${icon} size=${12} />`}${children}
  </span>`;
}

/** tone: info | ok | warn | danger */
export function Alert({ tone = 'info', title, icon, children, actions }) {
  const defaultIcon = { info: 'info', ok: 'check-circle', warn: 'alert', danger: 'alert' }[tone] || 'info';
  return html`<div class=${cx('alert', `alert-${tone}`)} role=${tone === 'danger' ? 'alert' : 'status'}>
    <${Icon} name=${icon || defaultIcon} />
    <div style="flex:1;min-width:0">
      ${title && html`<p class="alert-title">${title}</p>`}
      ${children}
      ${actions && html`<div class="row" style="margin-top:10px">${actions}</div>`}
    </div>
  </div>`;
}

export function Spinner({ label }) {
  return html`<span class="spinner" role="status" aria-label=${label || 'Caricamento'}></span>`;
}

export function Loading({ label = 'Caricamento…' }) {
  return html`<div class="loading"><span class="spinner" aria-hidden="true"></span><span>${label}</span></div>`;
}

export function EmptyState({ icon = 'info', title, children, action }) {
  return html`<div class="empty">
    <${Icon} name=${icon} size=${36} />
    ${title && html`<div class="empty-title">${title}</div>`}
    ${children && html`<div>${children}</div>`}
    ${action}
  </div>`;
}

/** Shows an Error (or string) in Italian-friendly form. */
export function ErrorBox({ error, title = 'Qualcosa è andato storto', retry }) {
  if (!error) return null;
  const message = typeof error === 'string' ? error : error.message || String(error);
  return html`<${Alert}
    tone="danger"
    title=${title}
    actions=${retry && html`<${Button} size="sm" icon="refresh" onClick=${retry}>Riprova</${Button}>`}
  >
    <p>${message}</p>
  </${Alert}>`;
}

/**
 * Error boundary: a render error in `children` shows an ErrorBox with «Riprova» (which renders them again) in
 * their place, instead of taking down the whole page. Give it a `key` that changes with what it shows.
 */
export function Boundary({ children, title = 'Errore inatteso nella pagina' }) {
  const [error, reset] = useErrorBoundary((err) => console.error(err));
  if (error) {
    return html`<${ErrorBox}
      title=${title}
      error=${error}
      retry=${() => {
        reset();
      }}
    />`;
  }
  return children;
}

/* ---------------------------------------------------------------- forms */

let fieldSeq = 0;
/** Label + control + hint/error. Pass the control as children; `id` links the label. */
export function Field({ label, hint, error, id, children, class: cls }) {
  return html`<div class=${cx('field', cls)}>
    ${label && html`<label class="field-label" for=${id}>${label}</label>`}
    ${children}
    ${error ? html`<div class="field-error">${error}</div>` : hint ? html`<div class="field-hint">${hint}</div>` : null}
  </div>`;
}

/** Stable id for a form control within a component. */
export function useFieldId(prefix = 'f') {
  const ref = useRef(null);
  if (ref.current == null) ref.current = `${prefix}-${++fieldSeq}`;
  return ref.current;
}

export function Checkbox({ checked, onChange, children, disabled }) {
  return html`<label class="check">
    <input type="checkbox" checked=${!!checked} disabled=${disabled} onChange=${(e) => onChange?.(e.currentTarget.checked)} />
    <span>${children}</span>
  </label>`;
}

/** Segmented control: options = [{ value, label }] */
export function Segmented({ value, options, onChange, label }) {
  return html`<div class="segmented" role="radiogroup" aria-label=${label}>
    ${options.map(
      (o) => html`<button
        type="button"
        role="radio"
        aria-checked=${o.value === value ? 'true' : 'false'}
        class=${o.value === value ? 'active' : ''}
        onClick=${() => onChange(o.value)}
      >
        ${o.label}
      </button>`
    )}
  </div>`;
}

/* ---------------------------------------------------------------- overlays: toasts + dialogs */

const overlayListeners = new Set();
let toasts = [];
let dialogs = [];
let overlaySeq = 0;
const emitOverlay = () => overlayListeners.forEach((fn) => fn());

/**
 * Shows a toast. tone: info | ok | warn | danger.
 * @returns {number} id
 */
export function toast(message, { tone = 'info', timeout = 4500 } = {}) {
  const id = ++overlaySeq;
  toasts = [...toasts, { id, message, tone }];
  emitOverlay();
  if (timeout) setTimeout(() => dismissToast(id), timeout);
  return id;
}

export function dismissToast(id) {
  toasts = toasts.filter((t) => t.id !== id);
  emitOverlay();
}

/** Confirmation dialog. Resolves true/false. */
export function confirmDialog({ title = 'Confermi?', message, confirmLabel = 'Conferma', cancelLabel = 'Annulla', danger = false } = {}) {
  return new Promise((resolve) => {
    dialogs = [...dialogs, { id: ++overlaySeq, kind: 'confirm', title, message, confirmLabel, cancelLabel, danger, resolve }];
    emitOverlay();
  });
}

/** Text prompt dialog. Resolves the string, or null when cancelled. `validate(value)` may return an error message. */
export function promptDialog({ title, message, label, initial = '', placeholder, confirmLabel = 'OK', cancelLabel = 'Annulla', validate, multiline = false } = {}) {
  return new Promise((resolve) => {
    dialogs = [
      ...dialogs,
      { id: ++overlaySeq, kind: 'prompt', title, message, label, initial, placeholder, confirmLabel, cancelLabel, validate, multiline, resolve },
    ];
    emitOverlay();
  });
}

function closeDialog(dialog, value) {
  dialogs = dialogs.filter((d) => d.id !== dialog.id);
  emitOverlay();
  dialog.resolve(value);
}

function PromptBody({ dialog }) {
  const [value, setValue] = useState(dialog.initial || '');
  const [error, setError] = useState(null);
  const id = useFieldId('prompt');
  const submit = (e) => {
    e?.preventDefault();
    const err = dialog.validate ? dialog.validate(value) : null;
    if (err) {
      setError(err);
      return;
    }
    closeDialog(dialog, value);
  };
  return html`<${Modal}
    title=${dialog.title}
    onClose=${() => closeDialog(dialog, null)}
    footer=${html`<${Button} variant="ghost" onClick=${() => closeDialog(dialog, null)}>${dialog.cancelLabel}</${Button}>
      <${Button} variant="primary" onClick=${submit}>${dialog.confirmLabel}</${Button}>`}
  >
    <form onSubmit=${submit} class="stack-sm">
      ${dialog.message && html`<p>${dialog.message}</p>`}
      <${Field} label=${dialog.label} id=${id} error=${error}>
        ${dialog.multiline
          ? html`<textarea id=${id} class="textarea" value=${value} placeholder=${dialog.placeholder} autofocus onInput=${(e) => setValue(e.currentTarget.value)}></textarea>`
          : html`<input id=${id} class="input" value=${value} placeholder=${dialog.placeholder} autofocus onInput=${(e) => setValue(e.currentTarget.value)} />`}
      </${Field}>
    </form>
  </${Modal}>`;
}

/** Mount once at the app root: renders toasts and imperative dialogs. */
export function OverlayHost() {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    overlayListeners.add(fn);
    return () => overlayListeners.delete(fn);
  }, []);
  const dialog = dialogs[0];
  // Keyboard focus starts on the confirm button, or on the cancel button when confirming is destructive.
  return html`
    ${dialog &&
    (dialog.kind === 'confirm'
      ? html`<${Modal}
          key=${dialog.id}
          title=${dialog.title}
          onClose=${() => closeDialog(dialog, false)}
          footer=${html`<${Button} variant="ghost" autofocus=${!!dialog.danger} onClick=${() => closeDialog(dialog, false)}>${dialog.cancelLabel}</${Button}>
            <${Button} variant=${dialog.danger ? 'danger' : 'primary'} autofocus=${!dialog.danger} onClick=${() => closeDialog(dialog, true)}>
              ${dialog.confirmLabel}
            </${Button}>`}
        >
          ${typeof dialog.message === 'string' ? html`<p>${dialog.message}</p>` : dialog.message}
        </${Modal}>`
      : html`<${PromptBody} key=${dialog.id} dialog=${dialog} />`)}
    <div class="toast-host" aria-live="polite">
      ${toasts.map(
        (t) => html`<div key=${t.id} class=${cx('toast', t.tone !== 'info' && `toast-${t.tone}`)}>
          <span>${t.message}</span>
          <button type="button" aria-label="Chiudi" onClick=${() => dismissToast(t.id)}><${Icon} name="x" size=${16} /></button>
        </div>`
      )}
    </div>
  `;
}

// Open modals, innermost last: only the topmost one reacts to Escape and keeps Tab inside itself.
const modalStack = [];
let modalSeq = 0;

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

const isShown = (el) => !!el && !el.disabled && el.getClientRects().length > 0;

/** Where focus goes when a modal opens: its first [autofocus] control, else the footer's primary button, else the dialog. */
function initialFocus(dialog) {
  const auto = [...dialog.querySelectorAll('[autofocus]')].find(isShown);
  if (auto) return auto;
  const primary = dialog.querySelector('.modal-foot .btn-primary');
  return isShown(primary) ? primary : dialog;
}

/** Keeps Tab and Shift+Tab cycling through the focusable elements of `dialog`. */
function keepTabInside(e, dialog) {
  const items = [...dialog.querySelectorAll(FOCUSABLE)].filter(isShown);
  if (!items.length) {
    e.preventDefault();
    dialog.focus();
    return;
  }
  const active = document.activeElement;
  const inside = dialog.contains(active);
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey ? !inside || active === first || active === dialog : !inside || active === last) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}

/**
 * Controlled modal. Closes on Escape (topmost modal only) and backdrop click. On open it moves focus inside
 * (see initialFocus), keeps Tab inside the topmost modal and gives focus back to the opener on close.
 */
export function Modal({ open = true, title, onClose, children, footer, wide }) {
  const idRef = useRef(0);
  if (!idRef.current) idRef.current = ++modalSeq;
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return undefined;
    const id = idRef.current;
    const dialog = dialogRef.current;
    // The browser may already have moved focus inside (native autofocus): then the opener is unknown.
    const opener = dialog && dialog.contains(document.activeElement) ? null : document.activeElement;
    modalStack.push(id);
    const onKey = (e) => {
      if (modalStack[modalStack.length - 1] !== id) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current?.();
      } else if (e.key === 'Tab' && dialog) {
        keepTabInside(e, dialog);
      }
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (dialog && !dialog.contains(document.activeElement)) initialFocus(dialog).focus();
    return () => {
      const i = modalStack.lastIndexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = modalStack.length ? 'hidden' : prev === 'hidden' ? '' : prev;
      // Focus goes back to the opener, unless it has already moved outside the modal on purpose.
      const active = document.activeElement;
      const ownsFocus = !active || active === document.body || (!!dialog && dialog.contains(active));
      if (ownsFocus && opener && opener !== document.body && opener.isConnected && typeof opener.focus === 'function') {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);
  if (!open) return null;
  return html`<div
    class="modal-backdrop"
    onMouseDown=${(e) => {
      if (e.target === e.currentTarget) onClose?.();
    }}
  >
    <div ref=${dialogRef} class=${cx('modal', wide && 'modal-wide')} role="dialog" aria-modal="true" aria-label=${title} tabindex="-1">
      <div class="modal-head">
        <h2>${title}</h2>
        <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label="Chiudi" onClick=${onClose}><${Icon} name="x" /></button>
      </div>
      <div class="modal-body">${children}</div>
      ${footer && html`<div class="modal-foot">${footer}</div>`}
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- small widgets */

/** Copies `text` to the clipboard. */
export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

export function CopyButton({ text, label = 'Copia', copiedLabel = 'Copiato!', size = 'sm', variant = 'secondary' }) {
  const [copied, setCopied] = useState(false);
  return html`<${Button}
    size=${size}
    variant=${variant}
    icon=${copied ? 'check' : 'copy'}
    onClick=${async () => {
      const ok = await copyToClipboard(text);
      if (ok) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      } else toast('Copia non riuscita: seleziona il testo a mano.', { tone: 'warn' });
    }}
  >
    ${copied ? copiedLabel : label}
  </${Button}>`;
}

/** Read-only input + copy button (e.g. invite link). */
export function CopyField({ value, label }) {
  return html`<div class="copy-field">
    <input class="input" readonly value=${value} aria-label=${label} onFocus=${(e) => e.currentTarget.select()} />
    <${CopyButton} text=${value} />
  </div>`;
}

/** Live countdown to `to` (ms). Shows `doneText` once reached. */
export function Countdown({ to, doneText = 'adesso', prefix = 'tra ' }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (to == null) return null;
  const left = Number(to) - now;
  return html`<span class="countdown" title=${formatDateTime(to)}>${left <= 0 ? doneText : prefix + formatDuration(left)}</span>`;
}

/** Circle with initials (or photo). `color` = team colour. */
export function Avatar({ name, color, photoURL, size = 32 }) {
  return html`<span class="avatar" style=${`--team:${color || 'var(--carbon-3)'};--size:${size}px`} aria-hidden="true">
    ${photoURL ? html`<img src=${photoURL} alt="" referrerpolicy="no-referrer" />` : initials(name)}
  </span>`;
}

/** Position badge: 1° gold, 2° silver, 3° bronze. */
export function Position({ n, tied = false }) {
  if (n == null) return html`<span class="pos">—</span>`;
  return html`<span class=${cx('pos', n <= 3 && `pos-${n}`, tied && 'pos-tied')} title=${tied ? 'Pari merito' : undefined}>${ordinal(n)}</span>`;
}

/** Colour identity pips, colors like 'WU'. Empty string = colourless. */
export function ColorPips({ colors }) {
  if (colors == null) return null;
  const list = String(colors).split('').filter((c) => 'WUBRG'.includes(c));
  const names = { W: 'Bianco', U: 'Blu', B: 'Nero', R: 'Rosso', G: 'Verde' };
  if (!list.length) return html`<span class="pips" title="Incolore"><span class="pip pip-C"></span></span>`;
  return html`<span class="pips" title=${list.map((c) => names[c]).join(', ')}>
    ${list.map((c) => html`<span class=${`pip pip-${c}`}></span>`)}
  </span>`;
}

/** Mana cost like "{2}{U}{U}" rendered with Scryfall symbols. */
export function ManaCost({ cost }) {
  if (!cost) return null;
  const halves = String(cost).split(' // ');
  const render = (part) =>
    (part.match(/\{[^}]+\}/g) || []).map((sym) => {
      const code = sym.slice(1, -1).replace('/', '');
      return html`<img src=${`https://svgs.scryfall.io/card-symbols/${encodeURIComponent(code)}.svg`} alt=${sym} loading="lazy" />`;
    });
  return html`<span class="mana">${halves.map((h, i) => html`${i > 0 && html`<span class="muted"> // </span>`}${render(h)}`)}</span>`;
}

/** Phase stepper. steps = [{ key, label }], current = key, completed = all done. */
export function Stepper({ steps, current, completed = false }) {
  const idx = steps.findIndex((s) => s.key === current);
  return html`<ol class="stepper" aria-label="Fasi del Gran Premio">
    ${steps.map(
      (s, i) => html`<li
        class=${cx('step', (completed || i < idx) && 'done', !completed && i === idx && 'current')}
        aria-current=${!completed && i === idx ? 'step' : undefined}
      >
        <span class="step-num">Fase ${i + 1}</span>${s.label}
      </li>`
    )}
  </ol>`;
}

/** Simple statistic block. */
export function Stat({ label, value, hint }) {
  return html`<div class="stat">
    <span class="stat-label">${label}</span>
    <span class="stat-value">${value}</span>
    ${hint && html`<span class="tiny muted">${hint}</span>`}
  </div>`;
}

/** Short fingerprint pill, e.g. for public receipts of hidden decklists. */
export function Fingerprint({ value }) {
  if (!value) return null;
  return html`<span class="fingerprint" title=${`Impronta SHA-256: ${value}`}>${shortFingerprint(String(value))}</span>`;
}
