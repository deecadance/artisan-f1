# Campionato Artisan F1

A small web app to run the **Campionato Artisan F1**, a Magic: The Gathering league where every participant is both
**pilota** (plays matches) and **costruttore** (builds two decks), with a drivers' and a constructors' championship
like Formula 1. The interface is in Italian; the full rulebook is in [`docs/REGOLAMENTO.md`](docs/REGOLAMENTO.md).

- **Static site on GitHub Pages**, shared data in **Firebase** (Firestore + Auth, free plan) — no server to run.
- **Demo mode** without any setup: everything works in one browser with fake users (handy to try it out).

## What it does

| Rulebook | In the app |
|---|---|
| Invite the players | The organizer creates a championship and shares an invite link; people sign in with Google or an e-mail link. "Solo pilota" participants and organizer-managed players are supported. |
| Two decks per constructor, Artisan on DSK/DFT/EOE | Each constructor submits name + decklist (pasted from Endstep or Moxfield) + an optional Moxfield link, which is published together with the list. Lists are checked automatically: ≥ 60 main, ≤ 15 side, max 4 copies (basics excluded), only commons/uncommons of the main sets (568-card pool from Scryfall). After the GP 1 lists are published, only the organizer can add a deck. |
| Lists published all together | Lists and their Moxfield links stay hidden (enforced by Firestore rules) until the publication time set by the organizer; meanwhile everyone sees a salted SHA-256 fingerprint proving each list was submitted and not changed, which anyone can check once the lists are public. |
| Development between GPs | Up to 5 changes per deck, counted on the 75 (main↔side moves are free), name locked, changes don't carry over. |
| Draft | GP 1: d20 dice order. Later GPs: reversed drivers' standings (ties → worse last-GP placement first). Live picking from the phone; the deck played in the previous GP is blocked. |
| Round robin | Pairings exactly as in the rulebook tables (4 players, or 5 with a bye), best-of-three results reported by players and confirmed by the opponent. |
| Points & tiebreakers | 10-6-3-1 (10-6-3-1-0 with five), match wins → head-to-head → game difference → sudden-death game; season ties by GP wins, second places, last GP. Fair-play penalties. Champions declared after GP 4. |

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
- `js/logic/` — pure tournament logic (decklist parsing, legality, changes, schedule, standings, draft, season), fully
  unit-tested; `js/store/` — storage adapters (Firebase / local demo) and the domain API; `js/ui/`, `js/views/` — UI.
- Tests: `bash scripts/test.sh` (headless Edge) or open `tests/run.html` through the local server.
- Security rules: `bash scripts/test-rules.sh` runs the real domain API against [`firestore.rules`](firestore.rules)
  (evaluated in the browser, no Firebase emulator), with attacks that must be denied and Firestore's per-request
  limits; `bash scripts/test-rules.sh mutations` checks that weakening any guard of the rules makes it fail.
- Architecture and data model: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

Card data and images © [Scryfall](https://scryfall.com). Magic: The Gathering is © Wizards of the Coast; this is an
unofficial fan project, not affiliated with or endorsed by Wizards of the Coast, Moxfield or Endstep.
