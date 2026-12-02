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
   (4 GP, 3 turni per GP, 2 mazzi per costruttore, 60/15, max 4 copie, 5 cambi, punti per match 3-2-1-0 for 2-0,
   2-1, 1-2, 0-2); they can be changed in **Gestione** until the GP 1 lists are published.
2. In **Gestione** copy the **invite link** and send it to the other players. Each one signs in and chooses how to
   join (nothing is preselected): *pilota e costruttore* (the owner of a scuderia) or *solo pilota*. There is no
   limit on scuderie or pilots, but every GP needs at least as many decks with a list as pilots in its draft. Roles
   can be changed in **Gestione** with the button with two arrows on the participant's row; once the GP 1 lists are
   published, newcomers join only as *solo pilota* and nobody can become a constructor. Every constructor creates
   their decks (name and decklist pasted from Endstep or Moxfield; the Moxfield link is optional and is published
   together with the list). If a constructor is late, an organizer can create the missing decks for them and
   deliver their lists, also after the GP 1 lists are published: in **Gestione**, the button with the cards icon on
   their row (*Crea i suoi mazzi*), or the «Non ancora creato» slots on **Mazzi**.
3. Set the **publication time** of the lists for GP 1 on its GP page (otherwise they become public when the draft
   starts). Before that moment every list, and its Moxfield link, is visible only to its author (everyone sees a
   fingerprint proving it was submitted); then they all become public at once, and anyone can check that each list
   matches its fingerprint. A Moxfield link always shows the deck as it is on Moxfield right now, edits included:
   keep the Moxfield deck private (or work on a copy) until the lists are published. The GP page warns that after
   the publication nobody can join as a constructor any more and constructors can no longer create their decks
   themselves (an organizer still can), and it names who still misses decks.
4. On race day, on the GP page, **Avvia il draft**: tick the pilots who are there and choose the order (GP 1: d20
   rolled by the app; from GP 2: from the last in the standings; or a manual order). Only the decks with a list for
   the GP enter the draft. In turn, each pilot picks a deck from their phone: never one they drove in an earlier GP,
   unless every free deck is one of those. An organizer can pick for the pilot on turn and undo the last pick. The
   decks nobody picks score nothing in that GP.
5. Once everybody has picked, **Avvia la gara**: round 1 is paired at random. Each player sees their match on their
   phone (opponent and both decks), reports the result, and the opponent confirms it; if they disagree, an
   organizer sets the result from **Gestisci** on that match. When every match of the round has its result,
   **Genera il turno 2** pairs the next one (by points in the evening, avoiding rematches; with an odd number of
   pilots one rests and wins 2-0), and so on up to the rounds set for the league. **Rifai gli accoppiamenti** pairs
   the last round again while none of its matches has a result.
6. A pilot who leaves: **Segna assente** turns every match of theirs not played yet into a 0-2 loss (a match where
   both pilots are absent is lost by both) and leaves them out of the next rounds (**Segna presente** takes it
   back; the forfeits stay). A single match can be forfeited from **Gestisci**.
7. When every match has a confirmed result (forfeits included), **Concludi il GP**: the evening's points and GP
   winners go into both championships and the next GP's development phase opens (updated lists at least 24 hours
   before the GP, with their own publication time: the GP page warns when it is missing or later than that). After
   the last GP the champions are declared. Fair-play penalties are assigned from the GP page; to fix a result after
   closing a GP, reopen it (**Riapri il GP**, only the last completed one).

Friends who don't want an account can be added by the organizer as *partecipanti gestiti* (choosing their role;
after the GP 1 lists are published only *solo pilota*): the organizer submits their lists, picks and results for
them.

## Aggiornare il campionato in corso (updating a running championship)

A championship created with the first version of the app (draft + round robin) carries on with this version as long
as it is still in GP 1 before the draft (no draft started, no matches): participants, decks, lists and their
fingerprints stay as they are; the settings get the default match points 3-2-1-0 and 3 rounds per GP (shown in
Regolamento and Gestione, where they can be changed until the GP 1 lists are published); the old fields of GP 1 are
ignored. Recreating the championship from scratch works too: the players join again with the new invite link and
deliver their decks again. Update in this order:

1. **Firestore → Rules**: publish the new [`firestore.rules`](../firestore.rules) first (step 2.3). The version of
   the app still online keeps working with them for registrations, participants, decks and lists (except the lists
   of a constructor marked as withdrawn, which only an organizer can deliver).
2. Then push the new app (commit and push; GitHub Pages redeploys in about a minute). The new app needs the new
   rules: without them the players' picks and the Swiss rounds are refused.
3. Wait about 10 minutes (browsers may reuse the app's files for 10 minutes), then ask everyone to reload the app,
   or to close and reopen its tab, on every device (Ctrl+F5 forces it on a computer). A page whose **Regolamento**
   has no «Turni per GP» row is the previous version: reload it again and don't use it. Until everyone has
   reloaded, don't create championships and don't run a draft from a page of the previous version.
4. Open GP 1 and look at **Pubblicazione delle liste**: a time set with the previous version still applies. Once the
   GP 1 lists are published nobody can join as a constructor any more, constructors can no longer create their
   decks themselves (an organizer still can) and the settings are fixed: set the rounds per GP before that.

## Free-tier limits

The Spark plan allows 50,000 document reads and 20,000 writes per day and 1 GiB of storage. A season with eight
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
| After an update the page answers «Permesso negato», or **Regolamento** has no «Turni per GP» row | It is the previous version of the app: reload the page (Ctrl+F5 on a computer), or close and reopen the tab. Right after an update wait about 10 minutes first. |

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
