// Runs every test registered by the files imported in tests/index.js and prints a plain-text
// report into <pre id="results">. scripts/test.sh reads that report from headless Edge.
import { runAll } from './harness.js';
import './index.js';

const out = document.getElementById('results');
const filter = new URLSearchParams(location.search).get('filter') || '';
out.textContent = 'running tests…';

const { results, passed, failed } = await runAll({ filter });
const lines = ['=== TEST RESULTS ==='];
for (const r of results) {
  if (r.ok) lines.push(`PASS ${r.file} :: ${r.name}`);
  else lines.push(`FAIL ${r.file} :: ${r.name}\n    ${String(r.error).replace(/\n/g, '\n    ')}`);
}
lines.push(`SUMMARY: ${passed} passed, ${failed} failed${filter ? ` (filter: ${filter})` : ''}`);
lines.push('=== END ===');
out.textContent = lines.join('\n');
document.title = failed ? `FAIL (${failed})` : `PASS (${passed})`;
