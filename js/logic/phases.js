// GP phases: new GP documents, list reveal, effective list versions and the list submission window.
// Pure module: no DOM, no network, no clock (`now` is always a parameter), inputs are never mutated.

/**
 * Italian labels of the GP statuses, in phase order (Sviluppo → Draft → Gara → Punti; GP 1's development is the
 * delivery of the decks, «Consegna»: see gpStatusLabel).
 * @type {Readonly<{ development: string, draft: string, racing: string, completed: string }>}
 */
export const GP_STATUS_LABELS = Object.freeze({
  development: 'Sviluppo',
  draft: 'Draft',
  racing: 'Gara',
  completed: 'Punti',
});

/**
 * The Italian label of a GP status: «Consegna» for the development of GP 1 (the decks are delivered), «Sviluppo»
 * from GP 2 on, then «Draft», «Gara» and «Punti»; an unknown status gives ''.
 * @param {string} status
 * @param {number} [gpNumber]
 * @returns {string}
 */
export function gpStatusLabel(status, gpNumber) {
  if (status === 'development' && Number(gpNumber) === 1) return 'Consegna';
  return Object.prototype.hasOwnProperty.call(GP_STATUS_LABELS, status) ? GP_STATUS_LABELS[status] : '';
}

/**
 * A fresh GP document in the development phase, with every field of the Gp model initialised. The draft start
 * fills the draft fields (draftOrder, dice, orderMethod, draftDecks, driven), every pick extends `picks` and
 * `pickedDeckIds`, the race start freezes `pilots` and `deckByPilot` from the picks, every Swiss round may add a
 * bye to `byes` (round → pilot), `absent` lists the pilots who left the evening and the completion freezes `final`.
 * @param {number} number GP number (1-based; numeric strings are accepted)
 * @returns {Object} Gp
 * @throws {Error} (Italian) when `number` is not a positive integer
 */
export function newGpDoc(number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error('Numero del GP non valido.');
  return {
    number: n,
    status: 'development',
    date: null,
    revealAt: null,
    draftOrder: [],
    dice: null,
    orderMethod: null,
    draftDecks: [],
    driven: {},
    picks: [],
    pickedDeckIds: [],
    pilots: [],
    deckByPilot: {},
    byes: {},
    absent: [],
    penalties: [],
    final: null,
    startedAt: null,
    completedAt: null,
  };
}

/**
 * True when the lists of the GP are public: `revealAt` is set and `now >= revealAt`.
 * @param {{ revealAt?: number | null } | null | undefined} gp
 * @param {number} now milliseconds since epoch
 * @returns {boolean}
 */
export function isRevealed(gp, now) {
  if (!gp) return false;
  const at = gp.revealAt;
  return typeof at === 'number' && Number.isFinite(at) && typeof now === 'number' && now >= at;
}

/**
 * The list version a deck uses in a GP: the highest GP number ≤ `gpNumber` among the keys of
 * `deck.submissions` (strings such as "1", "3"), or null when the deck has no list up to that GP.
 * @param {{ submissions?: Object<string, Object> } | null | undefined} deck
 * @param {number} gpNumber
 * @returns {number | null}
 */
export function effectiveVersion(deck, gpNumber) {
  const limit = Number(gpNumber);
  const subs = deck && deck.submissions;
  if (!subs || typeof subs !== 'object' || !Number.isFinite(limit)) return null;
  let best = null;
  for (const key of Object.keys(subs)) {
    if (!subs[key]) continue;
    const n = Number(key);
    if (!Number.isInteger(n) || n < 1 || n > limit) continue;
    if (best === null || n > best) best = n;
  }
  return best;
}

/**
 * Why a constructor who withdrew (participant `active: false`) cannot deliver lists any more: only organizers
 * can (REGOLAMENTO, Ritiri: their decks stay in the draft with the last list delivered).
 * @returns {string} Italian message
 */
export function withdrawnListsReason() {
  return 'Hai lasciato il campionato: i tuoi mazzi restano nel draft con l’ultima lista consegnata. Può cambiarla solo un organizzatore.';
}

/**
 * Whether deck lists can be submitted or changed now for `gp`: the league is active, `gp` is the GP being
 * prepared (`league.currentGp`), it is still in development and, for non-admins, its lists are not yet
 * revealed. Organizers may still fix lists after the reveal, as long as the draft has not started.
 * @param {{ league: Object, gp: Object, now: number, isAdmin?: boolean }} args
 * @returns {{ ok: boolean, reason: string | null }} `reason` is an Italian message when not ok
 */
export function canSubmitLists({ league, gp, now, isAdmin = false } = {}) {
  if (!league) return { ok: false, reason: 'Campionato non trovato.' };
  if (league.status !== 'active') {
    return { ok: false, reason: 'Il campionato è concluso: non si possono più consegnare liste.' };
  }
  if (!gp) return { ok: false, reason: 'GP non trovato.' };
  const n = Number(gp.number);
  const current = Number(league.currentGp);
  if (n !== current) {
    return {
      ok: false,
      reason: `Le liste si consegnano solo per il GP in preparazione (GP ${current}).`,
    };
  }
  if (gp.status !== 'development') {
    return {
      ok: false,
      reason: `La fase di sviluppo del GP ${n} è chiusa: le liste non si possono più modificare.`,
    };
  }
  if (!isAdmin && isRevealed(gp, now)) {
    return {
      ok: false,
      reason: `Le liste del GP ${n} sono già state pubblicate: ora può modificarle solo un organizzatore.`,
    };
  }
  return { ok: true, reason: null };
}
