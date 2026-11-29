# Setup guide: GitHub Pages + Firebase

About 15 minutes, all free. You need a GitHub account and a Google account.
The app works without any of this in **demo mode** (data saved only in your browser) — useful to try it first.

## 1. Put the code on GitHub Pages

1. Create a **public** repository and push this folder (GitHub Pages on private repos needs a paid plan;
   nothing secret lives in the code — see the note on the Firebase config below). With the GitHub CLI, from
   this folder (the first push needs a commit; run `git init -b main` first if the folder is not a Git
   repository yet):
   ```bash
   git add -A
   git commit -m "Prima versione"
   gh repo create artisan-f1 --public --source . --push
   ```
2. On GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, branch `main`,
   folder `/ (root)`, **Save**.
3. After a minute the site is live at `https://<your-username>.github.io/artisan-f1/`.
   Until you add the Firebase config it runs in demo mode.

## 2. Create the Firebase project (free "Spark" plan)

1. Go to <https://console.firebase.google.com> → **Add project** → choose a name (e.g. `artisan-f1`) →
   Google Analytics is not needed → **Create project**.
2. **Build → Firestore Database → Create database**
   - location: an EU one, e.g. `eur3 (europe-west)` or `europe-west8 (Milan)` (can't be changed later);
   - start in **production mode**.
3. **Firestore → Rules**: replace everything with the content of [`firestore.rules`](../firestore.rules) → **Publish**.
   Repeat this step whenever `firestore.rules` changes.
4. **Build → Authentication → Get started → Sign-in method**:
   - enable **Google** (pick a support e-mail) → Save. This is the recommended way to sign in;
   - enable **Email/Password** and, inside it, **Email link (passwordless sign-in)** → Save
     (only for the few friends without a Google account).

   > On the free Spark plan Firebase sends at most **5 sign-in e-mails per day for the whole project**. Every
   > e-mail-link sign-in on a new device or browser (including the browser built into a mail app) uses one, and so
   > does every link requested again. When the limit is reached the app says "Limite giornaliero di email di
   > accesso raggiunto" and nobody can get a link until the next day. Ask everyone who can to use Google; if many
   > players need e-mail links, the Blaze plan (with a budget alert) raises the limit.
5. **Authentication → Settings → Authorized domains → Add domain**: `<your-username>.github.io`.
   Projects created after 28 April 2025 don't include `localhost` any more: add `localhost` too if you want to
   test with Firebase at http://localhost:8080.
6. **Project settings (gear icon) → General → Your apps → Web (`</>`)** → nickname `artisan-f1`, *no* Firebase
   Hosting → **Register app**. Copy the `firebaseConfig = { ... }` object shown.

## 3. Connect the app to Firebase

Paste the object into [`js/config.js`](../js/config.js):

```js
export const firebaseConfig = {
  apiKey: 'AIza…',
  authDomain: 'artisan-f1.firebaseapp.com',
  projectId: 'artisan-f1',
  storageBucket: 'artisan-f1.appspot.com',
  messagingSenderId: '…',
  appId: '…',
};
```

Commit and push; GitHub Pages redeploys in about a minute.

> The Firebase web config is **not a secret** — every web app ships it to the browser. What protects the data are
> the security rules you published in step 2.3 (who can read hidden decklists, who can write results, …).

## 4. Run the championship

1. Open the site, **Accedi** (Google or e-mail link), **Crea campionato**. The defaults follow the rulebook
   (4 GP, 2 mazzi per costruttore, 60/15, max 4 copie, 5 cambi, punti 10-6-3-1 / 10-6-3-1-0).
2. In **Gestione** copy the **invite link** and send it to the other players. Each one signs in, joins as
   *pilota e costruttore* (or *solo pilota*) and submits two decks (name and decklist pasted from Endstep or
   Moxfield; the Moxfield link is optional and is published together with the list). Close registrations when
   everyone is in. New decks can be added by the constructors themselves only until the GP 1 lists are published;
   after that only an organizer can add one (see "Interpretazioni" in the rulebook).
3. Set the **publication time** of the lists for GP 1. Before that moment every list, and its Moxfield link, is
   visible only to its author (everyone sees a fingerprint proving it was submitted); at that time they all become
   public at once, and anyone can check that each list matches its fingerprint. A Moxfield link always shows the
   deck as it is on Moxfield right now, edits included: keep the Moxfield deck private (or work on a copy) until
   the lists are published.
4. On race day: **Avvia draft** (GP 1 rolls the dice, later GPs use the reversed drivers' standings), everyone picks
   from their phone in turn, then **Avvia gara**: pairings follow the rulebook tables, players report and confirm
   their results, the GP table applies the tiebreakers, and **Concludi GP** updates both championships and opens the
   next GP's development phase.

Friends who don't want an account can be added by the organizer as *partecipanti gestiti*: the organizer
submits lists, picks and results for them.

## Free-tier limits

The Spark plan allows 50,000 document reads and 20,000 writes per day and 1 GiB of storage. A season with five
players uses a tiny fraction of that. No credit card is required and the project never pauses.

The tight limit is sign-in by e-mail link: **5 e-mails per day** for the whole project (25,000 on Blaze). Google
sign-in has no such limit, and a signed-in device stays signed in, so the e-mails are needed only for new devices.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `auth/unauthorized-domain` when signing in | Add your `github.io` domain (and `localhost` for local tests) in Authentication → Settings → Authorized domains. |
| "Missing or insufficient permissions" | Publish the current `firestore.rules` (step 2.3). |
| Google popup blocked | Allow popups for the site, or use the e-mail link. |
| "Limite giornaliero di email di accesso raggiunto" | The 5 sign-in e-mails of the day are used up: sign in with Google, or wait until tomorrow. |
| E-mail link opened on another device | The app asks for the e-mail address again — type the same one. After signing in it opens the page the link was requested from (e.g. the invite). |
| Want to try without touching real data | Add `?demo=1` to the address (demo data stays in that browser). |

## Local development (no Node.js needed)

```bash
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/serve.ps1
```

Then open <http://localhost:8080> (demo mode unless `js/config.js` has a config; `?demo=1` forces demo).

```bash
bash scripts/test.sh
```

runs the unit tests in headless Edge. To update the card pool (e.g. a new Scryfall export or different sets):

```bash
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-cardpool.ps1 -Sets dsk,dft,eoe
```

A championship created with other sets in its settings downloads its pool from Scryfall at runtime instead.
