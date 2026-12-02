// Deck editor (modal) for one deck slot: name, decklist and the Moxfield link saved with the list, with a live
// Artisan check of the pasted list, the change count against the previous GP and the save flow
// (api.saveDeckMeta for the name, then api.saveDecklist for the list and its link). Used by the decks page and by
// the deck page.
import { html, useEffect, useMemo, useRef, useState } from '../ui/preact.js';
import { Alert, Badge, Button, ErrorBox, Field, Fingerprint, Loading, Modal, confirmDialog, toast, useFieldId } from '../ui/components.js';
import { PlayerChip } from '../ui/chips.js';
import { DecklistView, DeckSummary, DiffView, ManaCurve } from '../ui/decklist-view.js';
import { useAction, useEffectiveList, useLeague, useNow, usePool, useStore } from '../ui/hooks.js';
import { Icon } from '../ui/icons.js';
import { formatDateTime, plural } from '../ui/format.js';
import { canonicalText, parseDecklist, resolveDecklist, serializeDecklist } from '../logic/decklist.js';
import { validateDeck } from '../logic/validate.js';
import { checkChanges, diffDecklists } from '../logic/changes.js';
import { canSubmitLists, effectiveVersion, isRevealed } from '../logic/phases.js';
import { shortFingerprint } from '../logic/hash.js';

const cx = (...parts) => parts.filter(Boolean).join(' ');

/** Longest deck name accepted (same limit as api.saveDeckMeta). */
export const DECK_NAME_MAX = 60;
/** A Moxfield deck link as accepted by api.saveDecklist: https://(www.)moxfield.com/decks/<id> */
export const MOXFIELD_URL = /^https:\/\/(?:www\.)?moxfield\.com\/decks\/[A-Za-z0-9_-]+$/;
const MOXFIELD_DECK = /^https:\/\/(?:www\.)?moxfield\.com\/decks\/([A-Za-z0-9_-]+)/i;
const LINK_HINT =
  'Facoltativo: diventa visibile a tutti insieme alla lista. Su Moxfield chi ha il link vede anche le modifiche che fai ' +
  'dopo: per lo sviluppo verso il GP successivo lavora su una copia del mazzo (Duplica) e incolla qui il nuovo link.';

const DEBOUNCE_MS = 250;
const MAX_LISTED_ISSUES = 12;
const SECTION_TITLE = 'text-transform:uppercase;letter-spacing:.06em';
const LIST_PLACEHOLDER = [
  'Deck',
  '4 Nome della carta',
  '2 Altra carta (DSK) 123',
  '17 Mountain',
  '',
  'Sideboard',
  '2 Carta della sideboard',
].join('\n');

/* ---------------------------------------------------------------- pure helpers */

/**
 * Cleans a pasted Moxfield link: adds a missing https://, keeps only https://moxfield.com/decks/<id>
 * (drops www, query string, hash and sub-pages such as /primer). Anything else comes back trimmed.
 * @param {string} value
 * @returns {string} '' when empty
 */
export function normalizeMoxfieldUrl(value) {
  let url = String(value ?? '').trim();
  if (!url) return '';
  if (/^(?:www\.)?moxfield\.com\//i.test(url)) url = `https://${url}`;
  url = url.replace(/^http:\/\//i, 'https://');
  const m = MOXFIELD_DECK.exec(url);
  return m ? `https://moxfield.com/decks/${m[1]}` : url;
}

/**
 * The Moxfield link saved with a list version (Decklist.moxfieldUrl), or null when there is none. The link is part
 * of the hidden submission: read it only from a list the viewer can see, never from the public deck document.
 * @param {{ moxfieldUrl?: string } | null | undefined} list a Decklist document
 * @returns {string | null}
 */
export function moxfieldLinkOf(list) {
  const url = list && typeof list.moxfieldUrl === 'string' ? list.moxfieldUrl.trim() : '';
  return url && MOXFIELD_URL.test(url) ? url : null;
}

/**
 * Why this deck slot can no longer be delivered, or null. Organizers can always force a late deck; for everyone
 * else, once the GP 1 lists are public a new deck cannot be created, and
 * from GP 2 on a deck needs a list from an earlier GP: api.saveDeckMeta and api.saveDecklist refuse both.
 * @param {object} ctx league context
 * @param {object | null} deck
 * @param {number} [now]
 * @returns {string | null} Italian reason
 */
export function lateDeckReason(ctx, deck, now = ctx.now) {
  if (ctx.isAdmin) return null;
  const n = Number(ctx.league.currentGp);
  if (!deck) {
    return n > 1 || isRevealed(ctx.gpByNumber[1], now)
      ? 'Le liste del GP 1 sono già pubbliche: ora un nuovo mazzo lo può aggiungere solo un organizzatore.'
      : null;
  }
  if (n > 1 && effectiveVersion(deck, n - 1) == null) {
    return effectiveVersion(deck, n) != null
      ? 'Aggiunto da un organizzatore dopo il GP 1: per questo GP la lista la può cambiare solo un organizzatore.'
      : 'Non consegnato per il GP 1: ora lo può aggiungere solo un organizzatore.';
  }
  return null;
}

/**
 * Live check of a pasted list: parse → resolve against the pool → Artisan legality.
 * `ok` also requires every line to be readable (an unreadable line could be a missing card).
 * @returns {{ parsed, resolved, validation, list: { main, side }, ok: boolean }}
 */
export function analyzeDecklist(text, pool, settings) {
  const parsed = parseDecklist(text);
  const resolved = resolveDecklist(parsed, pool);
  const validation = validateDeck(resolved, pool, settings);
  return {
    parsed,
    resolved,
    validation,
    list: { main: resolved.main, side: resolved.side },
    ok: validation.ok && parsed.errors.length === 0,
  };
}

function nameProblem(name, decks, deckId) {
  if (!name) return 'Dai un nome al mazzo.';
  if (name.length > DECK_NAME_MAX) return `Il nome può avere al massimo ${DECK_NAME_MAX} caratteri.`;
  const key = name.toLocaleLowerCase('it');
  const taken = (decks || []).some((d) => d.id !== deckId && String(d.name || '').trim().toLocaleLowerCase('it') === key);
  return taken ? 'C’è già un mazzo con questo nome nel campionato.' : null;
}

/**
 * What saving the list would do, from the text in the box and its analysis.
 * A list whose cards are identical to the current one (only reformatted) is not saved again: in GP >= 2 that
 * would create a "0 changes" version of a deck that did not change.
 */
function evaluateList({ text, initial, initialCanon, analysis, prevList, settings }) {
  const trimmed = text.trim();
  const initialTrimmed = initial.text.trim();
  const edited = trimmed !== initialTrimmed;
  const readable = !!analysis && analysis.parsed.errors.length === 0 && analysis.resolved.unknown.length === 0;
  const same = !!initialCanon && readable && trimmed !== '' && canonicalText(analysis.list) === initialCanon;
  const counted = !!prevList && !!analysis && trimmed !== '';
  const check = counted ? checkChanges(prevList, analysis.list, settings) : null;
  return {
    dirty: trimmed !== '' && edited && !same,
    cleared: trimmed === '' && initialTrimmed !== '',
    sameAsCurrent: same && edited,
    invalid: !!analysis && trimmed !== '' && !analysis.ok,
    check,
    diff: counted ? diffDecklists(prevList, analysis.list) : null,
    overLimit: !!check && !check.ok,
  };
}

function editorTitle(ctx, deck, ownerId, slot) {
  const base = deck ? `Mazzo «${deck.name || `Mazzo ${slot}`}»` : `Nuovo mazzo ${slot}`;
  return ownerId === ctx.myPid ? base : `${base} di ${ctx.nameOf(ownerId)}`;
}

const withoutFinalDot = (msg) => String(msg || '').replace(/\.\s*$/, '');

/* ---------------------------------------------------------------- live analysis */

function ChangesBlock({ prevInfo, ev, settings, isAdmin }) {
  let body;
  if (prevInfo.kind === 'loading') body = html`<${Loading} label="Caricamento della lista precedente…" />`;
  else if (prevInfo.kind === 'first') body = html`<p class="small muted mb-0">Prima lista di questo mazzo: i cambi non si contano.</p>`;
  else if (prevInfo.kind === 'error') {
    body = html`<div class="row small">
      <span class="muted">${`Impossibile caricare la lista del GP ${prevInfo.version}: i cambi verranno controllati al salvataggio.`}</span>
      ${prevInfo.retry && html`<${Button} size="sm" variant="ghost" icon="refresh" onClick=${prevInfo.retry}>Riprova</${Button}>`}
    </div>`;
  } else if (prevInfo.kind === 'hidden') {
    body = html`<p class="small muted mb-0">La lista precedente non è disponibile: i cambi verranno controllati al salvataggio.</p>`;
  } else {
    body = html`<${DiffView} diff=${ev.diff} max=${settings.maxChanges} />
      ${ev.overLimit &&
      html`<p class="small strong mb-0" style="color:var(--danger)">
        ${ev.check.message} ${isAdmin ? 'Come organizzatore puoi salvare comunque.' : 'Togli qualche cambio per poter salvare.'}
      </p>`}`;
  }
  return html`<div class="stack-sm">
    <h3 class="small muted mb-0" style=${SECTION_TITLE}>
      ${prevInfo.kind === 'list' ? `Cambi rispetto al GP ${prevInfo.version}` : 'Cambi'}
    </h3>
    ${body}
  </div>`;
}

function AnalysisPanel({ text, analysis, pool, poolError, settings, ev, prevInfo, isAdmin }) {
  if (poolError) return html`<${ErrorBox} title="Impossibile caricare l’elenco delle carte" error=${poolError} />`;
  if (!analysis) return html`<${Loading} label="Caricamento dell’elenco delle carte…" />`;
  if (!text.trim()) {
    return html`<p class="small muted mb-0">
      <${Icon} name="info" size=${14} /> Incolla la lista: qui compaiono subito conteggi, errori${prevInfo ? ' e cambi' : ''}.
    </p>`;
  }
  const { parsed, validation: v } = analysis;
  const issues = [
    ...parsed.errors.map((e) => ({ key: `p${e.line}`, message: `Riga ${e.line}: ${e.message}`, detail: e.text })),
    ...v.errors.map((e, i) => ({ key: `v${i}`, message: e.message, detail: null })),
  ];
  const mainOk = v.mainCount >= settings.minMain;
  const sideOk = v.sideCount <= settings.maxSide;
  const hasCards = analysis.list.main.length + analysis.list.side.length > 0;
  return html`<div class="stack">
    <div class="row">
      <${Badge} tone=${mainOk ? 'ok' : 'danger'} icon=${mainOk ? 'check' : 'alert'}>Main ${v.mainCount} · min ${settings.minMain}</${Badge}>
      <${Badge} tone=${sideOk ? 'ok' : 'danger'} icon=${sideOk ? 'check' : 'alert'}>Side ${v.sideCount} · max ${settings.maxSide}</${Badge}>
      ${analysis.ok
        ? html`<${Badge} tone="ok" icon="check-circle">Lista legale</${Badge}>`
        : html`<${Badge} tone="danger" icon="alert">${plural(issues.length, 'problema', 'problemi')}</${Badge}>`}
    </div>
    ${issues.length > 0 &&
    html`<${Alert} tone="danger" title="Da correggere">
      <ul class="small" style="margin:0;padding-left:18px">
        ${issues.slice(0, MAX_LISTED_ISSUES).map(
          (it) => html`<li key=${it.key}>${it.message}${it.detail ? html` <span class="mono muted">«${it.detail}»</span>` : null}</li>`
        )}
      </ul>
      ${issues.length > MAX_LISTED_ISSUES &&
      html`<p class="small muted mb-0">…e ${plural(issues.length - MAX_LISTED_ISSUES, 'altro problema', 'altri problemi')}.</p>`}
      ${isAdmin && html`<p class="small mb-0">Come organizzatore puoi salvarla comunque.</p>`}
    </${Alert}>`}
    ${v.warnings.length > 0 && html`<${Alert} tone="warn">${v.warnings.map((w) => html`<p key=${w.code}>${w.message}</p>`)}</${Alert}>`}
    ${parsed.ignored.length > 0 &&
    html`<details class="small muted">
      <summary style="cursor:pointer">${plural(parsed.ignored.length, 'riga ignorata', 'righe ignorate')}</summary>
      <ul style="margin:6px 0 0;padding-left:18px">
        ${parsed.ignored.map((n) => html`<li key=${n.line}>Riga ${n.line}: <span class="mono">${n.text}</span> — ${n.message}</li>`)}
      </ul>
    </details>`}
    ${prevInfo && html`<${ChangesBlock} prevInfo=${prevInfo} ev=${ev} settings=${settings} isAdmin=${isAdmin} />`}
    ${hasCards &&
    html`<div class="stack-sm">
      <${DeckSummary} list=${analysis.list} pool=${pool} />
      <${ManaCurve} list=${analysis.list} pool=${pool} />
    </div>`}
    ${hasCards &&
    html`<details>
      <summary class="small strong" style="cursor:pointer">Anteprima della lista</summary>
      <div style="margin-top:10px"><${DecklistView} list=${analysis.list} pool=${pool} /></div>
    </details>`}
  </div>`;
}

/* ---------------------------------------------------------------- form */

function EditorForm({ ownerId, slot, deck, initial, onClose }) {
  const ctx = useLeague();
  const { api } = useStore();
  const [run, busy] = useAction();
  const now = useNow(5000);
  const { league, settings, isAdmin } = ctx;
  const gpNumber = league.currentGp;
  const gp = ctx.currentGp;
  const deckId = deck ? deck.id : `${ownerId}_${slot}`;
  const { pool, error: poolError } = usePool(settings.sets);
  const prev = useEffectiveList(deck, gpNumber - 1);

  const [name, setName] = useState(deck ? String(deck.name || '') : '');
  const [link, setLink] = useState(initial.link);
  const [text, setText] = useState(initial.text);
  const [debounced, setDebounced] = useState(initial.text);
  const [touched, setTouched] = useState({ name: false, link: false });
  const confirming = useRef(false);
  const textRef = useRef(null);
  const nameId = useFieldId('deck-name');
  const linkId = useFieldId('deck-link');
  const listId = useFieldId('deck-list');

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(text), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const analysis = useMemo(() => (pool ? analyzeDecklist(debounced, pool, settings) : null), [debounced, pool, settings]);
  const initialCanon = useMemo(() => (initial.list ? canonicalText(initial.list) : null), [initial]);

  // Phase and permissions. The Moxfield link is part of the list version: it is saved and locked with the list.
  const submit = canSubmitLists({ league, gp, now, isAdmin });
  const late = lateDeckReason(ctx, deck, now);
  const listLocked = !submit.ok || !!late;
  const nameLocked = !!deck && !isAdmin && isRevealed(ctx.gpByNumber[1], now);
  const nameReadOnly = nameLocked || (!deck && !!late);
  const revealedNow = isRevealed(gp, now);

  // Previous GP's list (GP >= 2): the base for the change count. A first list at GP >= 2 (no earlier version) is
  // possible only for organizers: for everyone else `late` explains why the deck cannot be delivered.
  const hasPrevGp = gpNumber > 1 && !!deck;
  const prevEntry = hasPrevGp ? prev.entry : null;
  const prevList = prevEntry && !prevEntry.hidden && prevEntry.list ? prevEntry.list : null;
  const prevLoading = hasPrevGp && prevEntry === undefined && !prev.error;
  let prevInfo = null;
  if (gpNumber > 1 && !late) {
    if (prevLoading) prevInfo = { kind: 'loading' };
    else if (prevList) prevInfo = { kind: 'list', version: prevEntry.version };
    else if (prevEntry && prevEntry.error) prevInfo = { kind: 'error', version: prevEntry.version, retry: prev.reload };
    else if (hasPrevGp && (prev.error || (prevEntry && prevEntry.hidden))) prevInfo = { kind: 'hidden' };
    else prevInfo = { kind: 'first' };
  }

  // Name and link (the link of the version in force, prefilled from the list).
  const storedName = deck ? String(deck.name || '') : '';
  const storedLink = initial.link;
  const cleanName = name.trim();
  const nameChanged = cleanName !== storedName.trim();
  const cleanLink = normalizeMoxfieldUrl(link);
  const linkChanged = !listLocked && cleanLink !== storedLink;
  const nameErr = !deck || nameChanged ? nameProblem(cleanName, ctx.decks, deckId) : null;
  const linkErr =
    linkChanged && cleanLink !== '' && !MOXFIELD_URL.test(cleanLink) ? 'Il link deve essere del tipo https://moxfield.com/decks/…' : null;
  const metaDirty = !deck || nameChanged;
  // A link carried over from a version that is already public: whoever opens it sees every edit made to that
  // Moxfield deck right away, so the next GP's development belongs on a copy.
  const publicSince =
    !listLocked &&
    cleanLink !== '' &&
    cleanLink === storedLink &&
    initial.version != null &&
    initial.version < gpNumber &&
    isRevealed(ctx.gpByNumber[initial.version], now)
      ? initial.version
      : null;
  let linkHint = LINK_HINT;
  if (listLocked) linkHint = 'Il link fa parte della lista consegnata: si blocca insieme a lei.';
  else if (publicSince != null) {
    linkHint = `Questo link è già pubblico con la lista del GP ${publicSince}: chi lo apre vede subito ogni modifica che fai su Moxfield. Per il GP ${gpNumber} lavora su una copia del mazzo (Duplica) e incolla qui il nuovo link.`;
  }

  // List. A new link alone saves the list again for this GP, since the link belongs to the list version.
  const ev = evaluateList({ text, initial, initialCanon, analysis, prevList, settings });
  const hasText = text.trim() !== '';
  const saveList = ev.dirty || (linkChanged && hasText);
  const blockers = [];
  if (nameErr) blockers.push(nameErr);
  if (linkErr) blockers.push(linkErr);
  if (ev.cleared) blockers.push('La lista non può restare vuota: incolla il main deck e la sideboard.');
  else if (linkChanged && !hasText) blockers.push('Il link Moxfield si salva insieme alla lista: incolla anche la lista.');
  if (late && (saveList || !deck)) blockers.push(late);
  else if (saveList) {
    if (!submit.ok) blockers.push(submit.reason);
    else if (!analysis && !poolError) blockers.push('Attendi il caricamento dell’elenco delle carte…');
    else if (prevLoading) blockers.push('Attendi il caricamento della lista del GP precedente…');
    else if (!isAdmin && ev.invalid) blockers.push('Correggi gli errori della lista per salvarla.');
    else if (!isAdmin && ev.overLimit) blockers.push(`${ev.check.message} Togli qualche cambio per salvarla.`);
  }
  const nothingToSave = !metaDirty && !saveList;
  const canSave = blockers.length === 0 && !nothingToSave;
  let footNote = blockers[0] || null;
  if (!footNote && nothingToSave) {
    footNote = ev.sameAsCurrent ? 'La lista è identica a quella attuale: niente da salvare.' : 'Nessuna modifica da salvare.';
  }
  const hasEdits = (deck ? nameChanged : cleanName !== '') || linkChanged || text.trim() !== initial.text.trim();
  const currentSub = deck && deck.submissions ? deck.submissions[String(gpNumber)] || null : null;
  const mine = ownerId === ctx.myPid;
  const owner = ctx.participantsById[ownerId];

  const requestClose = async () => {
    if (busy || confirming.current) return;
    // Escape reaches every open modal: let a dialog shown above this one handle it.
    if (document.querySelectorAll('.modal-backdrop').length > 1) return;
    if (hasEdits) {
      confirming.current = true;
      const ok = await confirmDialog({
        title: 'Chiudere senza salvare?',
        message: 'Le modifiche che non hai salvato andranno perse.',
        confirmLabel: 'Chiudi senza salvare',
        cancelLabel: 'Continua a modificare',
        danger: true,
      });
      confirming.current = false;
      if (!ok) return;
    }
    onClose();
  };

  const save = async () => {
    if (!canSave || busy || confirming.current) return;
    // The live analysis is debounced: check the text exactly as it is now.
    const fresh = pool ? analyzeDecklist(text, pool, settings) : null;
    const latest = evaluateList({ text, initial, initialCanon, analysis: fresh, prevList, settings });
    const listNow = latest.dirty || (linkChanged && hasText);
    if (!metaDirty && !listNow) {
      setDebounced(text);
      toast(latest.sameAsCurrent ? 'La lista è identica a quella attuale: niente da salvare.' : 'Nessuna modifica da salvare.');
      return;
    }
    if (listNow && (latest.invalid || latest.overLimit)) {
      if (!isAdmin) {
        setDebounced(text);
        toast(latest.invalid ? 'La lista ha ancora degli errori: correggili prima di salvare.' : latest.check.message, { tone: 'warn' });
        return;
      }
      const problems = [];
      if (latest.invalid) problems.push('non rispetta le regole del formato (vedi gli errori sotto la lista)');
      if (latest.overLimit) problems.push(`supera il limite di cambi (${withoutFinalDot(latest.check.message)})`);
      confirming.current = true;
      const ok = await confirmDialog({
        title: 'Salvare comunque?',
        message: `La lista ${problems.join(' e ')}. Come organizzatore puoi salvarla lo stesso.`,
        confirmLabel: 'Salva comunque',
        danger: true,
      });
      confirming.current = false;
      if (!ok) return;
    }
    const result = await run(async () => {
      let id = deckId;
      if (metaDirty) {
        const savedId = await api.saveDeckMeta(ctx.lid, { ownerId, slot, name: !deck || nameChanged ? cleanName : storedName });
        if (typeof savedId === 'string' && savedId) id = savedId;
      }
      const saved = listNow ? await api.saveDecklist(ctx.lid, { deckId: id, text, moxfieldUrl: cleanLink }) : null;
      return { saved };
    });
    if (!result) return; // the error was already shown by useAction
    const saved = result.saved;
    if (saved) {
      const what = latest.dirty ? `Lista salvata per il GP ${gpNumber}` : `Link Moxfield salvato con la lista del GP ${gpNumber}`;
      const changes = saved.changes != null ? ` · ${plural(saved.changes, 'cambio', 'cambi')}` : '';
      const fp = saved.fingerprint ? ` Impronta ${shortFingerprint(saved.fingerprint)}.` : '';
      toast(`${what}${changes}.${fp}`, { tone: 'ok', timeout: 8000 });
    } else {
      toast(deck ? 'Mazzo aggiornato.' : 'Mazzo creato: ora consegna la lista.', { tone: 'ok' });
    }
    onClose();
  };

  const onLinkBlur = (e) => {
    // Read the field itself: the state may not be re-rendered yet right after the last keystroke.
    const value = e.currentTarget.value;
    setTouched((t) => ({ ...t, link: true }));
    const normalized = normalizeMoxfieldUrl(value);
    if (normalized !== value) setLink(normalized);
  };

  const clearList = () => {
    setText('');
    if (textRef.current) textRef.current.focus();
  };

  let intro;
  if (!submit.ok) {
    intro = html`<${Alert} tone="warn" icon="lock" title="Lista non modificabile">
      <p>${submit.reason}</p>
      ${deck && !nameLocked && html`<p>Puoi ancora cambiare il nome del mazzo.</p>`}
    </${Alert}>`;
  } else if (late) {
    intro = html`<${Alert} tone="warn" icon="lock" title=${deck ? 'Lista non consegnabile' : 'Mazzo non creabile'}>
      <p>${late}</p>
    </${Alert}>`;
  } else if (revealedNow) {
    intro = html`<${Alert} tone="info" icon="eye" title=${`Liste del GP ${gpNumber} già pubblicate`}>
      <p>Come organizzatore puoi ancora correggerle finché non parte la gara: ogni modifica sarà subito visibile a tutti.</p>
    </${Alert}>`;
  } else if (gpNumber === 1) {
    intro = html`<p class="small muted mb-0">
      ${`Lista per il GP 1: resta nascosta agli altri, link Moxfield compreso, fino alla pubblicazione${gp && gp.revealAt ? ` (${formatDateTime(gp.revealAt)})` : ''}; fino ad allora puoi cambiarla quanto vuoi.`}
    </p>`;
  } else {
    const rule =
      prevInfo && prevInfo.kind === 'first'
        ? 'è la prima lista di questo mazzo, quindi i cambi non si contano.'
        : `al massimo ${plural(settings.maxChanges, 'cambio', 'cambi')} rispetto alla lista usata nel GP ${gpNumber - 1}, contati sulle 75 carte; spostare carte tra main e sideboard non conta.`;
    intro = html`<p class="small muted mb-0">
      ${`Sviluppo per il GP ${gpNumber}: ${rule} La nuova versione, con il suo link Moxfield, resta nascosta fino alla pubblicazione.`}
    </p>`;
  }

  const footer = html`
    ${footNote && html`<span class=${blockers.length ? 'field-error' : 'small muted'} style="flex:1 1 220px;align-self:center">${footNote}</span>`}
    <${Button} variant="ghost" disabled=${busy} onClick=${requestClose}>Annulla</${Button}>
    <${Button} variant="primary" icon="check" loading=${busy} disabled=${!canSave} onClick=${save}>
      ${ev.dirty && !currentSub && gpNumber === 1 ? 'Consegna' : 'Salva'}
    </${Button}>
  `;

  let nameHint = 'Il nome resta per tutta la stagione.';
  if (nameLocked) nameHint = 'Le liste del GP 1 sono pubbliche: il nome non si può più cambiare.';
  else if (deck && isAdmin && isRevealed(ctx.gpByNumber[1], now)) nameHint = 'Il nome resta per tutta la stagione (come organizzatore puoi ancora correggerlo).';

  return html`<${Modal} title=${editorTitle(ctx, deck, ownerId, slot)} onClose=${requestClose} footer=${footer} wide>
    <div class="stack">
      ${!mine &&
      html`<div class="row small">
        <span class="muted">Stai gestendo un mazzo di</span>
        <${PlayerChip} pid=${ownerId} />
        ${owner && owner.managed && html`<${Badge} tone="outline">gestito</${Badge}>`}
      </div>`}
      ${intro}
      ${currentSub &&
      html`<div class="row small">
        <${Icon} name="fingerprint" size=${16} />
        <span class="muted">Ultima consegna per il GP ${gpNumber}:</span>
        <${Fingerprint} value=${currentSub.fingerprint} />
        <span class="muted">${formatDateTime(currentSub.at)}</span>
      </div>`}
      ${(initial.unreadable || initial.error) &&
      html`<${Alert} tone="warn" title="Lista attuale non disponibile">
        <p>
          ${initial.error
            ? `Impossibile caricare la lista attuale (${withoutFinalDot(initial.error.message || initial.error)}). `
            : 'La lista attuale non è leggibile da questo account. '}Se ne incolli una, sostituirà quella consegnata, link
          Moxfield compreso.
        </p>
      </${Alert}>`}
      <div class="grid-2">
        <${Field} label="Nome del mazzo" id=${nameId} error=${(touched.name || cleanName !== '') && nameErr} hint=${nameHint}>
          <input
            id=${nameId}
            class="input"
            maxlength=${DECK_NAME_MAX}
            value=${name}
            disabled=${nameReadOnly}
            placeholder="es. Fiamme di Duskmourn"
            autocomplete="off"
            onInput=${(e) => setName(e.currentTarget.value)}
            onBlur=${() => setTouched((t) => ({ ...t, name: true }))}
          />
        </${Field}>
        <${Field}
          label="Link Moxfield"
          id=${linkId}
          error=${touched.link && linkErr}
          hint=${linkHint}
        >
          <input
            id=${linkId}
            class="input"
            type="url"
            inputmode="url"
            autocomplete="off"
            autocapitalize="off"
            spellcheck=${false}
            value=${link}
            disabled=${listLocked}
            placeholder="https://moxfield.com/decks/…"
            onInput=${(e) => setLink(e.currentTarget.value)}
            onBlur=${onLinkBlur}
          />
        </${Field}>
      </div>
      <${Field}
        label=${`Lista per il GP ${gpNumber}`}
        id=${listId}
        hint="Esporta la lista da Endstep o da Moxfield (Export → testo) e incollala qui."
      >
        <textarea
          id=${listId}
          ref=${textRef}
          class=${cx('textarea', ev.invalid && 'is-invalid')}
          rows="14"
          value=${text}
          placeholder=${LIST_PLACEHOLDER}
          readOnly=${listLocked}
          spellcheck=${false}
          autocomplete="off"
          autocapitalize="off"
          onInput=${(e) => setText(e.currentTarget.value)}
        ></textarea>
      </${Field}>
      ${!listLocked &&
      html`<div class="row" style="margin-top:-8px">
        <${Button} size="sm" variant="ghost" icon="trash" disabled=${!text} onClick=${clearList}>Svuota</${Button}>
        ${initial.text &&
        html`<${Button} size="sm" variant="ghost" icon="undo" disabled=${text === initial.text} onClick=${() => setText(initial.text)}>
          Ripristina
        </${Button}>`}
      </div>`}
      <${AnalysisPanel}
        text=${debounced}
        analysis=${analysis}
        pool=${pool}
        poolError=${poolError}
        settings=${settings}
        ev=${ev}
        prevInfo=${prevInfo}
        isAdmin=${isAdmin}
      />
    </div>
  </${Modal}>`;
}

/* ---------------------------------------------------------------- entry point */

/**
 * Editor modal for deck `${ownerId}_${slot}` (the deck is created on the first save). It first loads the list in
 * force for the current GP (own lists are always readable) and prefills the form with it and its Moxfield link.
 * @param {{ ownerId: string, slot: number, onClose: () => void }} props
 */
export function DeckEditor({ ownerId, slot, onClose }) {
  const ctx = useLeague();
  const deck = ctx.decksById[`${ownerId}_${slot}`] || null;
  const { entry, loading, error } = useEffectiveList(deck, ctx.league.currentGp);
  const [initial, setInitial] = useState(null);

  // Latch the first result only: later reloads must not reset what the user is typing.
  useEffect(() => {
    if (initial !== null || loading) return;
    const visible = entry && !entry.hidden && entry.list ? entry.list : null;
    const list = visible ? { main: visible.main || [], side: visible.side || [] } : null;
    setInitial({
      text: list ? serializeDecklist(list) : '',
      list,
      link: moxfieldLinkOf(visible) || '',
      version: list ? entry.version : null,
      unreadable: !list && !!(entry && entry.hidden),
      error: (entry && entry.error) || error || null,
    });
  }, [initial, loading, entry, error]);

  if (initial === null) {
    return html`<${Modal} title=${editorTitle(ctx, deck, ownerId, slot)} onClose=${onClose} wide>
      <${Loading} label="Caricamento della lista…" />
    </${Modal}>`;
  }
  return html`<${EditorForm} ownerId=${ownerId} slot=${slot} deck=${deck} initial=${initial} onClose=${onClose} />`;
}
