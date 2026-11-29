// Test tool (used by tests/rules/check.js): a DocStore that enforces firestore.rules (through engine.js) in front
// of the demo DocStore, the way Firestore would in Firebase mode.
// - Reads: get/list rules are evaluated first; a denial throws { code: 'permission-denied', rules: true }.
// - Writes (setDoc/updateDoc/deleteDoc/batch/transaction commit): every write of the request is evaluated with
//   resource = state before the request and getAfter() = state after all its writes; one denial rejects all.
// - A typed mirror keeps Firestore types (serverTimestamp() and timestamp(ms) become Timestamps) and is
//   compared with the demo store after every commit, so the rules see what Firestore would store.
// - Every committed request is logged with its writes, the expressions and document accesses its rules
//   evaluated (summed over its writes), so the checker can compare them with Firestore's limits.

import { sentinelKind } from '../../js/store/sentinels.js';
import { RTimestamp } from './engine.js';

const DELETE = Symbol('delete');

function isPlain(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof RTimestamp) return false;
  if (sentinelKind(v) !== null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isPlain(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = clone(v[k]);
    return out;
  }
  return v;
}

function typedEq(a, b) {
  if (a instanceof RTimestamp || b instanceof RTimestamp) {
    return a instanceof RTimestamp && b instanceof RTimestamp && a.ms === b.ms;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => typedEq(x, b[i]));
  }
  if (isPlain(a) || isPlain(b)) {
    if (!isPlain(a) || !isPlain(b)) return false;
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && typedEq(a[k], b[k]));
  }
  return a === b;
}

/** Resolves sentinels the way Firestore applies them; `existing` is the current value at that field. */
function resolve(value, timeMs, existing) {
  const kind = sentinelKind(value);
  if (kind === 'serverTime') return new RTimestamp(timeMs);
  if (kind === 'timestamp') return new RTimestamp(value.ms);
  if (kind === 'arrayUnion') {
    const out = Array.isArray(existing) ? existing.map(clone) : [];
    for (const v of value.values) {
      const r = resolve(v, timeMs, undefined);
      if (!out.some((x) => typedEq(x, r))) out.push(r);
    }
    return out;
  }
  if (kind === 'delete') return DELETE;
  if (Array.isArray(value)) return value.map((v) => resolve(v, timeMs, undefined));
  if (value instanceof Date) return new RTimestamp(value.getTime());
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      const r = resolve(value[k], timeMs, undefined);
      if (r !== DELETE) out[k] = r;
    }
    return out;
  }
  return value;
}

/** set(..., { merge: true }): nested maps are merged field by field. */
function mergeInto(prev, data, timeMs) {
  const out = isPlain(prev) ? clone(prev) : {};
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (isPlain(v) && isPlain(out[k])) {
      out[k] = mergeInto(out[k], v, timeMs);
    } else {
      const r = resolve(v, timeMs, out[k]);
      if (r === DELETE) delete out[k];
      else out[k] = r;
    }
  }
  return out;
}

/** update(): dotted field paths, each value replaces the field. */
function applyUpdate(prev, patch, timeMs) {
  const out = clone(prev);
  for (const key of Object.keys(patch)) {
    const segs = key.split('.');
    let target = out;
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (!isPlain(target[segs[i]])) target[segs[i]] = {};
      target = target[segs[i]];
    }
    const last = segs[segs.length - 1];
    const r = resolve(patch[key], timeMs, target[last]);
    if (r === DELETE) delete target[last];
    else target[last] = r;
  }
  return out;
}

/** Typed value → what the app reads (Timestamps as ms). */
export function plain(v) {
  if (v instanceof RTimestamp) return v.ms;
  if (Array.isArray(v)) return v.map(plain);
  if (isPlain(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = plain(v[k]);
    return out;
  }
  return v;
}

function plainEq(a, b) {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

/** 'create matches', 'update gps', ...: the method and the collection of a write. */
export function writeKind(method, path) {
  const segs = path.split('/');
  return `${method} ${segs.length > 1 ? segs[segs.length - 2] : segs[0]}`;
}

/**
 * @param {{ base: object, auth: { current(): object|null }, now: () => number, rules: object,
 *   beforeCommit?: () => void }} deps
 */
export function createRulesStore({ base, auth, now, rules, beforeCommit = () => {} }) {
  let typed = new Map();
  const stats = {
    reads: 0,
    writes: 0,
    commits: 0,
    maxOpAccess: 0,
    maxOpAccessAt: '',
    maxReadAccess: 0,
    maxOpExprs: 0,
    maxOpExprsAt: '',
    maxDepth: 0,
    mismatches: [],
    // every evaluated read and write: { label, kind, method, path, uid, allowed, line }
    log: [],
    // every committed request: { label, ops: [{ method, path }], exprs, accessSum, distinct, time }
    requests: [],
  };
  let user = '';
  let step = '';
  let pendingFailure = null;
  const label = () => (step && user ? `${step} [${user}]` : step || user);

  const uid = () => {
    const current = auth.current();
    return current && typeof current.uid === 'string' ? current.uid : null;
  };

  function deny(methodName, path, reason) {
    const e = new Error(`[rules] ${methodName} ${path} denied: ${reason}`);
    e.code = 'permission-denied';
    e.rules = true;
    return e;
  }

  function checkRead(methodName, path) {
    stats.reads += 1;
    // A query is matched against the document pattern of its collection (any document id).
    const res = rules.evaluate({
      method: methodName,
      path: methodName === 'list' ? `${path}/__any__` : path,
      uid: uid(),
      time: now(),
      resourceData: methodName === 'get' ? typed.get(path) ?? null : null,
      before: typed,
      after: typed,
    });
    stats.maxReadAccess = Math.max(stats.maxReadAccess, res.opAccess);
    stats.maxDepth = Math.max(stats.maxDepth, res.maxDepth);
    if (res.exprs > stats.maxOpExprs) {
      stats.maxOpExprs = res.exprs;
      stats.maxOpExprsAt = `${label()} ${methodName} ${path}`;
    }
    const entry = { label: label(), kind: 'read', method: methodName, path, uid: uid(), allowed: res.allowed };
    stats.log.push({ ...entry, line: res.line });
    if (!res.allowed) throw deny(methodName, path, res.reason);
  }

  async function commit(ops) {
    if (pendingFailure && pendingFailure.matches(ops)) {
      // A request lost on the way (network error): nothing is evaluated or written.
      const { error } = pendingFailure;
      pendingFailure = null;
      throw error;
    }
    beforeCommit(); // every request has its own request.time
    const t = now();
    const before = typed;
    const after = new Map(typed);
    const seen = new Set();
    const plan = [];
    for (const op of ops) {
      if (seen.has(op.path)) throw new Error(`harness: two writes to ${op.path} in one request`);
      seen.add(op.path);
      const prev = before.get(op.path) ?? null;
      let next = null;
      if (op.type === 'set') next = op.merge ? mergeInto(prev, op.data, t) : resolve(op.data, t, undefined);
      else if (op.type === 'update') {
        if (!prev) {
          const e = new Error(`not-found: ${op.path}`);
          e.code = 'not-found';
          throw e;
        }
        next = applyUpdate(prev, op.data, t);
      }
      if (next) after.set(op.path, next);
      else after.delete(op.path);
      plan.push({ op, prev, next, method: op.type === 'delete' ? 'delete' : prev ? 'update' : 'create' });
    }
    const batch = rules.newBatch();
    for (const item of plan) {
      stats.writes += 1;
      const res = rules.evaluate({
        method: item.method,
        path: item.op.path,
        uid: uid(),
        time: t,
        resourceData: item.prev,
        requestData: item.next,
        before,
        after,
        batch,
      });
      if (res.opAccess > stats.maxOpAccess) {
        stats.maxOpAccess = res.opAccess;
        stats.maxOpAccessAt = `${label()} ${item.method} ${item.op.path}`;
      }
      if (res.exprs > stats.maxOpExprs) {
        stats.maxOpExprs = res.exprs;
        stats.maxOpExprsAt = `${label()} ${item.method} ${item.op.path}`;
      }
      stats.maxDepth = Math.max(stats.maxDepth, res.maxDepth);
      const entry = { label: label(), kind: 'write', method: item.method, path: item.op.path, uid: uid() };
      stats.log.push({ ...entry, allowed: res.allowed, line: res.line });
      if (!res.allowed) throw deny(item.method, item.op.path, res.reason);
    }
    stats.commits += 1;
    stats.requests.push({
      label: label(),
      ops: plan.map((item) => ({ method: item.method, path: item.op.path })),
      exprs: batch.exprs,
      accessSum: batch.accessSum,
      distinct: batch.keys.size,
      time: t,
    });
    await base.batch(ops);
    typed = after;
    for (const item of plan) {
      const stored = await base.getDoc(item.op.path);
      let theirs = null;
      if (stored) {
        const { id, ...rest } = stored;
        theirs = rest;
      }
      const mine = item.next ? plain(item.next) : null;
      if (!plainEq(mine, theirs)) {
        stats.mismatches.push(`${item.op.path}: rules=${JSON.stringify(mine)} store=${JSON.stringify(theirs)}`);
      }
    }
  }

  const store = {
    stats,
    /** Who is acting (shown in the statistics). */
    setLabel(text) {
      user = text;
    },
    /** The scenario step running (shown in the statistics). */
    setStep(text) {
      step = text;
    },
    /** The next request whose writes satisfy `matches(ops)` fails with `error` before reaching the rules. */
    failNextCommit(matches, error) {
      pendingFailure = { matches, error };
    },
    typedDoc(path) {
      return typed.get(path) ?? null;
    },
    paths() {
      return [...typed.keys()];
    },
    async getDoc(path) {
      checkRead('get', path);
      return base.getDoc(path);
    },
    async getCollection(path) {
      checkRead('list', path);
      return base.getCollection(path);
    },
    async setDoc(path, data, options) {
      await commit([{ type: 'set', path, data, merge: !!(options && options.merge) }]);
    },
    async updateDoc(path, patch) {
      await commit([{ type: 'update', path, data: patch }]);
    },
    async deleteDoc(path) {
      await commit([{ type: 'delete', path }]);
    },
    async batch(ops) {
      await commit(ops.map((op) => ({ ...op, merge: !!op.merge })));
    },
    async transaction(fn) {
      const writes = [];
      let wrote = false;
      const tx = {
        async get(path) {
          if (wrote) throw new Error('harness: read after write in a transaction');
          checkRead('get', path);
          return base.getDoc(path);
        },
        set(path, data, options) {
          wrote = true;
          writes.push({ type: 'set', path, data, merge: !!(options && options.merge) });
          return tx;
        },
        update(path, patch) {
          wrote = true;
          writes.push({ type: 'update', path, data: patch });
          return tx;
        },
        delete(path) {
          wrote = true;
          writes.push({ type: 'delete', path });
          return tx;
        },
      };
      const result = await fn(tx);
      if (writes.length > 0) await commit(writes);
      return result;
    },
    watchDoc(path, onNext, onError) {
      try {
        checkRead('get', path);
      } catch (e) {
        queueMicrotask(() => onError && onError(e));
        return () => {};
      }
      return base.watchDoc(path, onNext, onError);
    },
    watchCollection(path, onNext, onError) {
      try {
        checkRead('list', path);
      } catch (e) {
        queueMicrotask(() => onError && onError(e));
        return () => {};
      }
      return base.watchCollection(path, onNext, onError);
    },
    newId() {
      return base.newId();
    },
  };
  return store;
}
