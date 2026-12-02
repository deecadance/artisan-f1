# Campionato Artisan F1 — Architecture & build spec

Static single-page app hosted on **GitHub Pages**, data in **Firebase** (Firestore + Auth, free Spark plan).
Without a Firebase config the same app runs in **demo mode** (data in `localStorage`, fake users), which
is also how it is tested locally. The rulebook is in [`REGOLAMENTO.md`](REGOLAMENTO.md) — it is the source
of truth for tournament logic, including the "Interpretazioni adottate dall'app" section at its end.

The season format in one paragraph: any number of constructors ("scuderie") build their decks (2 each by
default); the pilots (the constructors plus pilot-only players) drive them, with at least as many decks as pilots.
Every Grand Prix opens with a **draft**: from the last in the drivers' standings (GP 1: in d20 order), each pilot
picks a deck they never drove in an earlier GP (any free deck when every free one is a deck they drove); a deck
nobody picks scores nothing in that GP. Then `roundsPerGp` **Swiss rounds** (3 by default) of best-of-three
matches; every match gives **match points** (3-2-1-0 for 2-0, 2-1, 1-2, 0-2) to the pilot (drivers' championship)
and to the owner of the deck they drove (constructors' championship). A pilot who leaves loses their open matches
by forfeit ("sconfitta a tavolino").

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
  (take `now` / `rng` parameters, with defaults at the API layer: the dice, round 1 of a GP and the random ties of
  the Swiss ranking use an injected `rng`; `defaultRng` in draft.js is crypto-backed), no mutation of inputs
  (return new objects). They are the heart of the app and must be exhaustively unit-tested.
- **Style:** 2-space indent, semicolons, single quotes, named exports, JSDoc on exported functions.
- **Tests:** `tests/<module>.test.js`, using `import { test, assert } from './harness.js'`
  (`assert.ok/equal/notEqual/deepEqual/match/throws/rejects`). Every test file is registered in `tests/index.js`
  with a static import; never use dynamic `import()` or `fetch()` in tests (the headless runner can't wait for
  them). Run: `bash scripts/test.sh` (all) or `bash scripts/test.sh scoring` (filter on "file :: name").
  The security rules have their own check, `bash scripts/test-rules.sh` (§7).

## 2. File layout

```
index.html                 SPA shell (Italian), fonts, mounts js/main.js
css/style.css              design tokens (light/dark) + components
js/config.js               firebaseConfig (null => demo mode)
js/main.js                 boot (§5.5): keepDemoFlag(), initStore(), e-mail link sign-in, render <App/>
js/logic/settings.js       DEFAULT_SETTINGS, normalizeSettings, normalizeMatchPoints
js/logic/cards.js          card pool: normalizeName, createPool, loadPool, imageUrl, cardCategory
js/logic/decklist.js       parseDecklist, resolveDecklist, serializeDecklist, canonicalText, countCards
js/logic/validate.js       validateDeck (Artisan legality)
js/logic/changes.js        diffDecklists, checkChanges (≤ 5 changes on the combined 75)
js/logic/hash.js           sha256Hex, fingerprintDecklist, shortFingerprint
js/logic/phases.js         GP_STATUS_LABELS, gpStatusLabel, newGpDoc, isRevealed, effectiveVersion, canSubmitLists
js/logic/draft.js          draft: pick order (dice, standings), eligible pilots, decks driven, allowed decks, picks
js/logic/swiss.js          Swiss pairings: pairRound, roundsPaired, tableLabel
js/logic/results.js        score validation, report/confirm state machine, forfeits
js/logic/scoring.js        match points, results of a GP evening, drivers' + constructors' championships
js/store/sentinels.js      SERVER_TIME, arrayUnion, deleteField, timestamp, sentinelKind
js/store/docstore-local.js LocalDocStore + DemoAuth (localStorage)
js/store/docstore-firebase.js FirebaseDocStore + FirebaseAuth
js/store/api.js            domain operations (createApi) on top of any DocStore
js/store/index.js          initStore(): picks Firebase or demo; isDemoRequested, demoFlagAddress, keepDemoFlag
js/store/links.js          return route of e-mail sign-in links (?next=#/...): build, read back, start address
js/store/demo-seed.js      ready-made demo league (6 pilots, 4 constructors with 8 legal decks, GP 1 lists public)
js/ui/*.js                 app frame and routing, hooks, derived league context, components (§8)
js/views/*.js              the pages (§8)
data/cardpool.js           GENERATED legal pool (scripts/build-cardpool.ps1)
firestore.rules            security rules (must match the writes in §6)
firebase.json              points the Firebase CLI at firestore.rules (optional deploy path)
favicon.svg, .nojekyll     site icon; GitHub Pages serves the files as they are
tests/                     harness.js, runner.js, run.html, index.js, *.test.js
tests/rules/               security rules check (§7): engine.js (rules evaluator), store.js, check.js, check.html
scripts/                   test.sh, test-rules.sh, serve.ps1, build-cardpool.ps1
docs/                      ARCHITECTURE.md, REGOLAMENTO.md, SETUP.md
```

## 3. Domain model

All ids are strings. **All timestamps are numbers (ms since epoch) in the domain layer**; the Firebase adapter
converts Firestore `Timestamp`s to ms on read. A participant id (`pid`) equals the Firebase `uid` for people who
joined themselves; organizer-managed participants (friends without an account) get `pid = 'm_' + randomId` and
`uid: null` — the organizer acts on their behalf. **No document holds an array of arrays** (Firestore rejects
them).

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
  gpCount: 4, roundsPerGp: 3, decksPerConstructor: 2,  // roundsPerGp: the Swiss rounds of every GP (≥ 1)
  minMain: 60, maxSide: 15, maxCopies: 4, maxChanges: 5,
  sets: ['dsk', 'dft', 'eoe'],
  matchPoints: [3, 2, 1, 0],  // points of a match won 2-0, won 2-1, lost 1-2, lost 0-2
}
Participant = {
  id, uid: string | null, displayName,
  isConstructor: boolean,   // false = "solo pilota" (drivers' championship only)
  active: boolean,          // false = withdrawn: out of the drafts started afterwards, keeps the points scored; a
                            // withdrawn constructor's decks stay in the drafts with the last list delivered, and
                            // only organizers can deliver their lists (saveDecklist, rules)
  managed: boolean,         // created by the organizer, no own account
  joinedAt: number,
  joinedGp: number,         // first GP whose draft they can enter
}
Deck = {                    // PUBLIC: nothing here may reveal a hidden list (no Moxfield link)
  id,                       // `${ownerId}_${slot}`
  ownerId, slot,            // slot 1..decksPerConstructor
  name,
  active: boolean,          // false = withdrawn by an organizer: out of the drafts started afterwards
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
CardEntry = { name: string, qty: number }  // the rules check only that main and side are lists: api.getDecklist
                                          // hands the pages only well-formed entries (decklist.js cardEntries)
Gp = {
  number, status: 'development' | 'draft' | 'racing' | 'completed',
  date: string | null,      // planned date/time of the GP (free text ISO 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm')
  revealAt: number | null,  // lists of this GP become public at this time (startDraft sets it when still null)
  draftOrder: string[],     // pick order, written by startDraft ([] before)
  dice: { [pid]: number[] } | null,       // every d20 rolled for the order (GP 1, ties in the standings)
  orderMethod: 'dice' | 'standings' | 'manual' | null,
  draftDecks: string[],     // the decks in the draft (not withdrawn, with a list for the GP), sorted
  driven: { [pid]: string[] },            // the decks each pilot of the draft drove in the earlier GPs
  picks: [{ pid, deckId, at: number, by }], // in pick order; `by` = the pilot, or the organizer who picked
  pickedDeckIds: string[],  // the decks of `picks`, in the same order (the security rules check against it)
  pilots: string[],         // [] until the race starts, then the draft order
  deckByPilot: { [pid]: deckId },         // {} until the race starts, then the picks
  byes: { [round]: pid },   // the pilot resting in each Swiss round (odd number of pilots)
  absent: string[],         // pilots marked absent: the next rounds do not pair them
  penalties: Penalty[],
  final: GpFinal | null,    // frozen when the GP is completed
  startedAt: number | null, completedAt: number | null,
}
Penalty = { pid, reason, by, at: number }
GpFinal = {                 // computeGpResults (scoring.js, confirmed results only) without complete/counted/total
  matchPoints: number[],    // the table used
  pilots: [{ pid, deckId, deckOwnerId, points /* raw, before penalties */, matchWins, matchLosses, gameWins,
             gameLosses, byes, forfeits, position, tied }],   // ranked: points, then game difference; shared
  decks: [{ deckId, ownerId, pilotId, points, matchWins, matchLosses, gameWins, gameLosses }],
  teams: [{ ownerId, points, position, tied }],
  winners: string[],        // pilots in first position (several when shared)
  teamWinners: string[],    // owners in first position
}
Match = {
  id,                       // `g${gp}-r${round}-${table}` e.g. 'g1-r1-A'
  gp, round, table,         // table 'A' | 'B' | ...
  p1, p2,                   // pids
  d1, d2,                   // decks driven by p1 / p2 (from gp.deckByPilot)
  g1: number | null, g2: number | null,   // games won by p1 / p2 (current best-known result)
  status: 'pending' | 'reported' | 'confirmed' | 'disputed',
  reports: { [pid]: { g1, g2, at, by } }, // each player's own report
  adminResult: { g1, g2, at, by } | { forfeit: string[], at, by } | null, // organizer result or forfeit
  forfeit: null | [pid] | [pidA, pidB],   // absent players (p1/p2 order); confirmed, 2-0/0-2 or 0-0 (both absent)
  confirmedAt: number | null, updatedAt: number | null, updatedBy: string | null,
}
```

**Leagues created with the first version of the app** (draft + round robin) keep working while their GP 1 is still
in `development` (the case of the live league): their `settings` may have the obsolete `pointsByPilots` tables and
no `matchPoints` or `roundsPerGp` (every reader normalizes: the defaults, the tables dropped; an organizer settings
update stores the new shape), and `gps/1` has `tiebreaks` (ignored) and lacks `draftDecks`, `driven`, `byes` and
`absent` (`startDraft` and `startRace` write them). A first-version league that went further (matches of the old
shape, results in the `{ pointsTable, rows }` shape) is not supported: recreate it.

### Rule interpretations encoded in the logic (see REGOLAMENTO.md)

- A match is best of three with no draws: valid scores are 2-0, 2-1, 1-2, 0-2.
- Match points `settings.matchPoints` = [won 2-0, won 2-1, lost 1-2, lost 0-2], default 3-2-1-0: 4 integers from
  0 to 1000, non-increasing (anything else falls back to the default). A forfeit counts as 2-0 for the present
  player and 0-2 for the absent one (so the absent pilot gets the 0-2 row of the table); both absent → a 0-2 loss
  for both. A bye (the pilot resting in a Swiss round) counts as a 2-0 win for the pilot and the deck they drive.
- Drivers' championship: the pilot's match points. Constructors' championship: the match points of the decks
  they own, whoever drove them (a pilot driving a deck of their own team scores in both); a deck nobody picked in
  a GP scores nothing in it.
- GP evening: pilots ranked by points, then game difference that evening; still equal → shared position. The
  winners are everybody in first position (a shared win counts as a GP win for each). Teams: the owners of the
  decks that raced, by the points of their decks, then their game difference; same ties.
- The provisional table of a racing GP counts confirmed and reported results; disputed results never count
  (provisional or final) and forfeits always do. `completeGp` needs every match confirmed (forfeits are confirmed)
  and freezes the results computed from confirmed results only.
- Season standings: (1) points, (2) GP wins, (3) match wins, (4) game difference; still equal → shared position.
  Constructors: GP wins of their team, match wins and game difference of their decks. Champions only once the
  season is finished (completed GPs ≥ gpCount).
- Fair-play penalty on pid in GP n: 0 points in GP n in both championships (their decks give them 0 constructor
  points that GP) and GP n does not count as a GP win for them (driver or team); nobody inherits the win.
  Everybody else keeps their points, also the owner of the deck the penalized pilot drove. The penalized
  participant's match wins and games of GP n still count in the tiebreaks.
- Who is listed: drivers = active participants plus anyone with a result; constructors = participants with the
  constructor role plus the owners of decks that raced in a completed GP (a deck keeps scoring for its owner).
- Draft (draft.js): the pilots are the participants the organizer marks present among those who can race the GP
  (active, `joinedGp` ≤ n: `eligiblePilots`), at least 2. Order: GP 1 by d20 (one die per pilot, highest first,
  ties re-roll among the tied); from GP 2 the reverse drivers' standings (the last picks first; a pilot without a
  position counts as last; pilots sharing a position roll among themselves); the organizer may set any order of
  the present pilots instead (`orderMethod: 'manual'`). The decks in the draft are those not withdrawn with a list
  for the GP (`effectiveVersion`), at least as many as the pilots. A pilot never picks a deck they drove in an
  earlier GP (`gp.driven`, from the `deckByPilot` of the GPs that raced) unless every free deck is one of those:
  then any free deck (`allowedDecks`). Organizers can pick for the pilot on turn and undo the last pick; the draft
  can be restarted (a new order) while nobody has picked. The draft of GP n needs GP n-1 completed; the lists of
  the GP become public when it starts (if they were not already).
- Swiss rounds (swiss.js): round 1 random; then the pilots ranked by points in the evening, then game difference
  in the evening (confirmed results and forfeits; byes as 2-0 wins), ties in random order; paired from the top, each
  pilot with the best-ranked one they have not met in this GP, backtracking to avoid rematches (as few as possible
  when unavoidable: `rematches`). With an odd number the bye goes to the lowest-ranked pilot who has not rested in
  this GP yet (avoiding rematches comes first). A round is paired once every match of the GP has its final result
  (confirmed or forfeit); absent pilots are left out. The last round can be paired again while none of its matches
  has a result, a report or a forfeit. `roundsPerGp` rounds per GP; an organizer may complete a GP with fewer (the
  UI warns).
- Absence: pilots missing the whole evening are left out of the draft. `markAbsent` forfeits every match of the
  pilot in that GP still to be played (`pending`) and adds them to `gp.absent`, so the next rounds do not pair them;
  a match already forfeited by the opponent becomes a double forfeit. Matches already played stay (REGOLAMENTO
  «Assenze»): confirmed ones, and reported or disputed ones, which the opponent confirms or an organizer settles.
  `markPresent` takes the absence back (the forfeits stay; `clearResult` removes one). A single match is forfeited
  with `setForfeit`. Players cannot report on a forfeited match; an organizer replaces or clears it.
- Season locks: once the GP 1 lists are public nobody becomes a constructor (joins are pilot-only), constructors no
  longer create decks (only organizers) and the settings no longer change (`updateLeague`).
- Deck changes: counted on the combined 75 (main+side merged): `changes = max(Σadded, Σremoved)`.
  Main↔side moves are free. Limit `maxChanges` per deck per GP, measured against the previous GP's list.
- Late decks (app default, REGOLAMENTO "Interpretazioni"): once the GP 1 lists are public only organizers create
  decks; from GP 2 on a deck without a list of an earlier GP gets one only from an organizer (its first version:
  changes not counted). Only the decks with a list for GP n enter its draft.

## 4. Logic module APIs

Signatures are binding (other modules and the UI import them). Messages in Italian.

### settings.js
- `DEFAULT_SETTINGS` (deep-frozen object, values above).
- `normalizeSettings(partial) → Settings` fills defaults, coerces numbers ("4" → 4), accepts `sets` as an array or a
  "dsk, dft eoe" string, `matchPoints` through `normalizeMatchPoints`; unknown fields (e.g. the old
  `pointsByPilots`) are dropped silently. New unfrozen object, idempotent, input never mutated.
- `normalizeMatchPoints(value) → number[]`: an array or a "3-2-1-0" / "3, 2, 1, 0" string of exactly 4 integers
  0..1000, non-increasing; otherwise a fresh copy of `[3, 2, 1, 0]`.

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
- `isCardEntry(entry) → boolean` (an object with a non-blank string `name` and a positive safe integer `qty`) and
  `cardEntries(entries) → CardEntry[]` (the entries of a zone that pass it, in order; `[]` when not an array). The
  rules check only that `main` and `side` are lists: `api.getDecklist` returns only such entries and the display
  helpers (`js/ui/decklist-view.js`, `hooks.listColors`) skip anything else.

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
  "7 cambi: il massimo è 5."; `changes` null when there is no previous list).

### hash.js
- `async sha256Hex(text)`; `async fingerprintDecklist({ main, side }, salt = '')` = `sha256Hex(salt ? salt + '\n' +
  canonicalText(list) : canonicalText(list))` (an empty or missing salt gives the old unsalted fingerprint, so old
  versions still verify; the salt itself is generated by the API, never here); `shortFingerprint(fp) →
  fp.slice(0, 8).toUpperCase()`.

### phases.js
- `newGpDoc(number) → Gp` with every field of the model initialised (status `'development'`, empty lists and maps,
  nulls); throws (Italian) for a non-positive-integer number.
- `isRevealed(gp, now) → boolean` (`revealAt != null && now >= revealAt`).
- `effectiveVersion(deck, gpNumber) → number | null` — highest submitted GP ≤ `gpNumber`.
- `canSubmitLists({ league, gp, now, isAdmin }) → { ok, reason }` — league active, `gp.number === league.currentGp`,
  `gp.status === 'development'`, and (admin or not yet revealed).
- `withdrawnListsReason() → string`: why a withdrawn constructor cannot deliver lists (Italian, used by
  `api.saveDecklist` and the deck page): their decks stay in the draft with the last list delivered; only an
  organizer can change it.
- `GP_STATUS_LABELS` (`development` Sviluppo, `draft` Draft, `racing` Gara, `completed` Punti: the phases of a GP)
  and `gpStatusLabel(status, gpNumber)`: «Consegna» for the development of GP 1 (the rulebook's development starts
  from GP 2; the status value is the same), '' for an unknown status.

### draft.js
- `defaultRng() → number`: a float in [0, 1) from `crypto.getRandomValues` (the API's default `rng`).
- `rollDiceOrder(pids, rng) → { order, dice }`: one d20 per pilot, highest first, ties re-roll among the tied;
  `dice[pid]` = every roll of that pilot.
- `standingsDraftOrder({ pids, season, rng }) → { order, dice }`: the worst position of `season.drivers`
  (computeSeasonStandings) first, a pilot without a position last of all, dice only among pilots sharing a position
  (`dice` null when no roll was needed).
- `eligiblePilots({ participants, gpNumber }) → pid[]`: active, `joinedGp ≤ gpNumber` (missing = 1), in
  participants order.
- `drivenByPilot({ gps, pids, gpNumber }) → { [pid]: deckId[] }`: the decks each pilot drove in the earlier GPs that
  raced (their `deckByPilot`), sorted, an entry for every pid (stored as `gp.driven` by startDraft).
- `currentPicker(gp) → pid | null` (null when the draft is not running or everybody picked), `isDraftComplete(gp)`.
- `allowedDecks(gp, pid) → { decks, repeat }`: the decks of `gp.draftDecks` not picked yet, minus `gp.driven[pid]`;
  when that leaves none, every free deck with `repeat: true` (the same check as the security rules).
- `draftableDecks({ decks, gp, pid }) → [{ deck, available, reason }]` (Italian reasons: already picked, withdrawn
  or without a list when the draft started, driven in an earlier GP), in `decks` order.
- `validatePick({ gp, pid, deckId, deck }) → { ok, reason }`: draft running, `pid` on turn, the deck allowed.
- `applyPick(gp, { pid, deckId, at, by = pid }) → { picks, pickedDeckIds }`, `undoLastPick(gp) → { picks,
  pickedDeckIds }` (both throw in Italian: a field missing, nothing to undo), `deckByPilotFromPicks(picks) →
  { [pid]: deckId }`.

### swiss.js
- `pairRound({ gp, matches, settings, round, rng }) → { pairs: [{ table, p1, p2 }], bye, rematches, ranking }`: the
  pairings of round `round` (1-based) of `gp` (`number`, `pilots`, `deckByPilot`, `byes`, `absent`) from its
  matches of the earlier rounds (§3, Swiss rounds); `ranking` = the pilots paired, best first (round 1: the random
  order). The backtracking has a step limit: a search that gives up allows one more rematch.
- `roundsPaired(gp, matches) → number`: the highest round among the GP's matches and byes (0 before the race).
- `tableLabel(index) → string`: 'A'…'Z', then 'AA', 'AB'…

### results.js
- `SCORE_OPTIONS = [[2,0],[2,1],[1,2],[0,2]]`, `isValidScore(g1, g2)`, `STATUS_LABELS` (Da giocare, Da confermare,
  Confermato, Contestato).
- `forfeitOf(match) → pid[]`: the absent players of a forfeited match in p1/p2 order (`[]` without a forfeit).
- `hasResult(match)`: a forfeit (also 0-0 when both were absent), or not pending with a valid g1/g2.
- `matchWinner(match) → pid | null`: the present player of a forfeit, null for a double forfeit or no result.
- `applyReport(match, pid, { g1, g2 }, { now, by }) → Match` — throws (Italian) if pid does not play the match, the
  score is invalid or the match was forfeited. Stores `reports[pid]`; status `reported` if the opponent hasn't
  reported, `confirmed` if both reports agree (sets `confirmedAt`, kept when it was already confirmed with that
  score), `disputed` if they differ; `g1/g2` = latest report. With an `adminResult` the report is recorded but the
  organizer's result and the `confirmed` status stay.
- `adminSetResult(match, { g1, g2 }, { now, by }) → Match` (status `confirmed`, `adminResult = { g1, g2, at, by }`,
  `forfeit: null`, reports kept).
- `applyForfeit(match, pids, { now, by }) → Match`: `pids` = the absent players (one or both; a single pid string
  accepted, repeats count once); one absent → 0-2 for them, 2-0 for the opponent; both → 0-0; status `confirmed`,
  `forfeit` in p1/p2 order, `adminResult = { forfeit, at, by }`, reports kept. Throws (Italian) when nobody is given
  or a pid does not play the match.
- `clearResult(match, { now, by }) → Match` (back to `pending`; reports, adminResult and forfeit cleared).

### scoring.js
- `DEFAULT_MATCH_POINTS` (= `DEFAULT_SETTINGS.matchPoints`, frozen).
- `matchOutcome(match, pid) → { played, win, gamesFor, gamesAgainst, forfeit } | null` — from g1/g2, forfeit and
  status only; null for a pending or disputed match, an invalid score or a pid not in the match; forfeits as in §3
  (`played: false`, `forfeit: true` for the absent player).
- `matchPoints(match, pid, table = DEFAULT_MATCH_POINTS) → number | null`.
- `computeGpResults({ gp, matches, settings, onlyConfirmed = false, decks }) → { pilots, decks, teams, winners,
  teamWinners, complete, counted, total, matchPoints }` — the rows of `GpFinal` (§3). Pilots come from `gp.pilots`
  (else the keys of `gp.deckByPilot`, else the players of the matches); only matches of that GP between two of them
  count; `byes` = the rounds the pilot rested (`gp.byes`, each already counted as a 2-0 win); deck owners from
  `decks` (else from the deck id).
  `complete` = the GP has matches and all have their final result (confirmed or forfeit); `counted` / `total` =
  matches counted / of the GP. `const { complete, counted, total, ...final } = computeGpResults(...)` is the frozen
  `final`.
- `computeSeasonStandings({ settings, participants, decks, gps }) → Season` from the `final` of the GPs with
  `status === 'completed'` and their `penalties` (applied here, so a penalty added after completion counts):
  ```js
  Season = {
    completedGps: number[], finished: boolean /* completed >= gpCount */,
    drivers: [{ pid, position, tied, points, gpWins, matchWins, matchLosses, gameWins, gameLosses,
                perGp: { [n]: { points, rawPoints, deckId, deckOwnerId, penalized, position } } }],
    constructors: [{ pid, position, tied, points, gpWins, matchWins, matchLosses, gameWins, gameLosses,
                     perGp: { [n]: { points, rawPoints, penalized, decks: [{ deckId, pilotId, points }] } } }],
    decks: { [deckId]: { ownerId, points, matchWins, matchLosses, gameWins, gameLosses,
                         perGp: { [n]: { pilotId, points } } } },   // raw records, penalties do not touch them
    champions: { drivers: pid[], constructors: pid[] },             // empty until finished; >1 only on a full tie
  }
  ```

## 5. Storage layer

### 5.1 Sentinels (`js/store/sentinels.js`)
`SERVER_TIME` (server timestamp; local = `Date.now()`), `arrayUnion(...values)`, `deleteField()` (removes a field in
an update or a set with merge), `timestamp(ms)` (store as a real timestamp — needed for `revealAt`, which security
rules compare with `request.time`), `sentinelKind(value)` (used by the adapters). Sentinels may appear at any depth
inside maps but **never inside arrays** (Firestore limit). Reads always return plain numbers for timestamps.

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

`createApi({ db, auth, mode = 'demo', getPool = loadPool, now = () => Date.now(), rng = defaultRng, randomSalt =
generateSalt })` returns the methods below plus `mode` and `now()` (the injected clock). `rng`: float in [0, 1)
for invite codes (crypto-backed by default); `randomSalt()`: 32 lower-case hex characters for each saved list
version (`generateSalt` = 16 bytes of `crypto.getRandomValues`).
Each method validates with the logic modules **before writing** and throws `Error` with an Italian message and
`err.code`: `unauthenticated` (nobody signed in), `permission-denied` (missing role), `invalid-argument` (malformed
input), `failed-precondition` (wrong phase, season locks, results missing…), `not-found`; store errors pass
through. `me` = signed-in user; `myPid` = `me.uid`. Admin = `me.uid ∈ league.adminUids`. Every read of a league
normalizes its settings (`normalizeSettings`). Documents never store an `id` field (it comes from the path).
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

"Before the season start" below = GP 1 is the current GP, in `development` and its lists are not public yet.

| Method | Who | Writes |
|---|---|---|
| `listMyLeagues()` | signed in | — (reads `users/{uid}` then each league; newest first, deleted leagues skipped) → `[{ id, name, status, currentGp, isAdmin, isOwner }]` |
| `createLeague({ name, settings, organizerPlays = true, isConstructor = true, displayName })` → lid | signed in | name 3..60 chars. **batch**: set `leagues/{lid}` (`name`, `ownerUid`, `adminUids:[uid]`, `createdAt:SERVER_TIME`, `status:'active'`, `registrationOpen:true`, `currentGp:1`, `settings` = `normalizeSettings(settings)`); set `private/invite {code}`; set `gps/1` = `newGpDoc(1)`; if `organizerPlays` set `participants/{uid}` (`uid`, `displayName`, `isConstructor`, `active:true`, `managed:false`, `joinedAt:SERVER_TIME`, `joinedGp:1`); set `users/{uid}` merge `{displayName, leagues: arrayUnion(lid)}` |
| `getLeague(lid)` | anyone | — the league (settings normalized) or null |
| `getInviteCode(lid)` / `regenerateInviteCode(lid)` | admin | set `private/invite {code}` (10 chars of `INVITE_ALPHABET`, no ambiguous I/O/0/1); `getInviteCode` writes only when the code is missing |
| `joinLeague(lid, code, { displayName, isConstructor = true })` → pid | signed in | refuses an existing participant (then only re-adds the league to `users/{uid}`, merge), a finished league, closed registrations, a wrong code (compared here when readable, otherwise by the rules), a `joinedGp` beyond the season. `joinedGp` = currentGp if that GP is in `development`, else currentGp+1; `isConstructor` only when `joinedGp === 1` and the GP 1 lists are not public. **batch**: set `joinRequests/{uid} {code, at:SERVER_TIME}`; set `participants/{uid}` (as above, `managed:false`); set `users/{uid}` merge |
| `updateLeague(lid, patch)` | admin (owner for `adminUids`) | update `leagues/{lid}` with `name`, `registrationOpen`, `settings`, `adminUids`. `settings`: refused after the season start; may be partial (merged over the current settings, then normalized: the new shape is stored). `adminUids`: owner only, deduplicated, must keep the owner |
| `addManagedParticipant(lid, { displayName, isConstructor = false, joinedGp })` → pid | admin | `joinedGp` 1..gpCount (default: current GP if in development, else next); a constructor only from GP 1 and before the season start. set `participants/m_xxx` (`uid:null`, `managed:true`, `active:true`, `joinedAt:SERVER_TIME`) |
| `updateParticipant(lid, pid, patch)` | self (`displayName` only) or admin (`displayName`, `isConstructor`, `active`, `joinedGp`) | update `participants/{pid}`. Becoming a constructor is refused once the GP 1 lists are public (becoming pilot-only stays possible, e.g. for a constructor who never created their decks), and a constructor must have `joinedGp` 1. `active` can always change (a deactivated pilot is out of the drafts started afterwards and keeps their points; a deactivated constructor can no longer deliver lists: `saveDecklist`, only organizers) |
| `saveDeckMeta(lid, { ownerId, slot, name })` → deckId | deck owner (a constructor) or admin | slot 1..decksPerConstructor, the owner must be a constructor. A **new** deck: refused, for non-admins, once the GP 1 lists are public («Le liste del GP 1 sono già state pubblicate: un nuovo mazzo lo può aggiungere solo un organizzatore.»). Name 1..60 chars, unique per league (case, accents, spacing ignored), frozen once GP 1 is revealed (admin exempt); on update an omitted name keeps the current one, an unchanged name writes nothing; a `moxfieldUrl` argument is ignored (the link belongs to the list versions). set (create: `{ownerId, slot, name, active:true, submissions:{}, createdAt:SERVER_TIME}`) or update `{name}` of `decks/{ownerId}_{slot}` |
| `setDeckActive(lid, deckId, active)` | admin | reinstating needs an owner with the constructor role. update `decks/{deckId}` `{active}` (a withdrawn deck does not enter the drafts started afterwards) |
| `saveDecklist(lid, { deckId, text, moxfieldUrl = '' })` → `{ gp, fingerprint, changes, maxChanges, changesMessage, validation, diff, parseErrors, ignored, moxfieldUrl }` | deck owner (not withdrawn) or admin | gp = league.currentGp, needs `canSubmitLists`; a non-admin is refused when the deck owner's participant is withdrawn (`active === false`, in every phase): `failed-precondition` with `withdrawnListsReason()` («Hai lasciato il campionato: i tuoi mazzi restano nel draft con l’ultima lista consegnata. Può cambiarla solo un organizzatore.»; REGOLAMENTO, Ritiri; organizers still deliver, also for their own decks when withdrawn), or `not-found` «Costruttore non trovato.» when the participant document is missing; for non-admins at gp > 1 the deck needs a version before gp (`failed-precondition` "Questo mazzo non ha liste dei GP precedenti: …"; admins may force a late deck in); parse+resolve+validate (errors block non-admins: `err.validation`, `err.parseErrors`), `changes` vs `effectiveVersion(deck, gp-1)` (the well-formed entries of that version, read like getDecklist; more than maxChanges blocks non-admins: `err.changes`, `err.diff`; `null` for the first version); `moxfieldUrl` through `normalizeMoxfieldUrl` (`invalid-argument`); `salt = randomSalt()` (new for every save), `fingerprint = fingerprintDecklist(list, salt)`. **batch**: set `decklists/{deckId}_{gp}` `{deckId, ownerId, gp, main, side, raw, moxfieldUrl, salt, fingerprint, submittedBy, submittedAt:SERVER_TIME}`; update `decks/{deckId}` `submissions.{gp} = {fingerprint, at:SERVER_TIME, changes, mainCount, sideCount, by}` (the receipt never holds the salt or the link) |
| `getDecklist(lid, deckId, gp)` → `Decklist \| {hidden:true} \| null` | anyone | — permission-denied → `{hidden:true}`; in every mode emulate the rule (visible if revealed, or `ownerId`/`submittedBy` is me). `main` and `side` keep only the well-formed entries (`cardEntries`), returned as `{ name, qty }` (`[]` for a zone that is not a list); every other field as stored. The rules check only that the zones are lists, so nothing else reaches the pages. Lists saved by the app come back unchanged; when the dropped entries counted in the fingerprint (canonicalText), the fingerprint recomputed from the list no longer matches the receipt (the deck page shows «non coincide») |
| `getEffectiveDecklist(lid, deck, gp)` → `{ version, list } \| {hidden:true} \| null` | anyone | — `deck` is the deck document or its id; the list as getDecklist returns it (well-formed entries only) |
| `setGpSchedule(lid, n, { date, revealAt })` | admin | update `gps/{n}`: `date` ('YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm', ''/null clears); `revealAt` (only while the GP is in `development`) via `timestamp(ms)`, `SERVER_TIME` for `'now'` (the rules compare it with the server clock), or null; omitted fields unchanged |
| `proposeDraftOrder(lid, n)` → `{ order, dice, method }` | admin | — the rulebook order for the pilots who can race GP n (`eligiblePilots`): GP 1 `rollDiceOrder` (method `'dice'`), later GPs `standingsDraftOrder` on `computeSeasonStandings` (method `'standings'`); nothing written |
| `startDraft(lid, n, { order, dice, method })` → `{ order, dice, method }` | admin | league active, `n === currentGp`, GP n-1 completed, GP n in `development` or in `'draft'` with no pick yet (a restart, e.g. without a pilot who is absent). Without `order` the order of `proposeDraftOrder`; an explicit `order` (pilots who can race GP n, no repeats) has method `'manual'` unless given. At least 2 pilots and at least as many decks in the draft (not withdrawn, with a list for GP n: `effectiveVersion`) as pilots, else `failed-precondition` «Mazzi insufficienti: …». update `gps/{n}` `{status:'draft', draftOrder, dice, orderMethod, draftDecks (sorted), driven: drivenByPilot(...), picks:[], pickedDeckIds:[]}` plus `revealAt:SERVER_TIME` if the lists were not public yet |
| `makePick(lid, n, deckId, { pid })` → the pick | the pilot on turn (`pid` = myPid) or admin (`pid` = the pilot on turn) | **transaction** on `gps/{n}`: `validatePick` (else `failed-precondition`, e.g. «Non è il tuo turno.»); update only `picks` (+ `{pid, deckId, at: now(), by: uid}`) and `pickedDeckIds` (+ deckId) |
| `undoLastPick(lid, n, { expect })` → the removed pick | admin | **transaction** on `gps/{n}` (in `'draft'`, at least one pick): with `expect = { count, pid, deckId }` (the pick the organizer is looking at) nothing is undone when the stored picks differ («La scelta da annullare è cambiata: …»); update `picks` and `pickedDeckIds` without the last pick |
| `startRace(lid, n)` → `{ round: 1, matches, bye, rematches }` | admin | GP n in `'draft'` with every pilot's pick (`isDraftComplete`). Deletes every match of GP n left by an interrupted start (batches of 19: the rules let organizers change only the result fields of a match); writes round 1 (`pairRound`, random) as `matches/g{n}-r1-{table}` = `{gp, round, table, p1, p2, d1, d2 (from the picks), g1:null, g2:null, status:'pending', reports:{}, adminResult:null, forfeit:null, confirmedAt:null, updatedAt:null, updatedBy:null}` in batches of 4 writes (`MATCH_BATCH`: the rules check every match create and limit the expressions per request); then update `gps/{n}` `{status:'racing', pilots: draftOrder, deckByPilot: deckByPilotFromPicks(picks), byes ({'1': pid} with a bye, else {}), absent:[], startedAt:SERVER_TIME}`. Re-running after an interruption is safe |
| `pairNextRound(lid, n, { redo })` → `{ round, matches, bye, rematches }` | admin | GP n `racing`, fewer rounds paired than `settings.roundsPerGp` (`roundsPaired`), every match of the GP with its final result (else `failed-precondition` with `err.unfinished`, as `completeGp`), at least 2 pilots not absent. `redo`: pairs the last round again while none of its matches has a result, a report or a forfeit (its matches deleted first, its bye removed). Writes the matches of the round as `startRace` does (batches of 4), then update `gps/{n}.byes` |
| `reportResult(lid, matchId, { g1, g2 }, { asPid })` → match | a player of the match (`asPid` = myPid) or admin (`asPid` = any player of the match) | **transaction**: read the match and `gps/{gp}` (must be `racing`); a forfeited match → `failed-precondition` «Questa partita è stata decisa a tavolino: …»; `applyReport`; update the match fields `reports, g1, g2, status, confirmedAt, updatedAt, updatedBy` only |
| `adminSetResult(lid, matchId, { g1, g2 })` → match | admin | **transaction** (GP racing): `adminSetResult`; update `g1, g2, status, adminResult, forfeit (null), confirmedAt, updatedAt, updatedBy` |
| `setForfeit(lid, matchId, pids)` → match | admin | `pids` = 1 or 2 absent players of the match (an array or one pid). **transaction** (GP racing): `applyForfeit`; update the same result fields |
| `markAbsent(lid, n, pid)` → updated matches (`[]` when nothing changed) | admin | reads the ids of pid's matches in GP n, then **transaction**: read `gps/{n}` (`racing`, pid in `gp.pilots`) and those matches; every `pending` match becomes a forfeit of pid, a match forfeited by the opponent only becomes a double forfeit, played matches (confirmed, reported, disputed) stay; update the result fields of each changed match and `gps/{n}.absent` (+ pid) |
| `markPresent(lid, n, pid)` | admin | GP n `racing`: update `gps/{n}.absent` without pid (the forfeits stay) |
| `clearResult(lid, matchId)` → match | admin | **transaction** (GP racing): `clearResult`; update the result fields and `reports:{}` |
| `addPenalty(lid, n, { pid, reason })`, `removePenalty(lid, n, pid)` → penalties | admin | reason 1..300 chars, an existing participant, one penalty per participant per GP. **transaction**: update `gps/{n}.penalties` (entries `{pid, reason, by, at}`, `at` from `now()`: no sentinel inside arrays); allowed in any phase, also after completion |
| `completeGp(lid, n)` → final | admin | GP n `racing` and `n === currentGp`; its matches (between the GP's pilots) must exist and all have a confirmed result or a forfeit, else `failed-precondition` listing the matches still to play, to confirm and disputed («Anna–Bruno al turno 2», singular/plural) with `err.unfinished = { pending, reported, disputed }` (match ids). `final` = `computeGpResults` (`onlyConfirmed: true`, the league's decks) without `complete/counted/total`. **batch**: update `gps/{n}` `{status:'completed', final, completedAt:SERVER_TIME}`; if `n < gpCount`: set `gps/{n+1}` = `newGpDoc(n+1)` unless it exists, update league `{currentGp: n+1}`; else update league `{status:'finished'}` |
| `reopenGp(lid, n)` | admin | only the last completed GP while the next one is still in `development` (the last GP: while the league is finished): **batch** update `gps/{n}` `{status:'racing', final:null, completedAt:null}`, league `{currentGp:n, status:'active'}` |
| `deleteLeague(lid)` | owner | deletes matches, decklists (ids from `deck.submissions`, plus `{deckId}_{n}` for every GP n of the season: a version written without its receipt outside the app; deleting a missing one is a no-op), gps, decks, participants, joinRequests, `private/invite` in batches of 19 (`RULE_CHECKED_BATCH`: every rule-checked delete reads the league, at most 20 reads per batch), then the league document on its own; removes lid from own `users/{uid}.leagues` |
| `watchLeague(lid, cb)` → unsubscribe | anyone | — merges listeners on the league doc, participants, decks, gps and matches into `cb({ league, participants, decks, gps, matches })` (settings normalized, gps sorted by number), delivered once all five have reported and coalesced to one call per microtask; `league === null` → `cb(null)`; the first error stops every listener and gives `cb(null, error)` once |

`js/store/demo-seed.js`: `seedDemoLeague({ api, auth, pool, stage: 'start' | 'midseason' })` (also the positional
form `seedDemoLeague(api, auth, { pool, stage })`) reuses or creates the demo users `DEMO_PLAYERS` (Anna, Bruno,
Carla, Dario — `DEMO_CONSTRUCTORS`, two decks each — and Elena, Fabio as pilots only: six pilots). The organizer is
the signed-in user (also a player when they are one of the six) or Anna. Every constructor saves two legal decks
(`buildDemoDecklists(pool, settings)`: 8 decks of `DEMO_COLOR_PAIRS` / `DEMO_DECK_NAMES`, 2 colours, 17 basics +
commons/uncommons of those colours, ≤ 4 copies, deterministic from the pool) and their GP 1 lists; the lists are
revealed and GP 1 stays in development. `'midseason'` also plays GP 1: the draft, its Swiss rounds (the stronger
player of `DEMO_STRENGTH` wins, alternately 2-0 and 2-1; the last-round match of `DEMO_ABSENT` is a forfeit),
reported and confirmed by both players, and completes it, so GP 2 is in development. The originally signed-in user
is signed in again at the end.
Returns lid.

## 7. Firestore security rules (`firestore.rules`) — requirements

`rules_version = '2'`. Must allow exactly the writes of §6 and nothing broader for non-admins. Organizers are trusted
with their league: their writes are checked for the fields api.js writes, their types and the immutable fields, not
for the tournament phases (api.js checks those). The exception is what a tab still running the first version of the
app (round robin, no forfeits) could write: it creates no GP or match of the old shape, a match write that keeps a
forfeit must record it, and a GP's `final` must have the shape `completeGp` writes. Players are held to the
rulebook, their own pick in the draft included.
- `users/{uid}`: read/write only by that uid (`displayName` string, `leagues` list).
- `leagues/{lid}`: public get. Create only as `createLeague` writes it: exactly its fields, `ownerUid == auth.uid`,
  `adminUids == [auth.uid]`, `createdAt == request.time`, `currentGp == 1`, `status == 'active'`,
  `registrationOpen == true`. Update by admins, changing only `name, registrationOpen, settings, adminUids,
  currentGp, status` (`isLeagueUpdate`); `adminUids` changed only by the owner and must still contain the owner.
  Delete by owner.
  Settings: `gpCount` and `decksPerConstructor` integers ≥ 1, `matchPoints` (when present) a list of 4, `roundsPerGp`
  (when present) an integer ≥ 1; settings of the first version (no `matchPoints` or `roundsPerGp`, `pointsByPilots`)
  still pass, so other league fields can be updated.
- Sub-collection writes by admins use `getAfter(league)` for the admin check so they also work inside the
  `createLeague` batch; reads and deletes use `get(league)`.
- `private/invite`: admins only (`{ code }`, `^[A-Z0-9]{6,32}$`). `joinRequests/{uid}`: create/update by that uid
  (`{ code, at == request.time }`) while registrations are open, read by that uid or admins, listed and deleted by
  admins.
- `participants/{pid}`: public read. Create exactly as written by the API (`joinedAt == request.time`, constructors
  from GP 1): a managed `m_…` participant or the user's own pid by admins, or the user's own pid by **self-join**
  (`isSelfJoin`): league active with `registrationOpen`, `getAfter(joinRequests/{pid}).code ==
  get(private/invite).code`, `joinedGp` = the current GP while in `development` (else the next one, within the
  season), the constructor role only before the current GP is revealed. Update by admins (`displayName,
  isConstructor, active, joinedGp`), or by the participant changing only `displayName`. Delete by admins.
- `decks/{deckId}`: public read, so a deck holds nothing that reveals a hidden list (no Moxfield link): exactly
  `ownerId, slot, name, active, submissions, createdAt`. Create (`isNewDeck`): by admins, or by a constructor for
  `deckId == auth.uid + '_' + slot` while the GP 1 lists are not revealed. Update by admins (`name`, `active`,
  `submissions`), or by the owner either renaming (`name` only, unchanged once GP 1 is revealed) or adding the receipt of
  the current GP (`isOwnSubmission`: only `submissions.{currentGp}`, the owner's participant not withdrawn (`active`
  true or missing), league active, the GP accepts lists, for GP > 1 the deck already has a version of another GP,
  entry `{fingerprint, at == request.time, changes, mainCount, sideCount, by == auth.uid}` whose fingerprint is the
  one of the decklist written by the same batch). Delete by admins.
- `decklists/{listId}`: **get** if `submittedBy == auth.uid` or `ownerId == auth.uid` or the list's GP is revealed
  (`revealAt != null && request.time >= revealAt`, read via `get(gps/{gp})`); a missing list reads as null; **list**
  denied. The Moxfield link and the fingerprint salt live here, so they are hidden exactly like the list.
  Create/update by admins (any time) or by the deck owner when `listId == deckId + '_' + gp`, the deck's
  `ownerId == auth.uid`, the owner's participant not withdrawn (`get('active', true) == true`: the decks of a
  constructor who withdrew stay in the draft with the last list delivered, REGOLAMENTO «Ritiri»; organizers can
  still deliver),
  `gp == league.currentGp`, that GP is in `development` and not yet revealed, and for gp > 1 the deck has a version
  of an earlier GP. Fields exactly `deckId, ownerId, gp, main, side, raw,
  moxfieldUrl ('' or https://moxfield.com/decks/<id>), salt (32 lower-case hex), fingerprint (64 hex),
  submittedBy (== auth.uid), submittedAt (== request.time)`. Delete by admins.
- `gps/{n}`: public read. Create by admins as `newGpDoc` writes it (exactly its fields, `status 'development'`,
  `revealAt` and `final` null, every list and map empty). Update by admins (`isAdminGpUpdate`): `number` unchanged,
  status `development`, `draft`, `racing` or `completed`, `revealAt` a Timestamp or null, `final` null or the
  results of `completeGp` (`final.pilots` a list: the first version's `{ pointsTable, rows }` is refused, so the
  updates that keep it on a GP that version completed are refused too, while `reopenGp`, which clears it, passes).
  No exact set of fields: the GP 1 of a first-version league keeps its `tiebreaks`. Or by the pilot on turn, for
  their own pick (`isOwnPick`): the GP in `draft`, only `picks` and `pickedDeckIds` change, exactly one pick
  `{pid, deckId, at, by}` appended (`pid` and `by` == auth.uid, `at` a number) and its deck appended to
  `pickedDeckIds`, `draftOrder[picks.size()] == auth.uid`, the deck in `draftDecks` and not in `pickedDeckIds`, and
  not in `driven[auth.uid]` unless every free deck is. The pick reads no other document: startDraft copies the decks
  in the draft and the decks each pilot drove into the GP. Delete by admins.
- `matches/{mid}`: public read. Create by admins exactly as a round is written (`mid == 'g' + gp + '-r' + round
  + '-' + table`, `p1 != p2`, `d1`/`d2` strings, no result, `status 'pending'`, empty `reports`, `adminResult` and
  `forfeit` null). Update by admins changing only `g1, g2, status, reports, adminResult, forfeit, confirmedAt,
  updatedAt, updatedBy` (`forfeit` null or 1–2 players of that match; a write that keeps an existing forfeit must
  have `status == 'confirmed'` and `adminResult` null or with `adminResult.forfeit == forfeit`, as `setForfeit` and
  `markAbsent` write it; `adminSetResult` and `clearResult` set `forfeit` to null, while the previous app's versions
  leave it in place and are refused), or by `p1`/`p2` (`isOwnReport`) while their GP
  is `racing` and the match has **no forfeit**: only `reports, g1, g2, status, confirmedAt, updatedAt, updatedBy`
  change (never `forfeit`), only their own key inside `reports` (`{g1, g2, at, by == auth.uid}` with a valid
  score), and the result follows from the reports exactly as `applyReport` computes it. Delete by admins.
- Everything else denied. Keep each request within Firestore's limits (10 document accesses per write, 20 per
  batch or transaction, 1,000 expressions): every organizer write reads the league, so organizer batches stay within
  20 writes (startRace and pairNextRound: stale-match deletes in batches of 19, match creates in batches of 4, then
  the GP; deleteLeague: batches of 19 deletes). The owner's list and its receipt each also read the owner's
  participant (saveDecklist: 8 accesses counted per write, 5 distinct). A pilot's pick reads no document.
- **Deployment order** (docs/SETUP.md): publish the rules first, then the app. With these rules the first version
  of the app keeps working for registrations, participants, decks, lists, GP schedules and league updates; its
  `createLeague` (GP 1 in the old shape), its players' picks, its matches (old shape), its result and clear on a
  forfeited match (the forfeit left in place) and its `completeGp` (results in the old shape) are refused. The rules
  also refuse the lists that a withdrawn constructor (`active: false`) delivers for their own decks; an organizer
  can still deliver them.

**Checking the rules** — `bash scripts/test-rules.sh` (no Node.js, no Firebase emulator) generates
`tests/rules/rules-text.js` from `firestore.rules` (git-ignored) and runs `tests/rules/check.html` in headless Edge:
- `tests/rules/engine.js` parses and evaluates the rules after the documented semantics (error absorption by
  `&&`/`||`, `get`/`getAfter`/`exists` before and after the request, `request.time`, map diffs, regex `matches`...)
  and checks names, arity, `let` and parameter counts and recursion; it is a faithful model, not Google's engine.
- `tests/rules/store.js` is a DocStore that evaluates every read and every request (all the writes of a batch or
  transaction together, with `getAfter`) before the demo store applies it, keeping Firestore types (Timestamps
  for `SERVER_TIME` and `timestamp()`), and logs each committed request with its summed expressions and accesses.
- `tests/rules/check.js` drives the real `api.js` (`mode: 'firebase'`) through it: whole seasons (drafts with the
  pilots' own picks, Swiss rounds, reports, forfeits, absences, penalties, reopening), every method of §6 (each
  legitimate write must pass), a league created by the first version from GP 1 on (league 3), the previous app's
  registrations and lists, an organizer still delivering a withdrawn constructor's list; **DENY** checks (direct
  SDK-style writes and reads by players, outsiders and organizers that the rules must refuse: hidden lists, links
  and salts, receipts, late decks, picks out of turn, for someone else, of a deck taken or already driven, two at
  once, GPs and matches of the first version's shape, its results and clears that keep a forfeit and its
  completeGp, a withdrawn constructor's lists, reports on forfeits, roles...); **API refuses** checks (api.js must
  refuse before the rules); the batch shapes of startRace (also after an interrupted start), pairNextRound and
  deleteLeague; `revealAt` written as the request time; Firestore's limits (≤ 10 document accesses per operation,
  ≤ 20 per request counted per write, at most 750 estimated expressions per request against Firestore's 1,000,
  call depth ≤ 20); every allow statement used at least once; statistics per kind of request (the heaviest: a
  batch of 4 match creates).
- Mutation testing: `bash scripts/test-rules.sh mutations` (or `mutation=N`) weakens one guard of the rules at a
  time (`MUTATIONS` in `check.js`) and every mutation must make the check fail. A guard that no request can
  reach alone (the receipt's `hasEarlierVersion` and not-withdrawn checks, already enforced by the list written in
  the same batch) is mutated together with its twin.

Run the check and the mutations after every change to `firestore.rules` or to the writes of `api.js`, and add a
DENY check plus a mutation for every new guard.

## 8. UI

Mobile-first (players report results from their phones; every page works at 375 px), light/dark via
`prefers-color-scheme`, F1-inspired identity (carbon top bar, racing red accent `--accent`, Titillium Web display
font, checkered motifs, team colours per participant). Hash routes (Italian slugs), wired in `js/ui/app.js`:

| Route | View (module → export) |
|---|---|
| `#/` | `views/home.js → HomeView` — landing (signed out) or "I miei campionati" (signed in), demo league seeding in demo mode |
| `#/accedi?next=…` | `views/home.js → SignInView({ next })` — Google / e-mail link, or demo user picker |
| `#/nuovo` | `views/home.js → CreateLeagueView` (wrapped in `RequireSignIn`; settings with «Punti per match») |
| `#/regolamento`, `#/l/:lid/regolamento` | `views/rules.js → RulesView({ league? })` — renders `docs/REGOLAMENTO.md` (`parseMarkdown`) + the league's settings |
| `#/l/:lid/entra/:code` | `views/home.js → JoinView({ lid, code })` (no role is preselected: «Pilota e costruttore» or «Solo pilota» must be chosen; only «Solo pilota» is offered once the GP 1 lists are public, as `api.joinLeague` stores it; if the publication time passes while the form is open, the welcome toast says the join is pilot-only) |
| `#/l/:lid` | `views/overview.js → OverviewView` — next action (a withdrawn non-organizer gets «Hai lasciato il campionato»), for organizers what the GP 1 publication closes and the constructors still missing decks (`gp1RevealLocks`), current GP, standings preview, season timeline, participants |
| `#/l/:lid/gp/:n` | `views/gp.js → GpView({ gpNumber })` — see below |
| `#/l/:lid/mazzi`, `#/l/:lid/mazzi/:deckId` | `views/decks.js → DecksView` (`?owner=<pid>`: an organizer manages that participant's decks: a managed participant, or a constructor with an own account, e.g. to create late decks; the card comes first and scrolls into view; a withdrawn non-organizer sees their own decks read-only, with `withdrawnListsReason`), `DeckView({ deckId, query })` (`?v=<gp>`: the list in force for that GP) — versions, changes, «Chi l’ha guidato», results |
| `#/l/:lid/classifiche` | `views/standings.js → StandingsView` — drivers, constructors (per-GP points of each deck), decks (points, match wins and losses, the decks of the other scuderie met; «non scelto» in a GP nobody picked it in), tiebreaks |
| `#/l/:lid/gestione` | `views/admin.js → AdminView` (admins only) — invite, participants (icon-only row buttons «Gestisci i suoi mazzi» for a managed constructor and «Crea i suoi mazzi» for a constructor with an own account who misses decks: both open `mazzi?owner=<pid>`; «Aggiungi un partecipante gestito» preselects no role until the GP 1 lists are public, then offers only «Solo pilota»), GP shortcuts, settings (with «Turni per GP (svizzera)»), danger zone |

Views under `/l/:lid` are rendered inside `LeagueShell` (`app.js`), which provides the derived league context (derived
with the current time on every snapshot and on a 15-second tick) and
the tabs Panoramica · GP n · Mazzi · Classifiche · Regolamento · Gestione (admins).

- **GP page** (`gp.js`, `gp-draft.js`, `gp-race.js`, `gp-admin.js`): header with the phase stepper (`gpSteps(n)`:
  Consegna/Sviluppo → Draft → Gara → Punti). Development: publication of the lists, list status of every deck (in
  GP 1 also the slots still «da creare», linked, for organizers, to that constructor's decks on Mazzi
  (`mazzi?owner=<pid>`; their own slots link to «I miei mazzi»)). Draft (`DraftSection`): the dice rolls, the pick
  order with every pick, «Tocca a te!» with the decks the pilot may pick («Scegli il mazzo»; `draftableDecks` says
  why the others are not available), the decks already picked and, once everybody picked, the decks in the race and
  those nobody picked («Non scelti: non fanno punti in questo GP»). Racing: the pilot's own rounds (`MyRaceCard`:
  opponent and both decks, byes, absences), the rounds with report/confirm from the phone (`PlayerReport`) and, for
  organizers, «Gestisci» per match (result, forfeit «Assente X / Assenti entrambi», cancel), the live evening table
  (`computeGpResults`, provisional) with the teams, pilots and decks. Completed: winners, the frozen results of
  pilots, decks and teams, penalties. Organizer panel (`AdminPanel`): dates and list publication (development);
  «Avvia il draft» with the pilots present and the order (Tiro di dado, Classifica or Ordine manuale) and, while
  nobody has picked, «Rifai l’ordine di scelta»; a pick for the pilot on turn, «Annulla l’ultima scelta» and, once
  everybody picked, «Avvia la gara» (draft); «Genera il turno N» once the previous round is over, «Rifai gli
  accoppiamenti del turno N» while its matches are untouched, «Segna assente» / «Segna presente» per pilot and
  «Concludi il GP» (racing; a warning when fewer rounds than `roundsPerGp` were played); penalties (racing,
  completed) and «Riapri il GP» (completed). The «Pubblica le liste adesso» and past-time save dialogs of GP 1 say
  what the publication closes and which constructors still miss decks (`gp1RevealLocks`). From GP 2, three things
  recall the 24-hour rule: a date without a publication time, a publication less than 24 hours before the GP, and
  a draft start with the lists not public yet. «Mazzi senza lista» says who delivers the missing lists: the
  constructor (GP 1 before the publication, own account, not withdrawn) or an organizer; a deck without a list
  stays out of the draft. The phase sections and the organizer panel each have their own `Boundary`, keyed by GP
  number and status, so a render error replaces only that part.

### UI kit reference (use these instead of re-inventing)

- `js/ui/preact.js`: `html, render, useState, useEffect, useMemo, useRef, useCallback, useContext, …` (no Fragment:
  templates may return several roots). Attributes: `class`, `onClick`, `onInput`, `value`, `checked`, `disabled`.
- `js/ui/hooks.js`:
  `useStore() → { mode, db, auth, api }` · `useUser() → { user, ready }` · `useLeague() → ctx` ·
  `useAuthState(auth)` · `useRoute() → { path, query, hash }` · `href('l', lid, 'gp', 2, { query })` ·
  `navigate(hash, { replace })` · `useLeagueData(lid) → { data, error, loading }` (`api.watchLeague`) ·
  `useNow(ms)` · `useAsync(fn, deps) → { value, error, loading, reload }` · `usePool(sets) → { pool, error, loading }` ·
  `useAction() → [run, busy]` where `run(() => api.x(...), { success: 'Fatto!' })` toasts API errors ·
  `useEffectiveLists(decks, gpNumber) → { lists: { [deckId]: { version, list } | { hidden: true, version } |
  { error, version } | null }, loading, error, reload }` (cached per viewer uid; hidden entries are retried for a few
  minutes after the reveal and failed entries on the 15 s tick: treat `{ error }` as "not loaded", never as "no list") ·
  `useEffectiveList(deck, gpNumber) → { entry, loading, error, reload }` · `useGpLists(decks, gpNumber) → { pool,
  lists, loading, reload, listOf(deckId), colorsOf(deckId) }` · `scrollToId(id, block)` · `listColors(list, pool) → 'WU'`.
- `ctx` (`js/ui/derive.js → deriveLeague(data, user, now)`): `lid, league, settings, now, participants (join order),
  participantsById, colorById, constructors, uid, me, myPid, isAdmin, isOwner, isMember, decks, decksById,
  decksByOwner, myDecks, gps, gpByNumber, currentGp, matches, matchesByGp, season (computeSeasonStandings),
  seasonError, nameOf(pid), deckName(deckId), ownerOfDeck(deckId), hasList(deckId, gpNumber), isRevealed(gp),
  pilotsOf(n), deckByPilotOf(n), deckOf(n, pid), pilotOfDeck(n, deckId)` (the last four: the GP's frozen `pilots`
  and `deckByPilot` once it races, the draft order and the picks during the draft). Also exported: `TEAM_COLORS`,
  `listProgress(ctx, n) → { first, done, expected }` (the one count of delivered (GP 1) / updated (GP 2+, 0-change
  versions excluded) lists that every page shows), `incompleteTeams(ctx) → [{ pid, decks }]` (the active
  constructors with fewer than `decksPerConstructor` decks in the race), `gp1RevealLocks(ctx) → { revealAt,
  revealed, incomplete, missing, text } | null` (while GP 1 is in development in an active league: what the
  publication of the GP 1 lists closes, with the constructors still missing decks), `gpRounds(ctx, n) → [{ round,
  matches, byes }]` (the Swiss rounds paired so far, from the match documents and `gp.byes`), `pilotRounds(ctx, n,
  pid) → [{ round, match, opponent, deckId, oppDeckId, bye }]`.
- `js/ui/components.js`: `Button({ variant: primary|secondary|ghost|danger|ok, size: sm|lg, icon, loading, href, block })`,
  `Card({ title, icon, actions, footer, tone: accent|highlight|flat })`, `PageHead`, `Badge({ tone, icon, title })`,
  `Alert({ tone: info|ok|warn|danger, title, icon, actions })`, `Spinner`, `Loading`, `EmptyState({ icon, title, action })`,
  `ErrorBox({ error, title, retry })`, `Boundary({ title })` (error boundary: a render error in its children shows
  an `ErrorBox` with «Riprova» in their place; give it a `key` that changes with what it shows; used per route in
  `app.js` and around the phase sections and the organizer panel of the GP page),
  `Field({ label, hint, error, id })` + `useFieldId()`, `Checkbox`,
  `Segmented({ value, options, onChange, label })`, `toast(msg, { tone, timeout })`, `dismissToast(id)`,
  `confirmDialog({ title, message, confirmLabel, cancelLabel, danger }) → Promise<boolean>` (autofocus on the cancel
  button when `danger`, otherwise on the confirm button),
  `promptDialog({ title, message, label, initial, placeholder, validate, multiline }) → Promise<string|null>`,
  `Modal({ title, onClose, footer, wide })` (focuses the first `[autofocus]`, else the enabled footer `.btn-primary`,
  else the dialog; traps Tab in the topmost modal; Escape closes only the topmost; focus returns to the opener on
  close), `OverlayHost`, `CopyButton`, `CopyField`, `copyToClipboard`, `Countdown({ to })`, `Avatar`,
  `Position({ n, tied })`, `ColorPips({ colors })`, `ManaCost({ cost })`, `Stepper({ steps: [{ key, label }], current,
  completed })`, `Stat({ label, value, hint })`, `Fingerprint({ value })`.
- `js/ui/chips.js`: `PlayerChip({ pid, avatar, showMe, showRole })` (`showRole={false}` hides the «solo pilota» badge,
  e.g. on the sides of a match), `DeckChip({ deckId, colors, showOwner, link })`, `GpStatusBadge({ status, number })`
  (pass the GP number: development of GP 1 reads «Consegna», later GPs «Sviluppo»; then «Draft», «Gara»,
  «Concluso»; an unknown status shows as it is), `MatchStatusBadge({ status, forfeit })` (`forfeit`
  → «A tavolino»). Phase steppers use `gpSteps(n)` / `GP_STEPS` from `js/views/overview.js`.
- `js/ui/decklist-view.js`: `DecklistView({ list, pool, wide, added, removed, showSide })`, `ManaCurve`, `DeckSummary`,
  `CopyListButton({ list, label })`, `DiffView({ diff, max })`, `CardPreviewLayer`, helpers `groupEntries`,
  `manaCurve`, `deckStats` (they, `CopyListButton` and `hooks.listColors` skip malformed entries with `cardEntries`
  from `js/logic/decklist.js`).
- `js/ui/format.js`: `formatDateTime, formatDate, formatTime, formatRelative, formatDuration, ordinal, plural,
  scoreText, signed (game difference "+3", "−2"), MATCH_RESULTS (['2-0', '2-1', '1-2', '0-2']), matchPointsText
  (settings.matchPoints → "2-0: 3 · 2-1: 2 · 1-2: 1 · 0-2: 0"), toLocalInputValue, fromLocalInputValue, initials,
  joinNames`.
- Shared view helpers: `views/admin.js → MatchPointsFields({ values, onChange, disabled, error })` and
  `parseMatchPoints(values)` (also used by the create-league form); `views/deck-editor.js → DeckEditor`,
  `lateDeckReason(ctx, deck)` (why a non-organizer can no longer deliver a deck slot: a new deck once the GP 1 lists
  are public, a deck without a list of an earlier GP from GP 2), `analyzeDecklist`, `moxfieldLinkOf`;
  `views/gp-draft.js → DiceRolls, PickOrder, DraftSection`; `views/gp-race.js → gpResults(ctx, gp, onlyConfirmed),
  RaceSection, CompletedSection`; `views/gp-admin.js → AdminPanel`; `views/overview.js → ChampionsBanner`.
- `js/ui/icons.js`: `Icon({ name, size, title })`; names: flag, trophy, cards, users, user-plus, sliders, clock,
  hourglass, check, check-circle, x, alert, info, external, link, copy, eye, eye-off, chevron-*, swap, plus, minus,
  edit, trash, logout, login, crown, lock, unlock, calendar, dice, book, home, gauge, star, refresh, mail, shield, menu,
  upload, undo, play, swords, fingerprint, hash, google.
- CSS (`css/style.css`): layout `stack, stack-sm, row, row-between, grid-2, grid-3, grid-4, grid-auto, span-2`; text
  `muted, small, tiny, mono, num, strong, display, nowrap, center, right, mb-0`; `table-wrap > table.table`
  (`tr.is-me`, `tr.is-leader`, `.points`, `table-compact`); forms `input, select, textarea, check, segmented, field,
  field-label, field-hint, field-error`; `hero`, `trophy-banner`, `checkered-strip`, `stat`, `num-badge`,
  `deck-card` (set `--team`), `decklist`, `match` (`match-side`, `match-score`, `.vs`, `is-mine`, `winner`),
  `score-picker` (`score-picker-3` for three buttons), draft `pick-order`, `pick-slot`, `pick-num`, `dice`,
  `fingerprint`,
  `timeline/timeline-item/timeline-gp`, `stepper`, `prose`, `hide-sm/show-sm`.
