// Test tool (not part of the app, used by tests/rules/check.js): parser, static checker and evaluator for the
// subset of the Cloud Firestore security rules language used by firestore.rules. It is not Google's engine:
// it follows the official language reference so the checker can run in a browser without the emulator.
//
// Semantics implemented after the official reference:
// - && / || absorb errors: error && false = false, error || true = true, otherwise the error propagates;
// - missing map keys, out-of-range list indexes, wrong operand types, null member access are errors;
// - an allow condition that is not exactly `true` denies;
// - get()/exists() read the state before the request, getAfter()/existsAfter() the state after every write of
//   the request; repeated access to the same document is cached (counted once per operation and per request);
// - functions see the variables of the scope they are defined in; let bindings are evaluated in order.
// `exprs` counts every evaluated node (literals, variables, operators, calls): an estimate of what Firestore
// counts against its limit of 1,000 expressions per request.

export class RTimestamp {
  constructor(ms) {
    this.ms = ms;
  }
}

export class RPath {
  constructor(segments) {
    this.segments = segments;
  }
  toString() {
    return '/' + this.segments.join('/');
  }
}

class RSet {
  constructor(items) {
    this.items = items;
  }
}

class RMapDiff {
  constructor(left, right) {
    this.left = left;
    this.right = right;
  }
}

class RResource {
  constructor(id, data, segments) {
    this.id = id;
    this.data = data;
    this.name = new RPath(segments);
  }
}

class RStruct {
  constructor(fields) {
    this.fields = fields;
  }
}

class RError {
  constructor(message) {
    this.message = message;
  }
}

const err = (message) => new RError(message);
const isErr = (v) => v instanceof RError;

// ------------------------------------------------------------------------------------------------ lexer

const PUNCT2 = ['==', '!=', '<=', '>=', '&&', '||'];
const PUNCT1 = '{}()[],;.:?=<>!+-*/%$';

function lex(src) {
  const out = [];
  let i = 0;
  let line = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new Error(`line ${line}: unterminated comment`);
      for (let j = i; j < end; j += 1) if (src[j] === '\n') line += 1;
      i = end + 2;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j += 1;
      out.push({ t: 'id', v: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[0-9]/.test(src[j])) j += 1;
      let float = false;
      if (src[j] === '.' && /[0-9]/.test(src[j + 1] || '')) {
        float = true;
        j += 1;
        while (j < src.length && /[0-9]/.test(src[j])) j += 1;
      }
      out.push({ t: 'num', v: Number(src.slice(i, j)), float, line });
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\n') throw new Error(`line ${line}: unterminated string`);
        if (src[j] === '\\') {
          const e = src[j + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          j += 2;
        } else {
          s += src[j];
          j += 1;
        }
      }
      if (j >= src.length) throw new Error(`line ${line}: unterminated string`);
      out.push({ t: 'str', v: s, line });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (PUNCT2.includes(two)) {
      out.push({ t: 'p', v: two, line });
      i += 2;
      continue;
    }
    if (PUNCT1.includes(c)) {
      out.push({ t: 'p', v: c, line });
      i += 1;
      continue;
    }
    throw new Error(`line ${line}: unexpected character ${JSON.stringify(c)}`);
  }
  out.push({ t: 'eof', v: '<eof>', line });
  return out;
}

// ------------------------------------------------------------------------------------------------ parser

class Parser {
  constructor(tokens) {
    this.toks = tokens;
    this.i = 0;
  }
  peek(k = 0) {
    return this.toks[this.i + k];
  }
  next() {
    return this.toks[this.i++];
  }
  is(v) {
    const tok = this.peek();
    return tok.t === 'p' && tok.v === v;
  }
  isId(v) {
    const tok = this.peek();
    return tok.t === 'id' && tok.v === v;
  }
  fail(message) {
    const tok = this.peek();
    throw new Error(`line ${tok.line}: ${message} (found ${JSON.stringify(tok.v)})`);
  }
  expect(v) {
    if (!this.is(v)) this.fail(`expected ${JSON.stringify(v)}`);
    return this.next();
  }
  expectWord(v) {
    if (!this.isId(v)) this.fail(`expected ${JSON.stringify(v)}`);
    return this.next();
  }
  expectId() {
    const tok = this.peek();
    if (tok.t !== 'id') this.fail('expected an identifier');
    return this.next().v;
  }

  parseFile() {
    let version = null;
    if (this.isId('rules_version')) {
      this.next();
      this.expect('=');
      const tok = this.next();
      if (tok.t !== 'str') this.fail('expected the version string');
      version = tok.v;
      this.expect(';');
    }
    this.expectWord('service');
    let service = this.expectId();
    while (this.is('.')) {
      this.next();
      service += '.' + this.expectId();
    }
    this.expect('{');
    const body = this.parseBody();
    this.expect('}');
    if (this.peek().t !== 'eof') this.fail('unexpected content after the service block');
    return { version, service, ...body };
  }

  parseBody() {
    const body = { functions: [], matches: [], allows: [] };
    while (!this.is('}')) {
      if (this.isId('function')) body.functions.push(this.parseFunction());
      else if (this.isId('match')) body.matches.push(this.parseMatch());
      else if (this.isId('allow')) body.allows.push(this.parseAllow());
      else this.fail('expected function, match or allow');
    }
    return body;
  }

  parseMatch() {
    const line = this.next().line;
    const pattern = [];
    do {
      this.expect('/');
      if (this.is('{')) {
        this.next();
        const name = this.expectId();
        let rest = false;
        if (this.is('=')) {
          this.next();
          this.expect('*');
          this.expect('*');
          rest = true;
        }
        this.expect('}');
        pattern.push({ variable: name, rest });
      } else {
        pattern.push({ literal: this.expectId() });
      }
    } while (this.is('/'));
    this.expect('{');
    const body = this.parseBody();
    this.expect('}');
    return { line, pattern, ...body };
  }

  parseFunction() {
    const line = this.next().line;
    const name = this.expectId();
    this.expect('(');
    const params = [];
    if (!this.is(')')) {
      params.push(this.expectId());
      while (this.is(',')) {
        this.next();
        params.push(this.expectId());
      }
    }
    this.expect(')');
    this.expect('{');
    const lets = [];
    while (this.isId('let')) {
      this.next();
      const letName = this.expectId();
      this.expect('=');
      const expr = this.parseExpr();
      this.expect(';');
      lets.push({ name: letName, expr });
    }
    this.expectWord('return');
    const ret = this.parseExpr();
    this.expect(';');
    this.expect('}');
    return { line, name, params, lets, ret };
  }

  parseAllow() {
    const line = this.next().line;
    const methods = [this.expectId()];
    while (this.is(',')) {
      this.next();
      methods.push(this.expectId());
    }
    let cond = { k: 'lit', v: true };
    if (this.is(':')) {
      this.next();
      this.expectWord('if');
      cond = this.parseExpr();
    }
    this.expect(';');
    return { line, methods, cond };
  }

  parseExpr() {
    return this.parseTernary();
  }
  parseTernary() {
    const c = this.parseOr();
    if (this.is('?')) {
      this.next();
      const t = this.parseTernary();
      this.expect(':');
      const e = this.parseTernary();
      return { k: 'tern', c, t, e };
    }
    return c;
  }
  parseOr() {
    let l = this.parseAnd();
    while (this.is('||')) {
      this.next();
      l = { k: 'or', l, r: this.parseAnd() };
    }
    return l;
  }
  parseAnd() {
    let l = this.parseEq();
    while (this.is('&&')) {
      this.next();
      l = { k: 'and', l, r: this.parseEq() };
    }
    return l;
  }
  parseEq() {
    let l = this.parseIs();
    while (this.is('==') || this.is('!=')) {
      const op = this.next().v;
      l = { k: 'bin', op, l, r: this.parseIs() };
    }
    return l;
  }
  parseIs() {
    let l = this.parseIn();
    while (this.isId('is')) {
      this.next();
      l = { k: 'is', e: l, type: this.expectId() };
    }
    return l;
  }
  parseIn() {
    let l = this.parseRel();
    while (this.isId('in')) {
      this.next();
      l = { k: 'bin', op: 'in', l, r: this.parseRel() };
    }
    return l;
  }
  parseRel() {
    let l = this.parseAdd();
    while (this.is('<') || this.is('<=') || this.is('>') || this.is('>=')) {
      const op = this.next().v;
      l = { k: 'bin', op, l, r: this.parseAdd() };
    }
    return l;
  }
  parseAdd() {
    let l = this.parseMul();
    while (this.is('+') || this.is('-')) {
      const op = this.next().v;
      l = { k: 'bin', op, l, r: this.parseMul() };
    }
    return l;
  }
  parseMul() {
    let l = this.parseUnary();
    while (this.is('*') || this.is('%') || this.is('/')) {
      const op = this.next().v;
      l = { k: 'bin', op, l, r: this.parseUnary() };
    }
    return l;
  }
  parseUnary() {
    if (this.is('!')) {
      this.next();
      return { k: 'not', e: this.parseUnary() };
    }
    if (this.is('-')) {
      this.next();
      return { k: 'neg', e: this.parseUnary() };
    }
    return this.parsePostfix();
  }
  parsePostfix() {
    let e = this.parsePrimary();
    for (;;) {
      if (this.is('.')) {
        this.next();
        const line = this.peek().line;
        const name = this.expectId();
        if (this.is('(')) e = { k: 'mcall', obj: e, name, args: this.parseArgs(), line };
        else e = { k: 'member', obj: e, name };
      } else if (this.is('[')) {
        this.next();
        const a = this.parseExpr();
        if (this.is(':')) {
          this.next();
          const b = this.parseExpr();
          this.expect(']');
          e = { k: 'slice', obj: e, a, b };
        } else {
          this.expect(']');
          e = { k: 'index', obj: e, idx: a };
        }
      } else {
        return e;
      }
    }
  }
  parseArgs() {
    this.expect('(');
    const args = [];
    if (!this.is(')')) {
      args.push(this.parseExpr());
      while (this.is(',')) {
        this.next();
        args.push(this.parseExpr());
      }
    }
    this.expect(')');
    return args;
  }
  parsePrimary() {
    const tok = this.peek();
    if (tok.t === 'num') {
      this.next();
      return { k: 'lit', v: tok.v };
    }
    if (tok.t === 'str') {
      this.next();
      return { k: 'lit', v: tok.v };
    }
    if (tok.t === 'id') {
      if (tok.v === 'true' || tok.v === 'false') {
        this.next();
        return { k: 'lit', v: tok.v === 'true' };
      }
      if (tok.v === 'null') {
        this.next();
        return { k: 'lit', v: null };
      }
      this.next();
      if (this.is('(')) return { k: 'call', name: tok.v, args: this.parseArgs(), line: tok.line };
      return { k: 'var', name: tok.v, line: tok.line };
    }
    if (this.is('(')) {
      this.next();
      const e = this.parseExpr();
      this.expect(')');
      return e;
    }
    if (this.is('[')) {
      this.next();
      const items = [];
      if (!this.is(']')) {
        items.push(this.parseExpr());
        while (this.is(',')) {
          this.next();
          items.push(this.parseExpr());
        }
      }
      this.expect(']');
      return { k: 'list', items };
    }
    if (this.is('/')) return this.parsePath();
    return this.fail('unexpected token');
  }
  parsePath() {
    const segs = [];
    while (this.is('/')) {
      this.next();
      if (this.is('$')) {
        this.next();
        this.expect('(');
        segs.push({ expr: this.parseExpr() });
        this.expect(')');
      } else if (this.peek().t === 'id') {
        segs.push({ literal: this.next().v });
      } else {
        this.fail('bad path segment');
      }
    }
    return { k: 'path', segs };
  }
}

// ------------------------------------------------------------------------------------------------ static checks

const BUILTINS = { get: 1, getAfter: 1, exists: 1, existsAfter: 1, string: 1, int: 1, float: 1 };
const METHODS = new Set([
  'size', 'matches', 'lower', 'upper', 'trim', 'split', 'hasAll', 'hasAny', 'hasOnly', 'concat', 'join', 'toSet',
  'removeAll', 'keys', 'values', 'get', 'diff', 'addedKeys', 'removedKeys', 'changedKeys', 'affectedKeys',
  'unchangedKeys', 'union', 'intersection', 'difference',
]);
const TYPES = new Set([
  'bool', 'int', 'float', 'number', 'string', 'list', 'map', 'timestamp', 'duration', 'path', 'latlng',
]);
const METHOD_NAMES = new Set(['get', 'list', 'create', 'update', 'delete', 'read', 'write']);

function staticCheck(ast) {
  const problems = [];
  const callGraph = new Map();
  const fnInfo = [];

  function visitExpr(e, names, fns, owner) {
    switch (e.k) {
      case 'lit':
        return;
      case 'var':
        if (!names.has(e.name) && e.name !== 'request' && e.name !== 'resource') {
          problems.push(`line ${e.line}: unknown variable "${e.name}"${owner ? ` in ${owner}` : ''}`);
        }
        return;
      case 'list':
        e.items.forEach((x) => visitExpr(x, names, fns, owner));
        return;
      case 'path':
        e.segs.forEach((s) => s.expr && visitExpr(s.expr, names, fns, owner));
        return;
      case 'member':
        visitExpr(e.obj, names, fns, owner);
        return;
      case 'index':
        visitExpr(e.obj, names, fns, owner);
        visitExpr(e.idx, names, fns, owner);
        return;
      case 'slice':
        visitExpr(e.obj, names, fns, owner);
        visitExpr(e.a, names, fns, owner);
        visitExpr(e.b, names, fns, owner);
        return;
      case 'not':
      case 'neg':
        visitExpr(e.e, names, fns, owner);
        return;
      case 'and':
      case 'or':
      case 'bin':
        visitExpr(e.l, names, fns, owner);
        visitExpr(e.r, names, fns, owner);
        return;
      case 'tern':
        visitExpr(e.c, names, fns, owner);
        visitExpr(e.t, names, fns, owner);
        visitExpr(e.e, names, fns, owner);
        return;
      case 'is':
        if (!TYPES.has(e.type)) problems.push(`unknown type "${e.type}" in is`);
        visitExpr(e.e, names, fns, owner);
        return;
      case 'call': {
        const fn = fns.get(e.name);
        if (fn) {
          if (fn.params.length !== e.args.length) {
            problems.push(`line ${e.line}: ${e.name} expects ${fn.params.length} arguments, got ${e.args.length}`);
          }
          if (owner) callGraph.get(owner).add(e.name);
        } else if (BUILTINS[e.name] !== undefined) {
          if (BUILTINS[e.name] !== e.args.length) problems.push(`line ${e.line}: ${e.name} arity`);
        } else {
          problems.push(`line ${e.line}: unknown function "${e.name}"${owner ? ` in ${owner}` : ''}`);
        }
        e.args.forEach((x) => visitExpr(x, names, fns, owner));
        return;
      }
      case 'mcall':
        if (!METHODS.has(e.name)) problems.push(`line ${e.line}: unknown method "${e.name}"`);
        visitExpr(e.obj, names, fns, owner);
        e.args.forEach((x) => visitExpr(x, names, fns, owner));
        return;
      default:
        problems.push(`unknown node ${e.k}`);
    }
  }

  function visitBody(body, names, fns) {
    const scopeFns = new Map(fns);
    for (const f of body.functions) {
      if (scopeFns.has(f.name) && fns.get(f.name) !== scopeFns.get(f.name)) {
        problems.push(`duplicate function ${f.name}`);
      }
      scopeFns.set(f.name, f);
    }
    for (const f of body.functions) {
      callGraph.set(f.name, new Set());
      if (f.params.length > 7) problems.push(`${f.name}: more than 7 parameters`);
      if (f.lets.length > 10) problems.push(`${f.name}: more than 10 let bindings`);
      const local = new Set(names);
      f.params.forEach((p) => local.add(p));
      for (const l of f.lets) {
        visitExpr(l.expr, local, scopeFns, f.name);
        local.add(l.name);
      }
      visitExpr(f.ret, local, scopeFns, f.name);
      fnInfo.push(f);
    }
    for (const a of body.allows) {
      a.methods.forEach((m) => METHOD_NAMES.has(m) || problems.push(`line ${a.line}: unknown method ${m}`));
      visitExpr(a.cond, names, scopeFns, null);
    }
    for (const m of body.matches) {
      const inner = new Set(names);
      m.pattern.forEach((p) => p.variable && inner.add(p.variable));
      visitBody(m, inner, scopeFns);
    }
  }

  visitBody(ast, new Set(), new Map());

  // recursion and call depth
  const depth = new Map();
  const visiting = new Set();
  function depthOf(name) {
    if (depth.has(name)) return depth.get(name);
    if (visiting.has(name)) {
      problems.push(`recursion through ${name}`);
      return 0;
    }
    visiting.add(name);
    let d = 1;
    for (const callee of callGraph.get(name) || []) d = Math.max(d, 1 + depthOf(callee));
    visiting.delete(name);
    depth.set(name, d);
    return d;
  }
  let maxDepth = 0;
  for (const name of callGraph.keys()) maxDepth = Math.max(maxDepth, depthOf(name));
  return { problems, functions: fnInfo.length, maxDepth };
}

// ------------------------------------------------------------------------------------------------ values

function isPlainMap(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'string') return 'string';
  if (Array.isArray(v)) return 'list';
  if (v instanceof RTimestamp) return 'timestamp';
  if (v instanceof RPath) return 'path';
  if (v instanceof RSet) return 'set';
  if (v instanceof RMapDiff) return 'mapdiff';
  if (v instanceof RResource) return 'resource';
  if (v instanceof RStruct) return 'struct';
  if (isPlainMap(v)) return 'map';
  return 'unknown';
}

function eq(a, b) {
  const ta = typeOf(a);
  const tb = typeOf(b);
  const numeric = (t) => t === 'int' || t === 'float';
  if (numeric(ta) && numeric(tb)) return a === b;
  if (ta !== tb) return false;
  switch (ta) {
    case 'null':
      return true;
    case 'bool':
    case 'string':
      return a === b;
    case 'timestamp':
      return a.ms === b.ms;
    case 'path':
      return a.toString() === b.toString();
    case 'list':
      return a.length === b.length && a.every((x, i) => eq(x, b[i]));
    case 'map': {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && eq(a[k], b[k]));
    }
    case 'set':
      return a.items.length === b.items.length && a.items.every((x) => b.items.some((y) => eq(x, y)));
    default:
      return a === b;
  }
}

function compare(op, a, b) {
  const ta = typeOf(a);
  const tb = typeOf(b);
  let x;
  let y;
  if ((ta === 'int' || ta === 'float') && (tb === 'int' || tb === 'float')) {
    x = a;
    y = b;
  } else if (ta === 'string' && tb === 'string') {
    x = a;
    y = b;
  } else if (ta === 'timestamp' && tb === 'timestamp') {
    x = a.ms;
    y = b.ms;
  } else {
    return err(`cannot compare ${ta} ${op} ${tb}`);
  }
  if (op === '<') return x < y;
  if (op === '<=') return x <= y;
  if (op === '>') return x > y;
  return x >= y;
}

function contains(container, value) {
  if (Array.isArray(container)) return container.some((x) => eq(x, value));
  if (container instanceof RSet) return container.items.some((x) => eq(x, value));
  if (isPlainMap(container)) {
    if (typeof value !== 'string') return err('map key must be a string');
    return Object.prototype.hasOwnProperty.call(container, value);
  }
  return err(`"in" on ${typeOf(container)}`);
}

function asItems(v) {
  if (Array.isArray(v)) return v;
  if (v instanceof RSet) return v.items;
  return null;
}

function dedupe(items) {
  const out = [];
  for (const x of items) if (!out.some((y) => eq(x, y))) out.push(x);
  return out;
}

function isType(v, type) {
  const t = typeOf(v);
  switch (type) {
    case 'number':
      return t === 'int' || t === 'float';
    case 'bool':
    case 'int':
    case 'float':
    case 'string':
    case 'list':
    case 'map':
    case 'timestamp':
    case 'path':
      return t === type;
    default:
      return false;
  }
}

function toRulesString(v) {
  const t = typeOf(v);
  if (t === 'string') return v;
  if (t === 'int') return String(v);
  if (t === 'float') return Number.isInteger(v) ? v.toFixed(1) : String(v);
  if (t === 'bool') return v ? 'true' : 'false';
  if (t === 'null') return 'null';
  return err(`string() of ${t}`);
}

function toRulesInt(v) {
  const t = typeOf(v);
  if (t === 'int') return v;
  if (t === 'float') return Math.trunc(v);
  if (t === 'string' && /^-?[0-9]+$/.test(v)) return Number(v);
  return err(`int() of ${JSON.stringify(v)}`);
}

function member(o, name) {
  if (o instanceof RStruct) {
    return Object.prototype.hasOwnProperty.call(o.fields, name) ? o.fields[name] : err(`no field ${name}`);
  }
  if (o instanceof RResource) {
    if (name === 'data') return o.data;
    if (name === 'id') return o.id;
    if (name === '__name__') return o.name;
    return err(`resource has no ${name}`);
  }
  if (isPlainMap(o)) return Object.prototype.hasOwnProperty.call(o, name) ? o[name] : err(`missing key "${name}"`);
  return err(`member ${name} of ${typeOf(o)}`);
}

function index(o, i) {
  if (Array.isArray(o)) {
    if (typeOf(i) !== 'int') return err('list index must be an int');
    if (i < 0 || i >= o.length) return err(`list index ${i} out of range (size ${o.length})`);
    return o[i];
  }
  if (isPlainMap(o)) {
    if (typeof i !== 'string') return err('map key must be a string');
    return Object.prototype.hasOwnProperty.call(o, i) ? o[i] : err(`missing key "${i}"`);
  }
  return err(`index on ${typeOf(o)}`);
}

function regexOf(pattern) {
  return new RegExp(`^(?:${pattern})$`, 'u');
}

function method(o, name, args) {
  const t = typeOf(o);
  const list = (x) => asItems(x);
  if (t === 'string') {
    if (name === 'size' && args.length === 0) return [...o].length;
    if (name === 'matches' && args.length === 1 && typeof args[0] === 'string') return regexOf(args[0]).test(o);
    if (name === 'lower') return o.toLowerCase();
    if (name === 'upper') return o.toUpperCase();
    if (name === 'trim') return o.trim();
    if (name === 'split' && typeof args[0] === 'string') return o.split(new RegExp(args[0], 'u'));
  }
  if (t === 'list' || t === 'set') {
    const items = list(o);
    if (name === 'size' && args.length === 0) return items.length;
    if (['hasAll', 'hasAny', 'hasOnly'].includes(name)) {
      const other = list(args[0]);
      if (!other) return err(`${name} needs a list or set`);
      if (name === 'hasAll') return other.every((x) => items.some((y) => eq(x, y)));
      if (name === 'hasAny') return other.some((x) => items.some((y) => eq(x, y)));
      return items.every((x) => other.some((y) => eq(x, y)));
    }
    if (t === 'list') {
      if (name === 'concat') {
        if (!Array.isArray(args[0])) return err('concat needs a list');
        return [...items, ...args[0]];
      }
      if (name === 'join' && typeof args[0] === 'string') return items.join(args[0]);
      if (name === 'toSet') return new RSet(dedupe(items));
      if (name === 'removeAll') {
        const other = list(args[0]);
        return items.filter((x) => !other.some((y) => eq(x, y)));
      }
    }
    if (t === 'set') {
      const other = list(args[0]);
      if (name === 'union') return new RSet(dedupe([...items, ...other]));
      if (name === 'intersection') return new RSet(items.filter((x) => other.some((y) => eq(x, y))));
      if (name === 'difference') return new RSet(items.filter((x) => !other.some((y) => eq(x, y))));
    }
  }
  if (t === 'map') {
    if (name === 'keys' && args.length === 0) return Object.keys(o);
    if (name === 'values' && args.length === 0) return Object.values(o);
    if (name === 'size' && args.length === 0) return Object.keys(o).length;
    if (name === 'get' && args.length === 2) {
      const key = args[0];
      if (typeof key === 'string') return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : args[1];
      if (Array.isArray(key)) {
        let cur = o;
        for (const k of key) {
          if (!isPlainMap(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return args[1];
          cur = cur[k];
        }
        return cur;
      }
      return err('map.get key must be a string or list');
    }
    if (name === 'diff' && args.length === 1) {
      if (!isPlainMap(args[0])) return err('diff needs a map');
      return new RMapDiff(o, args[0]);
    }
  }
  if (t === 'mapdiff') {
    const a = o.left;
    const b = o.right;
    const has = (m, k) => Object.prototype.hasOwnProperty.call(m, k);
    const added = Object.keys(a).filter((k) => !has(b, k));
    const removed = Object.keys(b).filter((k) => !has(a, k));
    const changed = Object.keys(a).filter((k) => has(b, k) && !eq(a[k], b[k]));
    const unchanged = Object.keys(a).filter((k) => has(b, k) && eq(a[k], b[k]));
    if (name === 'addedKeys') return new RSet(added);
    if (name === 'removedKeys') return new RSet(removed);
    if (name === 'changedKeys') return new RSet(changed);
    if (name === 'unchangedKeys') return new RSet(unchanged);
    if (name === 'affectedKeys') return new RSet([...added, ...removed, ...changed]);
  }
  return err(`no method ${name}/${args.length} on ${t}`);
}

// ------------------------------------------------------------------------------------------------ evaluation

class Scope {
  constructor(parent) {
    this.parent = parent;
    this.vars = new Map();
    this.fns = new Map();
  }
  lookupVar(name) {
    for (let s = this; s; s = s.parent) if (s.vars.has(name)) return { found: true, value: s.vars.get(name) };
    return { found: false };
  }
  lookupFn(name) {
    for (let s = this; s; s = s.parent) if (s.fns.has(name)) return s.fns.get(name);
    return null;
  }
}

const DB_PREFIX = ['databases', '(default)', 'documents'];

function docAt(state, path) {
  if (!(path instanceof RPath)) return err('document access needs a path');
  const segs = path.segments;
  if (segs.length < 5 || DB_PREFIX.some((s, i) => segs[i] !== s) || (segs.length - 3) % 2 !== 0) {
    return err(`bad document path ${path}`);
  }
  const docPath = segs.slice(3).join('/');
  const data = state.get(docPath);
  return data === undefined || data === null ? null : new RResource(segs[segs.length - 1], data, segs);
}

function access(ctx, kind, path) {
  const key = `${kind}:${path}`;
  ctx.opKeys.add(key);
  ctx.batch.keys.add(key);
  ctx.opCalls += 1;
}

function ev(node, scope, ctx) {
  ctx.exprs += 1;
  switch (node.k) {
    case 'lit':
      return node.v;
    case 'var': {
      if (node.name === 'request') return ctx.request;
      if (node.name === 'resource') return ctx.resource;
      const r = scope.lookupVar(node.name);
      if (!r.found) throw new Error(`unknown variable ${node.name} at line ${node.line}`);
      return r.value;
    }
    case 'list': {
      const vals = node.items.map((x) => ev(x, scope, ctx));
      return vals.find(isErr) || vals;
    }
    case 'path': {
      const segs = [];
      for (const s of node.segs) {
        if (s.literal !== undefined) {
          segs.push(s.literal);
        } else {
          const v = ev(s.expr, scope, ctx);
          if (isErr(v)) return v;
          if (typeof v !== 'string') return err(`path interpolation of a ${typeOf(v)}`);
          segs.push(...v.split('/'));
        }
      }
      return new RPath(segs);
    }
    case 'member': {
      const o = ev(node.obj, scope, ctx);
      return isErr(o) ? o : member(o, node.name);
    }
    case 'index': {
      const o = ev(node.obj, scope, ctx);
      if (isErr(o)) return o;
      const i = ev(node.idx, scope, ctx);
      return isErr(i) ? i : index(o, i);
    }
    case 'slice': {
      const o = ev(node.obj, scope, ctx);
      const a = ev(node.a, scope, ctx);
      const b = ev(node.b, scope, ctx);
      if (isErr(o)) return o;
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      if (!Array.isArray(o) || typeOf(a) !== 'int' || typeOf(b) !== 'int' || a < 0 || b > o.length || a > b) {
        return err('bad slice');
      }
      return o.slice(a, b);
    }
    case 'not': {
      const v = ev(node.e, scope, ctx);
      if (isErr(v)) return v;
      return typeof v === 'boolean' ? !v : err('! of a non-bool');
    }
    case 'neg': {
      const v = ev(node.e, scope, ctx);
      if (isErr(v)) return v;
      return typeof v === 'number' ? -v : err('- of a non-number');
    }
    case 'and': {
      const l = ev(node.l, scope, ctx);
      if (l === false) return false;
      const r = ev(node.r, scope, ctx);
      if (l === true) return typeof r === 'boolean' || isErr(r) ? r : err('&& of a non-bool');
      if (r === false) return false;
      return isErr(l) ? l : err('&& of a non-bool');
    }
    case 'or': {
      const l = ev(node.l, scope, ctx);
      if (l === true) return true;
      const r = ev(node.r, scope, ctx);
      if (l === false) return typeof r === 'boolean' || isErr(r) ? r : err('|| of a non-bool');
      if (r === true) return true;
      return isErr(l) ? l : err('|| of a non-bool');
    }
    case 'tern': {
      const c = ev(node.c, scope, ctx);
      if (isErr(c)) return c;
      if (typeof c !== 'boolean') return err('?: condition is not a bool');
      return ev(c ? node.t : node.e, scope, ctx);
    }
    case 'is': {
      const v = ev(node.e, scope, ctx);
      return isErr(v) ? v : isType(v, node.type);
    }
    case 'bin': {
      const l = ev(node.l, scope, ctx);
      if (isErr(l)) return l;
      const r = ev(node.r, scope, ctx);
      if (isErr(r)) return r;
      switch (node.op) {
        case '==':
          return eq(l, r);
        case '!=':
          return !eq(l, r);
        case '<':
        case '<=':
        case '>':
        case '>=':
          return compare(node.op, l, r);
        case 'in':
          return contains(r, l);
        case '+':
          if (typeof l === 'number' && typeof r === 'number') return l + r;
          if (typeof l === 'string' && typeof r === 'string') return l + r;
          return err(`+ of ${typeOf(l)} and ${typeOf(r)}`);
        case '-':
          return typeof l === 'number' && typeof r === 'number' ? l - r : err('- of non-numbers');
        case '*':
          return typeof l === 'number' && typeof r === 'number' ? l * r : err('* of non-numbers');
        case '%':
          return typeOf(l) === 'int' && typeOf(r) === 'int' && r !== 0 ? l % r : err('bad %');
        case '/':
          return typeof l === 'number' && typeof r === 'number' && r !== 0 ? l / r : err('bad /');
        default:
          return err(`unknown operator ${node.op}`);
      }
    }
    case 'call': {
      const args = node.args.map((a) => ev(a, scope, ctx));
      const fn = scope.lookupFn(node.name);
      const bad = args.find(isErr);
      if (fn) {
        if (bad) return bad;
        ctx.depth += 1;
        ctx.maxDepth = Math.max(ctx.maxDepth, ctx.depth);
        const fscope = new Scope(fn.scope);
        fn.def.params.forEach((p, i) => fscope.vars.set(p, args[i]));
        for (const l of fn.def.lets) fscope.vars.set(l.name, ev(l.expr, fscope, ctx));
        const result = ev(fn.def.ret, fscope, ctx);
        ctx.depth -= 1;
        return result;
      }
      if (bad) return bad;
      switch (node.name) {
        case 'get':
          access(ctx, 'get', args[0]);
          return docAt(ctx.before, args[0]);
        case 'exists': {
          access(ctx, 'get', args[0]);
          const d = docAt(ctx.before, args[0]);
          return isErr(d) ? d : d !== null;
        }
        case 'getAfter':
          access(ctx, 'getAfter', args[0]);
          return docAt(ctx.after, args[0]);
        case 'existsAfter': {
          access(ctx, 'getAfter', args[0]);
          const d = docAt(ctx.after, args[0]);
          return isErr(d) ? d : d !== null;
        }
        case 'string':
          return toRulesString(args[0]);
        case 'int':
          return toRulesInt(args[0]);
        case 'float':
          return typeof args[0] === 'number' ? args[0] : err('float()');
        default:
          throw new Error(`unknown function ${node.name} at line ${node.line}`);
      }
    }
    case 'mcall': {
      const o = ev(node.obj, scope, ctx);
      const args = node.args.map((a) => ev(a, scope, ctx));
      if (isErr(o)) return o;
      const bad = args.find(isErr);
      if (bad) return bad;
      return method(o, node.name, args);
    }
    default:
      throw new Error(`unknown node ${node.k}`);
  }
}

function collectAllows(body, scope, segments) {
  const out = [];
  for (const m of body.matches) {
    const bound = new Scope(scope);
    let i = 0;
    let ok = true;
    for (const p of m.pattern) {
      if (p.literal !== undefined) {
        if (segments[i] !== p.literal) {
          ok = false;
          break;
        }
        i += 1;
      } else if (p.rest) {
        bound.vars.set(p.variable, new RPath(segments.slice(i)));
        i = segments.length;
      } else {
        if (i >= segments.length) {
          ok = false;
          break;
        }
        bound.vars.set(p.variable, segments[i]);
        i += 1;
      }
    }
    if (!ok) continue;
    for (const f of m.functions) bound.fns.set(f.name, { def: f, scope: bound });
    if (i === segments.length) out.push(...m.allows.map((allow) => ({ allow, scope: bound })));
    else out.push(...collectAllows(m, bound, segments.slice(i)));
  }
  return out;
}

const EXPAND = { read: ['get', 'list'], write: ['create', 'update', 'delete'] };

function covers(allow, methodName) {
  return allow.methods.some((m) => m === methodName || (EXPAND[m] || []).includes(methodName));
}

/** Every allow statement of the rules (line and methods), in source order. */
function listAllows(body, out = []) {
  for (const a of body.allows) out.push({ line: a.line, methods: [...a.methods] });
  for (const m of body.matches) listAllows(m, out);
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Compiles the rules text.
 * @param {string} text
 * @returns {{ version: string, staticReport: object, allows: { line: number, methods: string[] }[], newBatch(): object,
 *   evaluate(req: object): { allowed: boolean, reason: string, opAccess: number, opCalls: number, exprs: number,
 *     line: number|null, maxDepth: number } }}
 */
export function compileRules(text) {
  const ast = new Parser(lex(text)).parseFile();
  const staticReport = staticCheck(ast);
  const allows = listAllows(ast);
  const root = new Scope(null);
  for (const f of ast.functions) root.fns.set(f.name, { def: f, scope: root });

  function newBatch() {
    return { keys: new Set(), callsSum: 0, accessSum: 0, exprs: 0 };
  }

  function evaluate(req) {
    const { method: methodName, path, uid, time, resourceData = null, requestData = null, before, after, batch } = req;
    const segments = [...DB_PREFIX, ...path.split('/')];
    const ctx = {
      request: new RStruct({
        auth: uid ? new RStruct({ uid, token: new RStruct({}) }) : null,
        time: new RTimestamp(time),
        method: methodName,
        path: new RPath(segments),
        resource: requestData ? new RResource(segments[segments.length - 1], requestData, segments) : null,
      }),
      resource: resourceData ? new RResource(segments[segments.length - 1], resourceData, segments) : null,
      before,
      after,
      batch: batch || newBatch(),
      opKeys: new Set(),
      opCalls: 0,
      exprs: 0,
      depth: 0,
      maxDepth: 0,
    };
    const candidates = collectAllows(ast, root, segments).filter((c) => covers(c.allow, methodName));
    const reasons = [];
    let allowedBy = null;
    for (const c of candidates) {
      const v = ev(c.allow.cond, c.scope, ctx);
      if (v === true) {
        allowedBy = c.allow.line;
        break;
      }
      reasons.push(`line ${c.allow.line}: ${isErr(v) ? `error (${v.message})` : JSON.stringify(v)}`);
    }
    ctx.batch.callsSum += ctx.opCalls;
    ctx.batch.accessSum += ctx.opKeys.size;
    ctx.batch.exprs += ctx.exprs;
    return {
      allowed: allowedBy !== null,
      line: allowedBy,
      reason: candidates.length === 0 ? 'no allow statement for this method' : reasons.join('; '),
      opAccess: ctx.opKeys.size,
      opCalls: ctx.opCalls,
      exprs: ctx.exprs,
      maxDepth: ctx.maxDepth,
    };
  }

  return { version: ast.version, staticReport, allows, newBatch, evaluate };
}
