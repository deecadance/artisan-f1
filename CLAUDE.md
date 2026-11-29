# Campionato Artisan F1 — tournament web app

Static SPA (GitHub Pages) + Firebase (Firestore/Auth) for the user's MTG "Artisan F1" league: every participant is
pilot and constructor, two championships (drivers / constructors), 4 Grand Prix, round robin, points 10-6-3-1.

- Spec: `docs/ARCHITECTURE.md` (binding module APIs, data model, Firestore writes and rules).
- Rules: `docs/REGOLAMENTO.md` (source of truth for tournament logic, incl. "Interpretazioni adottate dall'app").
- UI copy is **Italian only**; code and comments in English.

## Commands (no Node.js/npm/Python on this machine — don't add a build step)
- Tests: `bash scripts/test.sh` or `bash scripts/test.sh <filter>` (headless Edge runs `tests/run.html`).
  New test files must be added to `tests/index.js` (static imports only; no dynamic `import()`/`fetch` in tests).
- Security rules check: `bash scripts/test-rules.sh` (headless Edge runs `tests/rules/check.html`: the real api.js
  flows against `firestore.rules`, attacks that must be denied, Firestore's per-request limits). Run it, and
  `bash scripts/test-rules.sh mutations` (each weakened guard must make it fail), after changing `firestore.rules`
  or the writes of `js/store/api.js`; `mutation=N` runs one. Not part of `tests/index.js`.
- Local server: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/serve.ps1` → http://localhost:8080
  (demo mode works without Firebase; `?demo=1` forces it).
- Rebuild the card pool: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-cardpool.ps1`.

## Conventions
- Plain ES modules, Preact+htm from `js/ui/preact.js`, Firebase 13.3.0 from gstatic (Firebase mode only).
- `js/logic/*` is pure (no DOM/network/clock/randomness without parameters) and fully unit-tested.
- Domain writes go through `js/store/api.js`; keep `firestore.rules` in sync with them.
