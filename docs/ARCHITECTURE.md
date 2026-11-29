# Campionato Artisan F1 — Architecture & build spec

Static single-page app hosted on **GitHub Pages**, data in **Firebase** (Firestore + Auth, free Spark plan).
Without a Firebase config the same app runs in **demo mode** (data in `localStorage`, fake users), which
is also how it is tested locally. The rulebook is in [`REGOLAMENTO.md`](REGOLAMENTO.md) — it is the source
of truth for tournament logic, including the "Interpretazioni adottate dall'app" section at its end.

## 1. Ground rules for contributors

- **No build step, no npm.** Plain ES modules loaded by the browser. The machine used for development has
  no Node.js/Python: tests run in headless Edge (`bash scripts/test.sh [filter]`), the local server is
  `scripts/serve.ps1` (http://localhost:8080).
- **Dependencies** (CDN only, pinned):
  - UI: Preact + hooks + htm, re-exported by `js/ui/preact.js` from
    `https://cdn.jsdelivr.net/npm/htm@3.1.1/preact/standalone.module.js`
    (exports `h, html, render, Component, createContext, useState, useReducer, useEffect, useLayoutEffect,
    useRef, useMemo, useCallback, useContext, useErrorBoundary`).
  - Firebase modular SDK **13.3.0** from `https://www.gstatic.com/firebasejs/13.3.0/firebase-{app,auth,firestore}.js`,
    only loaded in Firebase mode.
- **Language:** every user-facing string is **Italian** (including error messages thrown by logic/API code,
  because the UI shows them). Code, comments and identifiers are English.
- **Logic modules (`js/logic/*`) are pure**: no DOM, no network, no `Date.now()` / `Math.random()` inside
  (take `now` / `rng` parameters with sensible defaults at the API layer), no mutation of inputs (return new
  objects). They are the heart of the app and must be exhaustively unit-tested.
- **Style:** 2-space indent, semicolons, single quotes, named exports, JSDoc on exported functions.
- **Tests:** `tests/<module>.test.js`, using `import { test, assert } from './harness.js'`
  (`assert.ok/equal/notEqual/deepEqual/match/throws/rejects`). Never use dynamic `import()` or `fetch()`
  in tests (the headless runner can't wait for them). Test files are already registered in `tests/index.js`.
  Run: `bash scripts/test.sh` (all) or `bash scripts/test.sh gpStandings` (filter on "file :: name").
  The security rules have their own check, `bash scripts/test-rules.sh` (§7).

## 2. File layout

```
index.html                 SPA shell (Italian), fonts, mounts js/main.js
css/style.css              design tokens (light/dark) + components
js/config.js               firebaseConfig (null => demo mode)
js/main.js                 boot (§5.5): keepDemoFlag(), initStore(), e-mail link sign-in, render <App/>
js/logic/settings.js       DEFAULT_SETTINGS, normalizeSettings, pointsTableFor
js/logic/cards.js          card pool: normalizeName, createPool, loadPool, imageUrl, cardCategory
js/logic/decklist.js       parseDecklist, resolveDecklist, serializeDecklist, canonicalText, countCards
js/logic/validate.js       validateDeck (Artisan legality)
js/logic/changes.js        diffDecklists, checkChanges (≤ 5 changes on the combined 75)
js/logic/hash.js           sha256Hex, fingerprintDecklist, shortFingerprint
js/logic/phases.js         isRevealed, effectiveVersion, canSubmitLists, newGpDoc
js/logic/schedule.js       roundRobin (rulebook tables for 4 and 5), buildMatches, byesByRound
js/logic/results.js        score validation + report/confirm state machine
js/logic/gpStandings.js    GP table with the rulebook tiebreakers
js/logic/season.js         drivers' + constructors' championship, penalties, champions
js/logic/draft.js          dice order, standings order, pick validation
js/store/sentinels.js      SERVER_TIME, arrayUnion, deleteField, timestamp
js/store/docstore-local.js LocalDocStore + DemoAuth (localStorage)
js/store/docstore-firebase.js FirebaseDocStore + FirebaseAuth
js/store/api.js            domain operations (createApi) on top of any DocStore
js/store/index.js          initStore(): picks Firebase or demo; isDemoRequested, demoFlagAddress, keepDemoFlag
js/store/links.js          return route of e-mail sign-in links (?next=#/...): build, read back, start address
js/store/demo-seed.js      builds a ready-made demo league (4 players, 8 legal decks)
js/ui/*.js, js/views/*.js  Preact components (phase 2)
data/cardpool.js           GENERATED legal pool (scripts/build-cardpool.ps1)
firestore.rules            security rules (must match the writes in §6)
firebase.json              points the Firebase CLI at firestore.rules (optional deploy path)
tests/                     harness, runner, *.test.js
tests/rules/               security rules check (§7): engine.js (rules evaluator), store.js, check.js, check.html
scripts/                   test.sh, test-rules.sh, serve.ps1, build-cardpool.ps1
docs/                      ARCHITECTURE.md, REGOLAMENTO.md, SETUP.md
```

## 3. Domain model

All ids are strings. **All timestamps are numbers (ms since epoch) in the domain layer**; the Firebase adapter
converts Firestore `Timestamp`s to ms on read. A participant id (`pid`) equals the Firebase `uid` for people who
joined themselves; organizer-managed participants (friends without an account) get `pid = 'm_' + randomId` and
`uid: null` — the organizer acts on their behalf.

```js
League = {
  id, name,
  ownerUid,                 // creator; can manage admins and delete
  adminUids: string[],      // organizers (includes ownerUid)
  createdAt: number,
  status: 'active' | 'finished',
  registrationOpen: boolean,
  currentGp: number,        // 1..settings.gpCount: the GP being prepared/played
  settings: Settings,
}
Settings = {
  gpCount: 4, decksPerConstructor: 2,
  minMain: 60, maxSide: 15, maxCopies: 4, maxChanges: 5,
  sets: ['dsk', 'dft', 'eoe'],
  pointsByPilots: { '3': [10, 6, 3], '4': [10, 6, 3, 1], '5': [10, 6, 3, 1, 0] },
}
Participant = {
  id, uid: string | null, displayName,
  isConstructor: boolean,   // false = "solo pilota" (drivers' championship only)
  active: boolean,          // false = withdrawn (not in future drafts)
  managed: boolean,         // created by the organizer, no own account
  joinedAt: number,
  joinedGp: number,         // first GP they can play
}
Deck = {                    // PUBLIC: nothing here may reveal a hidden list (no Moxfield link)
  id,                       // `${ownerId}_${slot}`
  ownerId, slot,            // slot 1..decksPerConstructor
  name,
  active: boolean,          // false = withdrawn by organizer (not draftable)
  createdAt: number,
  submissions: {            // public receipt of every list version, keyed by GP number as string
    [gp]: { fingerprint, at, changes: number | null, mainCount, sideCount, by }
  },
}
Decklist = {                // one version per GP in which the list was submitted/changed; HIDDEN until reveal
  id,                       // `${deckId}_${gp}`
  deckId, ownerId, gp,
  main: CardEntry[], side: CardEntry[],   // canonical pool names, merged, sorted by name
  raw: string,              // text exactly as pasted
  moxfieldUrl: string,      // '' or 'https://moxfield.com/decks/<id>': the link of this version, hidden like the list
  salt: string,             // 32 lower-case hex chars, a fresh random value for every saved version
  fingerprint: string,      // fingerprintDecklist(list, salt) = sha256 hex of `${salt}\n${canonicalText(main, side)}`
  submittedBy: string,      // uid of the writer
  submittedAt: number,
}
// Versions saved before salts existed have no `salt` and fingerprint = sha256(canonicalText): fingerprintDecklist
// with an empty salt still verifies them. The salt keeps the public receipt from being matched against guessed
// variants of the previous (public) list before the reveal; once the list is public anyone can recompute it.
CardEntry = { name: string, qty: number }
Gp = {
  number, status: 'development' | 'draft' | 'racing' | 'completed',
  date: string | null,      // planned date/time of the GP (free text ISO 'YYYY-MM-DDTHH:mm')
  revealAt: number | null,  // lists of this GP become public at this time
  draftOrder: string[],     // pids, index 0 picks first; pilot number = index + 1
  dice: { [pid]: number[] } | null,       // d20 rolls (all re-rolls) when dice decided the order
  orderMethod: 'dice' | 'standings' | 'manual' | null,
  picks: Pick[], pickedDeckIds: string[], // parallel arrays (pickedDeckIds[i] === picks[i].deckId)
  pilots: string[],         // frozen draftOrder when the race starts
  deckByPilot: { [pid]: deckId },         // frozen when the race starts
  tiebreaks: Tiebreak[], penalties: Penalty[],
  final: GpFinal | null,    // frozen when the GP is completed
  startedAt: number | null, completedAt: number | null,
}
Pick = { pid, deckId, at: number, by: string /* uid who clicked */ }
Tiebreak = { pids: string[] /* sorted */, order: string[] /* best→worst */, note: string, by, at }
Penalty = { pid, reason, by, at }
GpFinal = { pointsTable: number[], rows: FinalRow[] }
FinalRow = { pid, position, points /* raw, before penalties */, deckId, deckOwnerId,
             matchWins, matchLosses, gameWins, gameLosses }
Match = {
  id,                       // `g${gp}-r${round}-${table}` e.g. 'g1-r1-A'
  gp, round, table,         // table 'A' | 'B' | ...
  p1, p2,                   // pids
  g1: number | null, g2: number | null,   // games won by p1 / p2 (current best-known result)
  status: 'pending' | 'reported' | 'confirmed' | 'disputed',
  reports: { [pid]: { g1, g2, at, by } }, // each player's own report
  adminResult: { g1, g2, at, by } | null, // organizer override
  confirmedAt: number | null, updatedAt: number | null, updatedBy: string | null,
}
```

### Rule interpretations encoded in the logic (see REGOLAMENTO.md)

- Points table by number of pilots N: `settings.pointsByPilots[N]`, else the 4-player table truncated/padded with 0.
- A match is best of three with no draws: valid scores are 2-0, 2-1, 1-2, 0-2.
- GP ranking: (1) match wins; (2) head-to-head if exactly two are tied; (3) game difference (games won − lost,
  over the whole GP); after (3) a group that is still tied **with exactly two players is split by their head-to-head**;
  (4) groups of 3+ still tied need a sudden-death result entered by the organizer (`gp.tiebreaks`).
- Deck changes: counted on the combined 75 (main+side merged): `changes = max(Σadded, Σremoved)`.
  Main↔side moves are free. Limit `maxChanges` per deck per GP, measured against the previous GP's list.
- Season (drivers and constructors): (1) points, (2) GP wins, (3) second places, (4) placement in the last
  completed GP (constructors: best placement among their decks); still equal → shared position.
- Penalty (fair play) on pid in GP g: pid gets 0 driver points and 0 constructor points for g, and g is ignored
  for pid's wins/seconds/last-GP placement. Other people are unaffected.
- Draft order GP1: d20 per pilot, highest picks first, ties re-roll among the tied. GP≥2: fewest driver points
  first; tie → worse placement in the last completed GP first (no placement = worst); still tied → dice.
- Draft: a pilot can't pick the deck they played in the immediately previous GP; picked decks leave the draft;
  decks need a list for the GP and `active`. Own decks are allowed.
- Late decks (app default, REGOLAMENTO "Interpretazioni"): once the GP 1 lists are public only organizers create
  decks, and from GP 2 on a deck without a list of an earlier GP gets one only from an organizer (its first
  version: changes not counted). Its owner develops it normally from the following GP.
- Disputed matches (two different reports) never count in a GP table, provisional or final, forced or not.
- Constructors' table: participants with the constructor role, plus the owners of decks that raced in a completed
  GP (a deck keeps scoring for its owner); decks that never raced do not make their owner a constructor.

## 4. Logic module APIs

Signatures are binding (other modules and the UI import them). Messages in Italian.

### settings.js
- `DEFAULT_SETTINGS` (frozen object, values above).
- `normalizeSettings(partial) → Settings` fills defaults, coerces numbers, keeps `pointsByPilots` keys as strings.
- `pointsTableFor(nPilots, settings) → number[]` length `nPilots`.

### cards.js
- `normalizeName(name) → string` — NFKD + strip diacritics, `æ→ae`, lowercase, curly quotes → straight,
  dashes `–—` → `-`, any `/` or `//` face separator → ` // `, collapse spaces, trim.
- `createPool(data) → Pool` where `data` is the `data/cardpool.js` default export
  (`{ sets, setNames, rarities, generatedAt, cards: PoolCard[] }`).
  `Pool = { sets, setNames, size, lookup(name) → PoolCard|null, has(name) → boolean, all() → PoolCard[] }`.
  Lookup matches the full name and every face name (`faces[]`), full name/front face win collisions.
- `PoolCard = { name, faces?, set, rarity, cmc, colors /* 'WU' */, type, cost, id, basic, anyNumber }`.
- `imageUrl(card, version = 'normal') → string` = `https://cards.scryfall.io/${version}/front/${id[0]}/${id[1]}/${id}.jpg`.
- `scryfallSearchUrl(name) → string`.
- `cardCategory(card) → 'creature'|'planeswalker'|'battle'|'instant'|'sorcery'|'artifact'|'enchantment'|'land'|'other'`
  from the front face type (Land wins, then Creature, Planeswalker, Battle, Instant, Sorcery, Artifact, Enchantment).
- `CATEGORY_ORDER`, `CATEGORY_LABELS` (Italian plural: Creature, Planeswalker, Battaglie, Istantanei,
  Stregonerie, Artefatti, Incantesimi, Terre, Altro).
- `async loadPool(sets)` → the bundled pool when `sets` equals `['dsk','dft','eoe']` (order-insensitive);
  otherwise queries Scryfall (`(set:a or set:b) (rarity:common or rarity:uncommon) game:paper`, unique=cards,
  paginated, ~120 ms between requests, keep only printings with `booster: true`) and caches in localStorage
  for 7 days. Not unit-tested over the network.

### decklist.js
- `parseDecklist(text) → { main: RawEntry[], side: RawEntry[], ignored: Note[], errors: Note[] }`
  `RawEntry = { name, qty, line }` (1-based line), `Note = { line, text, message }`.
  Must accept: Arena/Endstep-style (`Deck`/`Sideboard` headers, `4 Name (DSK) 123`), Moxfield/MTGO plain text
  (`4 Name`, sideboard after the first blank line when there are no headers, or `SIDEBOARD:` header),
  `4x Name`, `SB: 2 Name`, foil/etched markers (`*F*`, `*E*`), Moxfield tags (`#tag`, `^tag^`), set/collector
  suffixes (`(DSK) 123`, `[DSK]`, `(dsk) 123a`, `(PLST) DSK-123`), comments (`//`, `#` at line start), headers with
  optional `:` in any case (`Deck, Main, Maindeck, Mainboard, Sideboard, Side, SB`). Sections `Commander`,
  `Companion`, `Maybeboard`, `Considering`, `Tokens`, `About` are ignored (their lines go to `ignored`).
  Quantity 0 is ignored; unparseable lines and quantities > 99 go to `errors`.
- `resolveDecklist(parsed, pool) → { main: CardEntry[], side: CardEntry[], unknown: [{ name, qty, zone, line }] }`
  canonical pool names, duplicates merged, sorted by name; names not in the pool go to `unknown`.
- `serializeDecklist({ main, side }) → string` — `"4 Name\n…\n\nSideboard\n2 Name\n"` (no sideboard block if empty).
- `canonicalText({ main, side }) → string` — deterministic text used for fingerprints:
  `"MAIN\n4 Name\n…\nSIDE\n2 Name\n"`, entries merged, sorted by name with plain `<` comparison.
- `countCards(entries) → number`.

### validate.js
- `validateDeck({ main, side, unknown = [] }, pool, settings) → { ok, errors: Issue[], warnings: Issue[], mainCount, sideCount }`
  `Issue = { code, message, card? }`. Codes: `MAIN_TOO_SMALL`, `SIDE_TOO_LARGE`, `TOO_MANY_COPIES` (main+side
  together, basics and `anyNumber` exempt), `UNKNOWN_CARD` (one per unknown name; message names the sets via
  `pool.setNames`), `EMPTY`. Counts include unknown cards.

### changes.js
- `diffDecklists(prev, next) → { added: CardEntry[], removed: CardEntry[], changes, toMain: CardEntry[],
  toSide: CardEntry[], main: { added, removed }, side: { added, removed } }` — `added/removed/changes` on the
  combined 75; `toMain/toSide` = cards that only moved zone; `main/side` = per-zone deltas for display.
- `checkChanges(prev, next, settings) → { ok, changes, max, message }` (`message` Italian, e.g.
  "7 cambi: il massimo è 5.").

### hash.js
- `async sha256Hex(text)`; `async fingerprintDecklist({ main, side }, salt = '')` = `sha256Hex(salt ? salt + '\n' +
  canonicalText(list) : canonicalText(list))` (an empty or missing salt gives the old unsalted fingerprint, so old
  versions still verify; the salt itself is generated by the API, never here); `shortFingerprint(fp) →
  fp.slice(0, 8).toUpperCase()`.

### phases.js
- `newGpDoc(number) → Gp` with every field initialised (status `'development'`, arrays empty, nulls).
- `isRevealed(gp, now) → boolean` (`revealAt != null && now >= revealAt`).
- `effectiveVersion(deck, gpNumber) → number | null` — highest submitted GP ≤ `gpNumber`.
- `canSubmitLists({ league, gp, now, isAdmin }) → { ok, reason }` — `gp.status === 'development'`,
  `gp.number === league.currentGp`, league active, and (admin or not yet revealed).
- `GP_STATUS_LABELS` (Sviluppo, Draft, Gara, Concluso). The UI labels the `development` phase of GP 1 «Consegna»
  (the rulebook's development starts from GP 2); the status value is the same.

### schedule.js
- `roundRobin(n) → Round[]`, `Round = { round, matches: [{ table, a, b }], bye: number | null }` (pilot numbers
  1-based). n = 4 and n = 5 reproduce the rulebook tables exactly (rounds, tables A/B, byes); other n ≥ 2 use the
  circle method (odd n gets one bye per round); n < 2 → `[]`.
- `buildMatches(gpNumber, pilots) → Match[]` (fresh, `status: 'pending'`, `p1 = pilots[a-1]`, `p2 = pilots[b-1]`).
- `byesByRound(pilots) → { [round]: pid | null }`.

### results.js
- `SCORE_OPTIONS = [[2,0],[2,1],[1,2],[0,2]]`, `isValidScore(g1, g2)`, `hasResult(match)`, `matchWinner(match)`.
- `applyReport(match, pid, { g1, g2 }, { now, by }) → Match` — throws (Italian) if pid not in the match or score
  invalid. Stores `reports[pid]`; status `reported` if the opponent hasn't reported, `confirmed` if both reports
  agree (sets `confirmedAt`), `disputed` if they differ. `g1/g2` = latest report. An existing `adminResult` is
  cleared by a new player report only if the GP is still racing (callers decide; keep it simple: reports never
  override `adminResult` — status stays `confirmed`).
- `adminSetResult(match, { g1, g2 }, { now, by }) → Match` (status `confirmed`, `adminResult` set).
- `clearResult(match, { now, by }) → Match` (back to `pending`, reports and adminResult cleared).
- `STATUS_LABELS` (Da giocare, Da confermare, Confermato, Contestato).

### gpStandings.js
- `computeGpStandings({ pilots, matches, tiebreaks = [], pointsTable, onlyConfirmed = false }) → {
    rows: Row[], complete, pendingTiebreaks: [{ pids }], final }`
  `Row = { pid, position, tied, points /* null while tied */, matchWins, matchLosses, gameWins, gameLosses,
           gameDiff, played, decidedBy: 'wins'|'h2h'|'gameDiff'|'tiebreak'|null }`.
  Only matches between listed pilots with a valid result count (`onlyConfirmed` → only `confirmed`); a `disputed`
  match never counts (its g1/g2 are only the latest claim), so the table stays provisional until it is settled.
  Algorithm in §3. A pair whose direct match has no result yet stays tied (provisional). `complete` = every
  scheduled match counted; `final` = complete and no pending tiebreaks. Rows sorted by position then name-stable
  by pid order in `pilots`. Unresolved groups share the best position of the group (`tied: true`).
- `headToHead(matches, a, b) → pid | null`.

### season.js
- `computeSeason({ settings, participants, decks, gps }) → Season` using only GPs with `status === 'completed'`
  and a `final`:
  ```js
  Season = {
    completedGps: number[], lastGp: number | null, finished: boolean /* completed >= gpCount */,
    drivers: [{ pid, position, tied, points, wins, seconds, lastGpPosition,
                perGp: { [gp]: { position, points, rawPoints, deckId, deckOwnerId, penalized } } }],
    constructors: [{ pid, position, tied, points, wins, seconds, lastGpBest,
                     perGp: { [gp]: { points, penalized, decks: [{ deckId, pilotId, position, points }] } } }],
    decks: { [deckId]: { points, perGp: { [gp]: { pilotId, position, points } } } },
    champions: { drivers: pid[], constructors: pid[] },   // empty until finished; >1 only on a full tie
  }
  ```
  Drivers: every participant that is active or has a result. Constructors: participants with
  `isConstructor === true`, plus the owners of decks that raced in a completed GP (also pilots only and former
  participants); owning decks that never raced does not count. Deck points always go to the deck owner (unless
  the owner is penalized in that GP).

### draft.js
- `rollDiceOrder(pids, rng = defaultRng) → { order, dice }` (d20, highest first, ties re-roll among the tied;
  `rng()` returns a float in [0,1); `defaultRng` uses `crypto.getRandomValues`).
- `standingsDraftOrder({ pids, season, rng = defaultRng }) → { order, dice /* null if unused */ }`.
- `eligiblePilots({ participants, gpNumber }) → pid[]` (active and `joinedGp <= gpNumber`).
- `currentPicker(gp) → pid | null`, `isDraftComplete(gp) → boolean`, `previousDeckOf(prevGp, pid) → deckId | null`.
- `draftableDecks({ decks, gp, prevGp, pid, hasList }) → [{ deck, available, reason }]` — reasons (Italian):
  already picked, played in the previous GP, list missing, withdrawn. `hasList(deckId) → boolean`.
- `validatePick({ gp, prevGp, pid, deckId, decks, hasList }) → { ok, reason }`.
- `applyPick(gp, { pid, deckId, at, by }) → { picks, pickedDeckIds }`, `undoLastPick(gp) → { picks, pickedDeckIds }`,
  `deckByPilotFromPicks(picks) → { [pid]: deckId }`.

## 5. Storage layer

### 5.1 Sentinels (`js/store/sentinels.js`)
`SERVER_TIME` (server timestamp; local = `Date.now()`), `arrayUnion(...values)`, `deleteField()`,
`timestamp(ms)` (store as a real timestamp — needed for `revealAt`, which security rules compare with
`request.time`). Sentinels may appear at any depth inside maps but **never inside arrays** (Firestore limit).
Reads always return plain numbers for timestamps.

### 5.2 DocStore interface (implemented by `docstore-local.js` and `docstore-firebase.js`)
Paths are slash-separated strings (`'leagues/abc/gps/1'`). Every returned document includes `id`.
```
getDoc(path) → Promise<object|null>
getCollection(path) → Promise<object[]>
setDoc(path, data, { merge = false } = {}) → Promise<void>
updateDoc(path, patch) → Promise<void>          // dotted keys allowed ('submissions.2'); 'not-found' if missing
deleteDoc(path) → Promise<void>
batch(ops) → Promise<void>                      // ops: [{ type: 'set'|'update'|'delete', path, data, merge }], atomic
transaction(async tx => result) → Promise<result>  // tx.get(path) (all reads before writes), tx.set/update/delete
watchDoc(path, onNext(doc|null), onError?) → unsubscribe
watchCollection(path, onNext(docs[]), onError?) → unsubscribe
newId() → string                                 // 20 chars [A-Za-z0-9]
```
Errors carry `err.code`: `'permission-denied'`, `'not-found'`, `'aborted'`, `'invalid-argument'`.
Firebase adapter: `snapshot.data({ serverTimestamps: 'estimate' })`, deep-convert `Timestamp → ms`.
Local adapter: whole DB in one localStorage key (`af1.demo.db`, JSON map path → doc), listeners notified
asynchronously (microtask) after each write and on cross-tab `storage` events; constructor accepts an injectable
storage (`{ getItem, setItem, removeItem }`) and `now()` for tests.

### 5.3 Auth interface
```
mode: 'firebase' | 'demo'
current() → { uid, displayName, email, photoURL } | null
onChange(cb) → unsubscribe                       // cb fires once soon with the current state
signInWithGoogle()                               // Google popup only (see below)
sendEmailLink(email, { next } = {})              // next: hash route '#/...' to return to after signing in
completeEmailLink(askEmail) → Promise<false | { next: string | null }>
signOut()
demo only: demoUsers(), demoCreateUser(displayName) → user, demoSwitch(uid)
```
- `sendEmailLink`: the continue URL of the e-mail is this page (`origin + pathname`) plus `?next=<encoded route>`
  when `next` is a hash route (`emailLinkContinueUrl` in `js/store/links.js`), so the return route survives a link
  opened in another browser. The address is also remembered in localStorage (`af1.emailForSignIn`).
- `completeEmailLink(askEmail)`: `false` when the page is not a sign-in link (or the address prompt was
  cancelled); `{ next }` after signing in, `next` = the link's return route (`returnRouteOfLink`) or null.
  Failures are thrown with Italian messages; for wrong/missing address and network errors (`err.retryable`) the
  link stays in the address bar and the message says to reload the page, otherwise the link parameters are removed.
- Google sign-in uses the popup only: a redirect cannot complete on GitHub Pages (the result stays on the
  authDomain, out of reach because of the browsers' storage partitioning) and would fail silently. A blocked
  popup or an unsupported browser gives an Italian error suggesting the e-mail link.
- Demo adapter: `signInWithGoogle`/`sendEmailLink` reject with code `'unsupported'`, `completeEmailLink` resolves
  `false`; extra arguments are accepted and ignored.
- Spark plan: Firebase sends at most 5 sign-in e-mails per day per project (`auth/quota-exceeded` → "Limite
  giornaliero di email di accesso raggiunto…"); Google sign-in is the recommended default (docs/SETUP.md).

### 5.4 `initStore({ forceDemo })` (`js/store/index.js`)
Reads `firebaseConfig` from `js/config.js`; if set and not forced to demo (`isDemoRequested()`: demo=1 or
demo=true in `location.search` or in the query of the hash route), dynamically imports `docstore-firebase.js`;
otherwise demo. Returns `{ mode, db, auth, api }` where `api = createApi({ db, auth, mode })`.
`demoFlagAddress(loc)` → the address with a demo flag found only in the hash moved into the query string (other
parameters kept as written), or null; `keepDemoFlag()` applies it with `history.replaceState`. In-app navigation
rebuilds the hash, so only a flag in the query string survives navigation, reloads and «Azzera dati demo».

### 5.5 Boot (`js/main.js`)
1. `keepDemoFlag()`; 2. `initStore()`; 3. `auth.completeEmailLink(prompt)`: unless the failure is retryable,
`addressAfterSignIn(location.href, result.next)` (`js/store/links.js`) removes `?next=` from the address and, when
the page shows the home route, switches the hash to the return route (only a value starting with `'#/'`), with
`history.replaceState`; after a successful sign-in that followed a route, the route remembered by the sign-in view
(localStorage `af1.nextAfterLogin`, still the fallback when the link carries none) is dropped; 4. render `<App/>`;
5. a failed completion is shown as a danger toast (toasts queue before the overlay host mounts). A boot error
replaces the page with an Italian message.

## 6. Domain API (`js/store/api.js`) and the exact writes

`createApi({ db, auth, mode, getPool = loadPool, now = () => Date.now(), rng = defaultRng, randomSalt = generateSalt })`
returns the methods below (`rng`: float in [0, 1) for dice and invite codes; `randomSalt()`: 32 lower-case hex
characters for each saved list version, `generateSalt` = 16 bytes of `crypto.getRandomValues`).
Each method validates with the logic modules **before writing** and throws `Error` with an Italian message
(and `err.code` when useful). `me` = signed-in user; `myPid` = `me.uid`. Admin = `me.uid ∈ league.adminUids`.
Also exported: `normalizeMoxfieldUrl(value)` ('' or `https://moxfield.com/decks/<id>`, else `invalid-argument`),
`generateInviteCode(rng)`, `generateSalt()`, `INVITE_ALPHABET`.
Firestore layout:

```
users/{uid}                                  { displayName, leagues: string[] }         owner only
leagues/{lid}                                League                                       public read
leagues/{lid}/private/invite                 { code }                                     admins only
leagues/{lid}/joinRequests/{uid}             { code, at }                                 self + admins
leagues/{lid}/participants/{pid}             Participant                                  public read
leagues/{lid}/decks/{deckId}                 Deck (no link, receipts only)                public read
leagues/{lid}/decklists/{deckId}_{gp}        Decklist (+ moxfieldUrl, salt)  owner/submitter, or anyone after reveal
leagues/{lid}/gps/{n}                        Gp                                           public read
leagues/{lid}/matches/{matchId}              Match                                        public read
```

| Method | Who | Writes |
|---|---|---|
| `listMyLeagues()` | signed in | — (reads `users/{uid}` then each league) → `[{ id, name, status, currentGp, isAdmin, isOwner }]` |
| `createLeague({ name, settings, organizerPlays = true, isConstructor = true, displayName })` → lid | signed in | **batch**: set `leagues/{lid}` (`ownerUid`/`adminUids:[uid]`, `status:'active'`, `registrationOpen:true`, `currentGp:1`, `createdAt:SERVER_TIME`); set `private/invite {code}`; set `gps/1` = `newGpDoc(1)`; if `organizerPlays` set `participants/{uid}`; set `users/{uid}` merge `{displayName, leagues: arrayUnion(lid)}` |
| `getLeague(lid)` | anyone | — |
| `getInviteCode(lid)` / `regenerateInviteCode(lid)` | admin | set `private/invite {code}` (10 chars, no ambiguous I/O/0/1) |
| `joinLeague(lid, code, { displayName, isConstructor })` | signed in | refuses if registration closed or already a participant (then only re-adds the league to `users/{uid}`). `joinedGp` = currentGp if that GP is still in `development`, else currentGp+1; `isConstructor` forced false unless `joinedGp === 1`. **batch**: set `joinRequests/{uid} {code, at:SERVER_TIME}`; set `participants/{uid}`; set `users/{uid}` merge |
| `updateLeague(lid, patch)` | admin (owner for `adminUids`) | update `leagues/{lid}` (`name`, `registrationOpen`, `settings`, `adminUids`) |
| `addManagedParticipant(lid, { displayName, isConstructor, joinedGp })` → pid | admin | set `participants/m_xxx` (`uid:null, managed:true`) |
| `updateParticipant(lid, pid, patch)` | self (`displayName` only) or admin | update `participants/{pid}` |
| `saveDeckMeta(lid, { ownerId, slot, name })` → deckId | deck owner (a constructor) or admin | set (create: `{ownerId, slot, name, active:true, submissions:{}, createdAt:SERVER_TIME}`) or update `{name}` (nothing written when unchanged) of `decks/{ownerId}_{slot}`; name ≤ 60 chars, unique per league (case, accents, spacing ignored); name frozen once GP1 is revealed (admin exempt); a **new** deck once GP 1 is revealed: admin only (`failed-precondition` "Le liste del GP 1 sono già state pubblicate: un nuovo mazzo lo può aggiungere solo un organizzatore."); a `moxfieldUrl` argument is ignored (the link belongs to the list versions) |
| `setDeckActive(lid, deckId, active)` | admin | update `decks/{deckId}` `{active}` (withdraw: not draftable any more; reinstate) |
| `saveDecklist(lid, { deckId, text, moxfieldUrl = '' })` → `{ gp, fingerprint, changes, maxChanges, changesMessage, validation, diff, parseErrors, ignored, moxfieldUrl }` | deck owner or admin | gp = league.currentGp, needs `canSubmitLists`; for non-admins at gp > 1 the deck needs a version before gp (`failed-precondition` "Questo mazzo non ha liste dei GP precedenti: …"; admins may force a late deck in); parse+resolve+validate (errors block non-admins), `changes` vs `effectiveVersion(deck, gp-1)` (block > maxChanges for non-admins; `null` for the first version); `moxfieldUrl` through `normalizeMoxfieldUrl` (`invalid-argument`); `salt = randomSalt()` (new for every save), `fingerprint = fingerprintDecklist(list, salt)`. **batch**: set `decklists/{deckId}_{gp}` `{deckId, ownerId, gp, main, side, raw, moxfieldUrl, salt, fingerprint, submittedBy, submittedAt:SERVER_TIME}`; update `decks/{deckId}` `submissions.{gp} = {fingerprint, at:SERVER_TIME, changes, mainCount, sideCount, by}` (the receipt never holds the salt or the link) |
| `getDecklist(lid, deckId, gp)` → `Decklist \| {hidden:true} \| null` | anyone | — permission-denied → `{hidden:true}`; in demo mode emulate the rule (visible if revealed, or `ownerId`/`submittedBy` is me) |
| `getEffectiveDecklist(lid, deck, gp)` → `{ version, list } \| {hidden:true} \| null` | anyone | — |
| `setGpSchedule(lid, n, { date, revealAt })` | admin | update `gps/{n}`: `date` ('YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm', ''/null clears); `revealAt` (only while the GP is in `development`) via `timestamp(ms)`, `SERVER_TIME` for `'now'` (the rules compare it with the server clock), or null; omitted fields unchanged |
| `proposeDraftOrder(lid, n)` → `{ order, dice, method }` | anyone | — GP 1 `rollDiceOrder`, later GPs `standingsDraftOrder` over `eligiblePilots` |
| `startDraft(lid, n, { order, dice, method })` | admin | gp must be the current GP, `development` (or `draft` with no picks yet); every pid eligible; at least 2 pilots and enough draftable decks; without `order` uses `proposeDraftOrder`. update `gps/{n}` `{status:'draft', draftOrder, dice, orderMethod, picks:[], pickedDeckIds:[]}` and `revealAt = SERVER_TIME` if it was null or in the future |
| `makePick(lid, n, deckId, { pid })` | the pilot on turn (`pid = myPid`) or admin (any pid on turn) | **transaction**: read `gps/{n}`, `gps/{n-1}` (if n>1), `decks/{deckId}`; `validatePick`; update `gps/{n}` `{picks, pickedDeckIds}` only |
| `undoLastPick(lid, n, { expect } = {})` → removed pick | admin | **transaction**: read `gps/{n}` (status `draft`, at least one pick); with `expect = { count, pid, deckId }` (the pick shown to the organizer) the stored picks must have that length and end with that pilot and deck, else `failed-precondition` "La scelta da annullare è cambiata: ricontrolla e riprova." (malformed `expect`: `invalid-argument`); without it the last pick goes. update `gps/{n}` `{picks, pickedDeckIds}` |
| `startRace(lid, n)` | admin | draft complete. First deletes the stale `matches` of GP n, in batches of 19: left by an interrupted start, every match of GP n that is not exactly one of the new ones (ids not in the new schedule, or other players after a restarted draft: the rules let organizers change only the result fields of a match). Then sets every `matches/{id}` from `buildMatches`, in batches of 4 writes (`MATCH_BATCH`: the rules check every match create and limit the expressions per request); then update `gps/{n}` `{status:'racing', pilots: draftOrder, deckByPilot, startedAt:SERVER_TIME}`. Re-running after an interruption is safe |
| `reportResult(lid, matchId, { g1, g2 }, { asPid })` | a player of the match (`asPid` = myPid) or admin (`asPid` = any player of the match) | **transaction**: read match + `gps/{gp}` (must be `racing`); `applyReport`; update match fields `reports, g1, g2, status, confirmedAt, updatedAt, updatedBy` only |
| `adminSetResult(lid, matchId, { g1, g2 })`, `clearResult(lid, matchId)` | admin | update match |
| `setTiebreak(lid, n, { pids, order, note })` | admin | transaction: replace entry with the same pid set in `gps/{n}.tiebreaks` |
| `addPenalty(lid, n, { pid, reason })`, `removePenalty(lid, n, pid)` | admin | update `gps/{n}.penalties` (allowed also after completion) |
| `completeGp(lid, n, { force = false })` | admin | GP n must be the current GP and `racing`; reads matches of GP n; `computeGpStandings` (`onlyConfirmed: !force`) must be `final`. Disputed matches never count, forced or not: they must be corrected or set by an organizer first. Otherwise `failed-precondition` (with `err.standings`) explains, in this order: missing results, disputed results, results still to confirm (not when forced), sudden-death groups (singular/plural forms). **batch**: update `gps/{n}` `{status:'completed', final, completedAt:SERVER_TIME}`; if `n < gpCount`: set `gps/{n+1}` = `newGpDoc(n+1)` unless it exists, update league `{currentGp: n+1}`; else update league `{status:'finished'}` |
| `reopenGp(lid, n)` | admin | only the last completed GP while the next one is still in `development`: update `gps/{n}` `{status:'racing', final:null, completedAt:null}`, league `{currentGp:n, status:'active'}` |
| `deleteLeague(lid)` | owner | deletes matches, decklists (ids from `deck.submissions`), gps, decks, participants, joinRequests, private/invite in batches of 19 (`RULE_CHECKED_BATCH`: every rule-checked delete reads the league, at most 20 reads per batch), then the league document on its own; removes lid from own `users/{uid}.leagues` |
| `watchLeague(lid, cb)` → unsubscribe | anyone | — merges watchers on league doc + participants + decks + gps + matches into `cb({ league, participants, decks, gps, matches })` (gps sorted by number), coalesced to one call per microtask; `cb(null, error)` on error; `league === null` → `cb(null)` |

`js/store/demo-seed.js`: `seedDemoLeague(api, auth, { pool, stage: 'start' | 'midseason' })` creates demo users
(Anna, Bruno, Carla, Dario — leave the original user signed in at the end), a league where everyone joined,
8 legal decks (2 colours, 17 basics + 43 commons/uncommons of those colours, ≤ 4 copies, generated
deterministically from the pool), lists revealed; `'midseason'` also plays GP1 to completion with
deterministic results. Returns lid.

## 7. Firestore security rules (`firestore.rules`) — requirements

`rules_version = '2'`. Must allow exactly the writes of §6 and nothing broader for non-admins:
- `users/{uid}`: read/write only by that uid.
- `leagues/{lid}`: public read. Create only with `ownerUid == auth.uid`, `adminUids == [auth.uid]`,
  `currentGp == 1`, `status == 'active'`. Update by admins; `ownerUid` immutable; `adminUids` changed only by the
  owner and must still contain the owner. Delete by owner.
- Sub-collection writes by admins use `getAfter(league)` for the admin check so they also work inside the
  `createLeague` batch.
- `private/{doc}`: admins only. `joinRequests/{uid}`: create/update by that uid, read by that uid or admins,
  delete by admins.
- `participants/{pid}`: public read. Create by admins, or self-join: `pid == auth.uid`, `uid == auth.uid`,
  `managed == false`, league `registrationOpen`, and `getAfter(joinRequests/{pid}).code == get(private/invite).code`.
  Update by admins, or self with only `displayName` changed. Delete by admins.
- `decks/{deckId}`: public read, so a deck holds nothing that reveals a hidden list (no Moxfield link): exactly
  `ownerId, slot, name, active, submissions, createdAt`. Create (`isNewDeck`) by admins, or by a constructor
  participant for `deckId == auth.uid + '_' + slot` with `ownerId == auth.uid` while the GP 1 lists are not
  revealed. Update by admins (`name`, `active`, `submissions`), or by the owner either renaming (`name` only,
  unchanged once GP 1 is revealed) or adding the receipt of the current GP (`isOwnSubmission`: only
  `submissions.{currentGp}`, league active, the GP accepts lists, for GP > 1 the deck already has a version of
  another GP, entry `{fingerprint, at == request.time, changes, mainCount, sideCount, by == auth.uid}` whose
  fingerprint is the one of the decklist written by the same batch). Delete by admins.
- `decklists/{listId}`: **get** if `submittedBy == auth.uid` or `ownerId == auth.uid` or the list's GP is revealed
  (`revealAt != null && request.time >= revealAt`, read via `get(gps/{gp})`); **list** denied. The Moxfield link
  and the fingerprint salt live here, so they are hidden exactly like the list.
  Create/update by admins (any time) or by the deck owner when `listId == deckId + '_' + gp`, the deck's
  `ownerId == auth.uid`, `gp == league.currentGp`, that GP is in `development` and not yet revealed, and for
  gp > 1 the deck has a version of an earlier GP. Fields exactly `deckId, ownerId, gp, main, side, raw,
  moxfieldUrl ('' or https://moxfield.com/decks/<id>), salt (32 lower-case hex), fingerprint (64 hex),
  submittedBy (== auth.uid), submittedAt (== request.time)`. Delete by admins.
- `gps/{n}`: public read. Create/delete by admins. Update by admins, or a **pick** by the pilot on turn:
  only `picks` and `pickedDeckIds` change, status `draft`, exactly one element appended to both
  (prefix unchanged), `draftOrder[i] == auth.uid`, the new pick's `pid == auth.uid` and `deckId` equals the new
  `pickedDeckIds[i]`, the deck is not already in `pickedDeckIds`, exists and is active, and for n > 1 it is not
  `get(gps/{n-1}).deckByPilot[auth.uid]`.
- `matches/{mid}`: public read. Create/delete by admins. Update by admins, or by `p1`/`p2` while their GP is
  `racing`, changing only `reports, g1, g2, status, confirmedAt, updatedAt, updatedBy`, only their own key inside
  `reports`, and with `p1/p2/gp/round/table` unchanged.
- Everything else denied. Keep each rule within Firestore's 10/20 `get()` budget: every organizer write reads
  the league, so organizer batches stay within 20 writes (startRace: stale-match deletes in batches of 19, match
  creates in batches of 4, then the GP; deleteLeague: batches of 19 deletes).

**Checking the rules** — `bash scripts/test-rules.sh` (no Node.js, no Firebase emulator) generates
`tests/rules/rules-text.js` from `firestore.rules` (git-ignored) and runs `tests/rules/check.html` in headless Edge:
- `tests/rules/engine.js` parses and evaluates the rules after the documented semantics (error absorption by
  `&&`/`||`, `get`/`getAfter` before and after the request, `request.time`, map diffs, regex `matches`...) and
  checks names, arity, `let` and parameter counts and recursion; it is a faithful model, not Google's engine.
- `tests/rules/store.js` is a DocStore that evaluates every read and every request (all the writes of a batch or
  transaction together, with `getAfter`) before the demo store applies it, keeping Firestore types (Timestamps
  for `SERVER_TIME` and `timestamp()`), and logs each committed request with its summed expressions and accesses.
- `tests/rules/check.js` drives the real `api.js` (`mode: 'firebase'`) through it: two whole leagues, every
  method of §6 (each legitimate write must pass); **DENY** checks (direct SDK-style
  writes and reads by players, outsiders and organizers that the rules must refuse: hidden lists, links and salts,
  receipts, late decks, picks, reports, roles...); **API refuses** checks (api.js must refuse before the rules);
  the batch shapes of startRace (also after an interrupted start) and deleteLeague; `revealAt` written as the
  request time; Firestore's limits (≤ 10 document accesses per operation, ≤ 20 per request counted per write,
  at most 750 estimated expressions per request against Firestore's 1,000, call depth ≤ 20); every allow
  statement used at least once. The report ends with statistics per kind of request (the heaviest: a batch of 5
  match creates).
- Mutation testing: `bash scripts/test-rules.sh mutations` (or `mutation=N`) weakens one guard of the rules at a
  time (`MUTATIONS` in `check.js`) and every mutation must make the check fail. A guard that no request can
  reach alone (the receipt's `hasEarlierVersion`, already enforced by the list written in the same batch) is
  mutated together with its twin.

Run the check and the mutations after every change to `firestore.rules` or to the writes of `api.js`, and add a
DENY check plus a mutation for every new guard.

## 8. UI

Mobile-first (players report results from their phones), light/dark via `prefers-color-scheme`, F1-inspired
identity (carbon top bar, racing red accent `--accent`, Titillium Web display font, checkered motifs, team colours
per participant). Hash routes (Italian slugs), wired in `js/ui/app.js`:

| Route | View (module → export) |
|---|---|
| `#/` | `views/home.js → HomeView` — landing (signed out) or "I miei campionati" (signed in), demo seeding in demo mode |
| `#/accedi?next=…` | `views/home.js → SignInView({ next })` — Google / e-mail link, or demo user picker |
| `#/nuovo` | `views/home.js → CreateLeagueView` (wrapped in `RequireSignIn`) |
| `#/regolamento`, `#/l/:lid/regolamento` | `views/rules.js → RulesView({ league? })` — renders `docs/REGOLAMENTO.md` + league settings |
| `#/l/:lid/entra/:code` | `views/home.js → JoinView({ lid, code })` |
| `#/l/:lid` | `views/overview.js → OverviewView` |
| `#/l/:lid/gp/:n` | `views/gp.js → GpView({ gpNumber })` |
| `#/l/:lid/mazzi`, `#/l/:lid/mazzi/:deckId` | `views/decks.js → DecksView`, `DeckView({ deckId, query })` |
| `#/l/:lid/classifiche` | `views/standings.js → StandingsView` |
| `#/l/:lid/gestione` | `views/admin.js → AdminView` (admins only) |

Views under `/l/:lid` are rendered inside `LeagueShell`, which provides the derived league context.

### UI kit reference (use these instead of re-inventing)

- `js/ui/preact.js`: `html, render, useState, useEffect, useMemo, useRef, useCallback, useContext, …` (no Fragment:
  templates may return several roots). Attributes: `class`, `onClick`, `onInput`, `value`, `checked`, `disabled`.
- `js/ui/hooks.js`:
  `useStore() → { mode, db, auth, api }` · `useUser() → { user, ready }` · `useLeague() → ctx` ·
  `useRoute() → { path, query, hash }` · `href('l', lid, 'gp', 2, { query })` · `navigate(hash, { replace })` ·
  `useNow(ms)` · `useAsync(fn, deps) → { value, error, loading, reload }` · `usePool(sets) → { pool, error, loading }` ·
  `useAction() → [run, busy]` where `run(() => api.x(...), { success: 'Fatto!' })` toasts API errors ·
  `useEffectiveLists(decks, gpNumber) → { lists: { [deckId]: { version, list } | { hidden: true, version } |
  { error, version } | null }, loading, error, reload }` (cached per viewer uid; hidden entries are retried for a few
  minutes after the reveal and failed entries on the 15 s tick: treat `{ error }` as "not loaded", never as "no list") ·
  `useEffectiveList(deck, gpNumber) → { entry, loading, error, reload }` · `listColors(list, pool) → 'WU'`.
- `ctx` (`js/ui/derive.js`): `lid, league, settings, now, participants, participantsById, colorById, constructors,
  uid, me, myPid, isAdmin, isOwner, isMember, decks, decksById, decksByOwner, myDecks, gps, gpByNumber, currentGp,
  matches, matchesByGp, season, seasonError, nameOf(pid), deckName(deckId), ownerOfDeck(deckId),
  hasList(deckId, gpNumber), isRevealed(gp)`. Also exported: `listProgress(ctx, n) → { first, done, expected }`, the
  one count of delivered (GP 1) / updated (GP 2+, 0-change versions excluded) lists that every page shows.
- `js/ui/components.js`: `Button({ variant: primary|secondary|ghost|danger|ok, size: sm|lg, icon, loading, href, block })`,
  `Card({ title, icon, actions, footer, tone: accent|highlight|flat })`, `PageHead`, `Badge({ tone, icon })`,
  `Alert({ tone: info|ok|warn|danger, title, actions })`, `Spinner`, `Loading`, `EmptyState({ icon, title, action })`,
  `ErrorBox({ error, retry })`, `Field({ label, hint, error, id })` + `useFieldId()`, `Checkbox`, `Segmented({ value, options, onChange })`,
  `toast(msg, { tone })`, `confirmDialog({ title, message, confirmLabel, danger }) → Promise<boolean>` (autofocus on
  «Annulla» when `danger`, otherwise on the confirm button),
  `promptDialog({ title, label, initial, validate, multiline }) → Promise<string|null>`, `Modal({ title, onClose, footer, wide })`
  (focuses the first `[autofocus]`, else the enabled footer `.btn-primary`, else the dialog; traps Tab in the topmost
  modal; Escape closes only the topmost; focus returns to the opener on close),
  `CopyButton`, `CopyField`, `copyToClipboard`, `Countdown({ to })`, `Avatar`, `Position({ n, tied })`, `ColorPips({ colors })`,
  `ManaCost({ cost })`, `Stepper({ steps: [{ key, label }], current, completed })`, `Stat`, `Fingerprint({ value })`.
- `js/ui/chips.js`: `PlayerChip({ pid, avatar })`, `DeckChip({ deckId, colors, showOwner, link })`,
  `GpStatusBadge({ status, number })` (pass the GP number: development of GP 1 reads «Consegna», later GPs «Sviluppo»),
  `MatchStatusBadge`. Phase steppers use `gpSteps(n)` from `js/views/overview.js` (first step «Consegna» for GP 1).
- `js/ui/decklist-view.js`: `DecklistView({ list, pool, wide, added, removed })`, `ManaCurve`, `DeckSummary`,
  `CopyListButton({ list })`, `DiffView({ diff, max })`, helpers `groupEntries`, `manaCurve`, `deckStats`.
- `js/ui/format.js`: `formatDateTime, formatDate, formatTime, formatRelative, formatDuration, ordinal, plural,
  scoreText, toLocalInputValue, fromLocalInputValue, initials, joinNames`.
- `js/ui/icons.js`: `Icon({ name, size, title })`; names: flag, trophy, cards, users, user-plus, sliders, dice, clock,
  hourglass, check, check-circle, x, alert, info, external, link, copy, eye, eye-off, chevron-*, swap, plus, minus, edit,
  trash, logout, login, crown, lock, unlock, calendar, book, home, gauge, star, refresh, mail, shield, menu, upload,
  undo, play, swords, fingerprint, hash, google.
- CSS (`css/style.css`): layout `stack, stack-sm, row, row-between, grid-2, grid-3, grid-auto, span-2`; text `muted,
  small, tiny, mono, num, strong, display, nowrap, center, right`; `table-wrap > table.table` (`tr.is-me`,
  `tr.is-leader`, `.points`, `table-compact`); forms `input, select, textarea, check, segmented`; `hero`,
  `trophy-banner`, `checkered-strip`, `stat`, `deck-card` (set `--team`), `decklist`, `match` (`match-side`,
  `match-score`, `is-mine`, `winner`), `score-picker`, `pick-order/pick-slot/pick-num`, `dice`, `fingerprint`,
  `timeline/timeline-item/timeline-gp`, `prose`, `hide-sm/show-sm`.
