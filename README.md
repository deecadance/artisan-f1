# Campionato Artisan F1

A small web app to run the **Campionato Artisan F1**, a Magic: The Gathering league played like Formula 1: the
**costruttori** each build the decks of their *scuderia*, and the **piloti** (the constructors plus pilot-only
players) draft a deck at every Grand Prix and race it in Swiss rounds, with a drivers' and a constructors'
championship. Any number of scuderie and pilots, as long as there are at least as many decks as pilots. The
interface is in Italian; the full rulebook is in [`docs/REGOLAMENTO.md`](docs/REGOLAMENTO.md).

- **Static site on GitHub Pages**, shared data in **Firebase** (Firestore + Auth, free plan) — no server to run.
- **Demo mode** without any setup: everything works in one browser with fake users (handy to try it out).

## What it does

| Rulebook | In the app |
|---|---|
| Scuderie and pilots | The organizer creates a championship and shares an invite link; people sign in with Google or an e-mail link and join as *pilota e costruttore* (a scuderia's owner) or *solo pilota*. Organizer-managed players (no account) are supported. Nobody becomes a constructor after the GP 1 lists are published. |
| Two decks per constructor, Artisan on DSK/DFT/EOE | Each constructor submits name + decklist (pasted from Endstep or Moxfield) + an optional Moxfield link, which is published together with the list. Lists are checked automatically: ≥ 60 main, ≤ 15 side, max 4 copies (basics excluded), only commons/uncommons of the main sets (568-card pool from Scryfall). After the GP 1 lists are published only the organizer can deliver a deck's first list. |
| Lists published all together | Lists and their Moxfield links stay hidden (enforced by Firestore rules) until the publication time set by the organizer; meanwhile everyone sees a salted SHA-256 fingerprint proving each list was submitted and not changed, which anyone can check once the lists are public. |
| Development between GPs | Up to 5 changes per deck, counted on the 75 (main↔side moves are free), name locked, changes don't carry over. |
| Draft at every GP | The organizer opens the draft with the pilots present: GP 1 in d20 order (rolled by the app), later GPs from the last in the standings. Each pilot picks from the phone, in turn, a deck they never drove in an earlier GP (if every free deck is one they drove, any of them); the organizer can pick for anyone. Only decks with a list for the GP enter the draft; the lists become public when it starts. |
| Swiss GP evenings | A fixed number of rounds per GP (set by the organizer, three by default): round 1 random, then by points that evening, avoiding rematches; with an odd number of pilots one rests each round (a 2-0 win). The organizer pairs each round once the previous one is over. Best-of-three results reported from the phone and confirmed by the opponent; disagreements are settled by an organizer. |
| Absences | Pilots not there skip the draft. A pilot who leaves is marked absent: their open matches become 0-2 forfeits (if both pilots are gone, both lose) and they are left out of the next rounds. A single match can also be forfeited. |
| Points & tiebreakers | Match points 3-2-1-0 for 2-0, 2-1, 1-2, 0-2, summed over the season: drivers score their own matches, constructors the matches of their decks, whoever drove them; a deck nobody picked scores nothing. GP winners (pilot and scuderia) by points, then game difference that evening. Season ties: GP wins → match wins → game difference → shared position. Fair-play penalties. Champions declared after the last GP. |

## Try it

Locally (Windows, no Node.js needed):

```bash
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/serve.ps1
```

Open <http://localhost:8080>: without a Firebase config the app starts in demo mode. Create demo users from the
user menu (one per browser tab) to play every role.

## Put it online

Follow [`docs/SETUP.md`](docs/SETUP.md): push to GitHub, enable Pages, create a free Firebase project, publish
[`firestore.rules`](firestore.rules), paste the web config into [`js/config.js`](js/config.js).

## Development

- No build step: plain ES modules, [Preact](https://preactjs.com) + [htm](https://github.com/developit/htm) from a CDN.
- `js/logic/` — pure tournament logic (decklist parsing, legality, changes, draft, Swiss pairings, match points and
  standings), fully unit-tested; `js/store/` — storage adapters (Firebase / local demo) and the domain API; `js/ui/`, `js/views/` — UI.
- Tests: `bash scripts/test.sh` (headless Edge) or open `tests/run.html` through the local server.
- Security rules: `bash scripts/test-rules.sh` runs the real domain API against [`firestore.rules`](firestore.rules)
  (evaluated in the browser, no Firebase emulator), with attacks that must be denied and Firestore's per-request
  limits; `bash scripts/test-rules.sh mutations` checks that weakening any guard of the rules makes it fail.
- Architecture and data model: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

Card data and images © [Scryfall](https://scryfall.com). Magic: The Gathering is © Wizards of the Coast; this is an
unofficial fan project, not affiliated with or endorsed by Wizards of the Coast, Moxfield or Endstep.
