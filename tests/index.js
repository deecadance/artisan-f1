// Every test file loaded by tests/run.html. Static imports keep headless runs reliable:
// the whole module graph loads before any test runs.
import './smoke.test.js';
// deck logic
import './cards.test.js';
import './decklist.test.js';
import './validate.test.js';
import './changes.test.js';
// tournament logic
import './phases.test.js';
import './settings.test.js';
import './results.test.js';
import './scoring.test.js';
import './draft.test.js';
import './swiss.test.js';
// league context of the views (rounds of a GP, draft state)
import './derive.test.js';
// storage + domain API
import './docstore-local.test.js';
import './api.test.js';
// boot: demo flag, e-mail link return route
import './boot.test.js';
