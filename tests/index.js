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
import './schedule.test.js';
import './results.test.js';
import './gpStandings.test.js';
import './season.test.js';
import './draft.test.js';
// storage + domain API
import './docstore-local.test.js';
import './api.test.js';
// boot: demo flag, e-mail link return route
import './boot.test.js';
