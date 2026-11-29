// Minimal test harness that runs in any modern browser (and in headless Edge via scripts/test.sh).
// Usage in a test file:
//   import { test, assert } from './harness.js';
//   test('adds numbers', () => { assert.equal(1 + 1, 2); });
//   test('async works', async () => { assert.ok(await somethingAsync()); });

const registry = [];

// The test file is read from the call stack, so files need no registration boilerplate.
function callerFile() {
  const stack = new Error().stack || '';
  const match = stack.match(/([\w.-]+\.test\.js)/);
  return match ? match[1] : '(unknown)';
}

export function test(name, fn) {
  registry.push({ file: callerFile(), name, fn });
}

export class AssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AssertionError';
  }
}

function fmt(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (value === undefined) return 'undefined';
    if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    return JSON.stringify(value, (k, v) => (v === undefined ? '__undefined__' : v));
  } catch {
    return String(value);
  }
}

function deepEq(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((x, i) => deepEq(x, b[i]));
  }
  const ka = Object.keys(a).filter((k) => a[k] !== undefined).sort();
  const kb = Object.keys(b).filter((k) => b[k] !== undefined).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => deepEq(a[k], b[k]));
}

export const assert = {
  ok(value, message) {
    if (!value) throw new AssertionError(message || `expected a truthy value, got ${fmt(value)}`);
  },
  equal(actual, expected, message) {
    if (!Object.is(actual, expected)) {
      throw new AssertionError(`${message ? message + ': ' : ''}expected ${fmt(expected)}, got ${fmt(actual)}`);
    }
  },
  notEqual(actual, unexpected, message) {
    if (Object.is(actual, unexpected)) {
      throw new AssertionError(`${message ? message + ': ' : ''}did not expect ${fmt(unexpected)}`);
    }
  },
  deepEqual(actual, expected, message) {
    if (!deepEq(actual, expected)) {
      throw new AssertionError(
        `${message ? message + ': ' : ''}deepEqual failed\n      actual:   ${fmt(actual)}\n      expected: ${fmt(expected)}`
      );
    }
  },
  match(actual, regex, message) {
    if (typeof actual !== 'string' || !regex.test(actual)) {
      throw new AssertionError(`${message ? message + ': ' : ''}expected ${fmt(actual)} to match ${regex}`);
    }
  },
  throws(fn, expected, message) {
    let threw = false;
    try {
      fn();
    } catch (err) {
      threw = true;
      if (expected instanceof RegExp && !expected.test(String(err && err.message))) {
        throw new AssertionError(`${message ? message + ': ' : ''}error ${fmt(err)} does not match ${expected}`);
      }
    }
    if (!threw) throw new AssertionError(message || 'expected function to throw');
  },
  async rejects(fnOrPromise, expected, message) {
    let threw = false;
    try {
      await (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise);
    } catch (err) {
      threw = true;
      if (expected instanceof RegExp && !expected.test(String(err && err.message))) {
        throw new AssertionError(`${message ? message + ': ' : ''}rejection ${fmt(err)} does not match ${expected}`);
      }
    }
    if (!threw) throw new AssertionError(message || 'expected promise to reject');
  },
};

export async function runAll({ filter = '' } = {}) {
  const results = [];
  const needle = filter.toLowerCase();
  for (const t of registry) {
    const label = `${t.file} :: ${t.name}`;
    if (needle && !label.toLowerCase().includes(needle)) continue;
    try {
      await t.fn();
      results.push({ file: t.file, name: t.name, ok: true });
    } catch (err) {
      const detail = err && err.name === 'AssertionError' ? err.message : (err && (err.stack || err.message)) || String(err);
      results.push({ file: t.file, name: t.name, ok: false, error: detail });
    }
  }
  const passed = results.filter((r) => r.ok).length;
  return { results, passed, failed: results.length - passed };
}
