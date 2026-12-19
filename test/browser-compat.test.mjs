/**
 * Browser-half compatibility tests for client.js.
 *
 * The test loads client.js inside a fresh VM context, removes the newer
 * ECMAScript built-ins and simulates the broken dsh-resource: URL parser, then
 * drives the polyfills through the same interface DSH uses. A second run on a
 * context with native implementations asserts they are left untouched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deepEqual as looseDeepEqual } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');

// APIs the PDF viewer / preview surface needs on older WebViews.
const MODERN_APIS = [
  [ 'Map.prototype', [ 'getOrInsert', 'getOrInsertComputed' ] ],
  [ 'WeakMap.prototype', [ 'getOrInsert', 'getOrInsertComputed' ] ],
  [ 'Math', [ 'sumPrecise' ] ],
  [ 'RegExp', [ 'escape' ] ],
  [ 'Promise', [ 'try', 'withResolvers' ] ],
  [ 'Array.prototype', [ 'toReversed' ] ],
  [ 'AbortSignal', [ 'any' ] ],
  [ 'Uint8Array', [ 'fromBase64', 'fromHex' ] ],
  [ 'Uint8Array.prototype', [ 'toBase64', 'toHex', 'setFromBase64', 'setFromHex' ] ],
];

// What the standard RegExp.escape produces for a single ASCII alphanumeric:
// "\\x" followed by its two hex digits (for example A -> \x41).
function escapeCodes(ch) {
  return Array.from('\\x' + ch.charCodeAt(0).toString(16)).map((c) => c.charCodeAt(0).toString(16)).join(' ');
}

function removeModernApis(ctx) {
  let removed = 0;
  for (const [container, names] of MODERN_APIS) {
    const target = vm.runInContext(container, ctx);
    for (const name of names) {
      try {
        if (delete target[name]) removed++;
      } catch { /* non-configurable: already absent */ }
    }
  }
  return removed;
}

/**
 * Build a context that looks like an old WebView: the new APIs are gone and
 * URL.hostname returns '' for dsh-resource: addresses (as ArkWeb does for
 * non-special schemes). URL.href/pathname keep native behavior.
 */
function createLegacyContext() {
  const ctx = vm.createContext({ console, AbortController, AbortSignal, URL, Blob });
  vm.runInContext(`
    globalThis.window = globalThis;
    globalThis.__ModuleLoader__ = { load(registration) { globalThis.__registration = registration; } };
  `, ctx);
  const removed = removeModernApis(ctx);
  const NativeURL = ctx.URL;
  const desc = Object.getOwnPropertyDescriptor(NativeURL.prototype, 'hostname');
  const nativeGet = desc.get;
  const nativeSet = desc.set;
  Object.defineProperty(NativeURL.prototype, 'hostname', {
    get() {
      const value = nativeGet.call(this);
      return this.protocol === 'dsh-resource:' ? '' : value;
    },
    set: nativeSet,
    enumerable: desc.enumerable,
    configurable: true,
  });
  return { ctx, removed };
}

function loadClient(ctx) {
  vm.runInContext(clientSource, ctx, { filename: 'client.js' });
}

test('compat: legacy WebView gets missing standard APIs and dsh-resource hostname', () => {
  const { ctx, removed } = createLegacyContext();
  assert.ok(removed > 0, 'the VM context should start without the new APIs');
  // Sanity: broken engine really fails before the plugin is loaded.
  assert.equal(vm.runInContext("new URL('dsh-resource://file/session/s/a.md').hostname", ctx), '');
  assert.throws(() => vm.runInContext('new Map().getOrInsertComputed(1, () => 1)', ctx), (e) => e.name === 'TypeError');

  const before = vm.runInContext(`({
    https: new URL('https://Example.com:8443/a?b=1#c').href,
    httpsHost: new URL('https://Example.com:8443/a?b=1#c').hostname,
    customHost: new URL('custom://host:123/a').hostname,
    resourcePath: new URL('dsh-resource://file/session/s/a%20b.md?x=1#f').pathname,
  })`, ctx);
  loadClient(ctx);

  assert.equal(vm.runInContext('typeof Map.prototype.getOrInsert', ctx), 'function');
  assert.equal(vm.runInContext('typeof Map.prototype.getOrInsertComputed', ctx), 'function');
  assert.equal(vm.runInContext('typeof WeakMap.prototype.getOrInsertComputed', ctx), 'function');
  assert.equal(vm.runInContext('typeof Math.sumPrecise', ctx), 'function');
  assert.equal(vm.runInContext('typeof RegExp.escape', ctx), 'function');
  assert.equal(vm.runInContext('typeof Promise.try', ctx), 'function');
  assert.equal(vm.runInContext('typeof Promise.withResolvers', ctx), 'function');
  assert.equal(vm.runInContext('typeof Array.prototype.toReversed', ctx), 'function');
  assert.equal(vm.runInContext('typeof AbortSignal.any', ctx), 'function');
  for (const name of [ 'fromBase64', 'fromHex' ]) assert.equal(vm.runInContext(`typeof Uint8Array.${name}`, ctx), 'function');
  for (const name of [ 'toBase64', 'toHex', 'setFromBase64', 'setFromHex' ]) {
    assert.equal(vm.runInContext(`typeof Uint8Array.prototype.${name}`, ctx), 'function');
  }

  // Plugin registration still works after installing the compat layer.
  const registration = vm.runInContext('__registration', ctx);
  assert.equal(registration.id, 'dsh-plugin-phone-remote');
  assert.equal(typeof registration.factory, 'function');

  // dsh-resource hostname is repaired (lowercased), while every other URL
  // and the other properties stay native.
  const after = vm.runInContext(`(() => {
    const r = new URL('dsh-resource://File/session/s/a%20b.md?x=1#f');
    const plain = new URL('dsh-resource://file/probe');
    return {
      href: r.href, hostname: r.hostname, pathname: r.pathname, protocol: r.protocol, host: r.host,
      plain: plain.hostname,
      https: new URL('https://Example.com:8443/a?b=1#c').href,
      httpsHost: new URL('https://Example.com:8443/a?b=1#c').hostname,
      customHost: new URL('custom://host:123/a').hostname,
      relative: new URL('a/b', 'https://example.com/x/y').href,
      blob: new URL('blob:https://example.com/xyz').href,
    };
  })()`, ctx);
  assert.equal(after.hostname, 'file');
  assert.equal(after.plain, 'file');
  assert.equal(after.pathname, before.resourcePath, 'pathname stays whatever the engine parsed');
  assert.equal(after.protocol, 'dsh-resource:');
  assert.equal(after.href, 'dsh-resource://File/session/s/a%20b.md?x=1#f');
  assert.equal(after.httpsHost, before.httpsHost);
  assert.equal(after.customHost, before.customHost);
});

test('compat: normal engines keep their native implementations untouched', () => {
  // Fresh context with all native APIs available (Node 26 ships them).
  const ctx = vm.createContext({ console, AbortController, AbortSignal, URL, Blob });
  vm.runInContext('globalThis.window = globalThis; globalThis.__ModuleLoader__ = { load(registration) { globalThis.__registration = registration; } };', ctx);
  const names = [
    'Map.prototype.getOrInsertComputed', 'Map.prototype.getOrInsert',
    'Math.sumPrecise', 'RegExp.escape', 'Promise.try', 'Promise.withResolvers',
    'AbortSignal.any', 'Array.prototype.toReversed', 'Uint8Array.fromBase64',
    'Uint8Array.prototype.toBase64', 'Uint8Array.prototype.toHex',
    'Uint8Array.fromHex', 'Uint8Array.prototype.setFromBase64', 'Uint8Array.prototype.setFromHex',
  ];
  const present = names.filter((name) => typeof vm.runInContext(`typeof ${name}`, ctx) === 'string' && vm.runInContext(`typeof ${name}`, ctx) === 'function');
  if (present.length === 0) return; // too old a Node to assert native identity; covered by legacy test above
  const snapshot = `(${JSON.stringify(present)})`;
  const before = vm.runInContext(`(() => { const out = {}; for (const n of ${snapshot}) { let o = globalThis; const parts = n.split('.'); for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]]; const d = Object.getOwnPropertyDescriptor(o, parts[parts.length - 1]); out[n] = d && { value: d.value, get: d.get, enumerable: d.enumerable, writable: d.writable, configurable: d.configurable }; } return out; })()`, ctx);
  loadClient(ctx);
  const after = vm.runInContext(`(() => { const out = {}; for (const n of ${snapshot}) { let o = globalThis; const parts = n.split('.'); for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]]; const d = Object.getOwnPropertyDescriptor(o, parts[parts.length - 1]); out[n] = d && { value: d.value, get: d.get, enumerable: d.enumerable, writable: d.writable, configurable: d.configurable }; } return out; })()`, ctx);
  for (const name of present) {
    assert.equal(after[name].value, before[name].value, `${name} must not be replaced on a modern engine`);
    assert.equal(after[name].enumerable, before[name].enumerable);
  }
  // Nothing is installed when everything already exists.
  assert.equal(vm.runInContext('typeof Worker', ctx), 'undefined', 'Worker must not be wrapped when no API was installed');
  assert.equal(vm.runInContext('typeof globalThis.__dshPhoneRemoteOriginalWorker', ctx), 'undefined');
});

test('compat: installing twice is idempotent and worker prelude is self-contained', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  const names = [
    'Map.prototype.getOrInsert', 'Map.prototype.getOrInsertComputed', 'Math.sumPrecise',
    'RegExp.escape', 'Promise.try', 'Promise.withResolvers', 'AbortSignal.any',
    'Array.prototype.toReversed', 'Uint8Array.fromBase64', 'Uint8Array.fromHex',
    'Uint8Array.prototype.toBase64', 'Uint8Array.prototype.setFromBase64',
  ];
  const first = vm.runInContext(`(() => { const o = {}; for (const n of ${JSON.stringify(names)}) { let v = globalThis; for (const p of n.split('.')) v = v[p]; o[n] = v; } return o; })()`, ctx);
  vm.runInContext(clientSource, ctx);
  const second = vm.runInContext(`(() => { const o = {}; for (const n of ${JSON.stringify(names)}) { let v = globalThis; for (const p of n.split('.')) v = v[p]; o[n] = v; } return o; })()`, ctx);
  for (const name of names) assert.equal(second[name], first[name], `${name} should not be redefined`);
  // Methods are non-enumerable like native built-ins.
  assert.equal(vm.runInContext("Object.prototype.propertyIsEnumerable.call(Map.prototype, 'getOrInsert')", ctx), false);
  assert.equal(vm.runInContext("Object.prototype.propertyIsEnumerable.call(Uint8Array.prototype, 'toBase64')", ctx), false);
});

test('compat: Map.getOrInsert* follows the standard upsert behavior', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(vm.runInContext(`(() => {
    const r = {};
    const m = new Map([['a', 1]]);
    let calls = 0;
    r.existingNoCallback = [m.getOrInsertComputed('a', () => { calls++; return 9; }), calls, m.size];
    r.computed = [m.getOrInsertComputed('b', (k) => { calls++; return k + '!'; }), m.get('b'), calls];
    r.plain = [m.getOrInsert('c', 3), m.getOrInsert('c', 4), m.size];
    const undef = new Map([['u', undefined]]);
    r.storedUndefined = [undef.getOrInsert('u', 7), undef.getOrInsertComputed('u', () => 8), undef.size];
    try { m.getOrInsertComputed('a', null); r.badExisting = 'no-throw'; } catch (e) { r.badExisting = e.constructor.name; }
    try { m.getOrInsertComputed('z', 5); r.badMissing = 'no-throw'; } catch (e) { r.badMissing = e.constructor.name; }
    r.afterBadMissing = m.has('z');
    try { m.getOrInsertComputed('t', () => { throw new RangeError('boom'); }); } catch (e) { r.throwType = e.constructor.name; }
    r.afterThrow = m.has('t');
    try { Map.prototype.getOrInsert.call({}, 'k', 1); r.brand = 'no-throw'; } catch (e) { r.brand = e.constructor.name; }
    try { Map.prototype.getOrInsertComputed.call({}, 'k', () => 1); r.brand2 = 'no-throw'; } catch (e) { r.brand2 = e.constructor.name; }
    const neg = new Map(); let seen;
    neg.getOrInsertComputed(-0, (k) => { seen = k; return 1; });
    r.negZero = [Object.is(seen, -0), Object.is([...neg.keys()][0], -0)];
    return r;
  })()`, ctx), {
    existingNoCallback: [ 1, 0, 1 ],
    computed: [ 'b!', 'b!', 1 ],
    plain: [ 3, 3, 3 ],
    storedUndefined: [ undefined, undefined, 1 ],
    badExisting: 'TypeError',
    badMissing: 'TypeError',
    afterBadMissing: false,
    throwType: 'RangeError',
    afterThrow: false,
    brand: 'TypeError',
    brand2: 'TypeError',
    negZero: [ false, false ],
  });
});

test('compat: Math.sumPrecise is exact and correctly rounded', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(vm.runInContext(`(() => {
    const f = (a) => { try { const v = Math.sumPrecise(a); return Object.is(v, -0) ? '-0' : (Number.isNaN(v) ? 'NaN' : String(v)); } catch (e) { return 'ERR ' + e.name; } };
    return [
      f([]), f([0]), f([-0]), f([-0, -0]), f([0, -0]), f([-0, 0]),
      f([1, -1]), f([-0, 1, -1]), f([1, -1, -0]), f([1e20, 0.1, -1e20]),
      f([1e16, 1, 1e16]), f([1e308, 1e308]), f([-1e308, -1e308]),
      f([5e-324]), f([5e-324, 5e-324]), f([0.1, 0.2, 0.3]), f([1, 2, 3]),
      f([2 ** 53, 1, -(2 ** 53)]), f([2 ** 54, 2]), f([2 ** 54, 3]), f([2 ** 53 + 1, 1]),
      f([NaN]), f([NaN, 1]), f([Infinity]), f([-Infinity]), f([Infinity, -Infinity]),
      f([Infinity, 1]), f([-Infinity, -5]), f([-1e-300, 1e300]), f([0.1, 0.2, 0.3]),
      f(new Set([1, 2, 3])), f(new Float64Array([1, 2])), f([1, '2']),
      f([1e308, 1e308, -1e308]), f([2 ** -1074, 2 ** -1074, 2 ** -1074]),
    ];
  })()`, ctx), [
    '-0', '0', '-0', '-0', '0', '0',
    '0', '0', '0', '0.1',
    '20000000000000000', 'Infinity', '-Infinity',
    '5e-324', '1e-323', '0.6', '6',
    '1', '18014398509481984', '18014398509481988', '9007199254740992',
    'NaN', 'NaN', 'Infinity', '-Infinity', 'NaN',
    'Infinity', '-Infinity', '1e+300', '0.6',
    '6', '3', 'ERR TypeError',
    '1e+308', '1.5e-323',
  ]);
  // Callback-error style: non-iterable and non-number items throw, and
  // iterator closing must happen (for..of handles that).
  assert.throws(() => vm.runInContext('Math.sumPrecise(null)', ctx), (e) => e.name === 'TypeError');
  assert.throws(() => vm.runInContext('Math.sumPrecise(12)', ctx), (e) => e.name === 'TypeError');
  assert.throws(() => vm.runInContext("Math.sumPrecise([1n])", ctx), (e) => e.name === 'TypeError');
  assert.throws(() => vm.runInContext("Math.sumPrecise('abc')", ctx), (e) => e.name === 'TypeError');
  assert.throws(() => vm.runInContext('Math.sumPrecise([new Number(1)])', ctx), (e) => e.name === 'TypeError');
  assert.equal(vm.runInContext(`(() => { let closed = 0; const it = { [Symbol.iterator]() { let i = 0; return { next() { return i < 3 ? { done: false, value: [1, 2, 3][i++] } : { done: true }; }, return() { closed++; return { done: true }; } }; } }; try { Math.sumPrecise(it) } catch (e) {} return closed; })()`, ctx), 0, 'native Math.sumPrecise (Chromium 148) does not close the iterator when an item is rejected');
});

test('compat: RegExp.escape matches the standard output', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(vm.runInContext(`(() => {
    const codes = (s) => RegExp.escape(s).split('').map((c) => c.charCodeAt(0).toString(16));
    const out = [];
    for (let c = 0; c < 128; c++) out.push(codes(String.fromCharCode(c)).join(' '));
    return out;
  })()`, ctx), [
    '0','1','2','3','4','5','6','7','8','5c 74','5c 6e','5c 76','5c 66','5c 72','e','f','10','11','12','13','14','15','16','17','18','19','1a','1b','1c','1d','1e','1f',
    '5c 78 32 30','5c 78 32 31','5c 78 32 32','5c 78 32 33','5c 24','5c 78 32 35','5c 78 32 36','5c 78 32 37','5c 28','5c 29','5c 2a','5c 2b','5c 78 32 63','5c 78 32 64','5c 2e','5c 2f',
    ...'0123456789'.split('').map((c) => escapeCodes(c)),
    '5c 78 33 61','5c 78 33 62','5c 78 33 63','5c 78 33 64','5c 78 33 65','5c 3f','5c 78 34 30',
    ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => escapeCodes(c)),
    '5c 5b','5c 5c','5c 5d','5c 5e','5f','5c 78 36 30',
    ...'abcdefghijklmnopqrstuvwxyz'.split('').map((c) => escapeCodes(c)),
    '5c 7b','5c 7c','5c 7d','5c 78 37 65','7f',
  ]);
  looseDeepEqual(vm.runInContext(`(() => {
    const codes = (s) => RegExp.escape(s).split('').map((c) => c.charCodeAt(0).toString(16)).join(' ');
    return [
      codes('0a.b'), codes('a0.b'), codes('_a.b'), codes(' a.b'), codes('.abc'),
      codes('a/b'), codes('\\ud83c\\udf40'), codes('a\\ud800b'), codes('\\udc00'),
      codes('\\u00a0x'), codes('\\u1680x'), codes('\\u2000x'), codes('\\u2028x'), codes('\\u202fx'),
      codes('\\u205fx'), codes('\\u3000x'), codes('\\ufeffx'), codes('\\u200bx'), codes('\\u0085x'),
      (() => { try { RegExp.escape(123); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { RegExp.escape({ toString() { return 'abc'; } }); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { RegExp.escape(new String('abc')); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
    ];
  })()`, ctx), [
    '5c 78 33 30 61 5c 2e 62',
    '5c 78 36 31 30 5c 2e 62',
    '5f 61 5c 2e 62',
    '5c 78 32 30 61 5c 2e 62',
    '5c 2e 61 62 63',
    '5c 78 36 31 5c 2f 62',
    'd83c df40',
    '5c 78 36 31 5c 75 64 38 30 30 62',
    '5c 75 64 63 30 30',
    '5c 78 61 30 78',
    '5c 75 31 36 38 30 78',
    '5c 75 32 30 30 30 78',
    '5c 75 32 30 32 38 78',
    '5c 75 32 30 32 66 78',
    '5c 75 32 30 35 66 78',
    '5c 75 33 30 30 30 78',
    '5c 75 66 65 66 66 78',
    '200b 78',
    '85 78',
    'TypeError', 'TypeError', 'TypeError',
  ]);
  // The escaped text must match the literal string and survive being used
  // after another escape sequence (leading hex escape, backslash).
  assert.equal(vm.runInContext(`(() => {
    const samples = ['a.b*c', '\\\\d+[x]', '0abc', 'a/b?', '\\ud83c\\udf40\\u00a0'];
    return samples.every((s) => new RegExp('^' + RegExp.escape(s) + '$').test(s));
  })()`, ctx), true);
  assert.equal(vm.runInContext(`(() => { try { new RegExp('\\\\0' + RegExp.escape('1a')).test('\\x001a'); return true; } catch (e) { return false; } })()`, ctx), true);
});

test('compat: Promise.try and Promise.withResolvers', async () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(await vm.runInContext(`(async () => {
    const log = [];
    const p = Promise.try((a, b) => { log.push('called'); return a + b; }, 1, 2);
    log.push('returned');
    const r = [log.join(','), await p];
    let bad;
    try { await Promise.try(123); bad = 'no-reject'; } catch (e) { bad = e.constructor.name; }
    r.push(bad);
    try { await Promise.try(() => { throw new RangeError('x'); }); bad = 'no-reject'; } catch (e) { bad = e.constructor.name; }
    r.push(bad);
    class Sub extends Promise {}
    const sp = Sub.try(() => 5);
    r.push(sp instanceof Sub, await sp);
    r.push(await Promise.try(() => ({ then(res) { res(42); } })));
    r.push(await Promise.try(() => Promise.reject(new RangeError('rj'))).then(() => 'ok', (e) => e.constructor.name));
    const { promise, resolve, reject } = (() => { const d = Promise.withResolvers(); return d; })();
    r.push(promise instanceof Promise, typeof resolve, typeof reject);
    resolve('resolved'); r.push(await promise);
    const d2 = Promise.withResolvers.call(Sub);
    r.push(d2.promise instanceof Sub);
    return r;
  })()`, ctx), [
    'called,returned', 3, 'TypeError', 'RangeError', true, 5, 42, 'RangeError',
    true, 'function', 'function', 'resolved', true,
  ]);
});

test('compat: AbortSignal.any and Array.prototype.toReversed', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(vm.runInContext(`(() => {
    const a = new AbortController(), b = new AbortController(), c = new AbortController();
    const s = AbortSignal.any([a.signal, b.signal]);
    const r = [s instanceof AbortSignal, s.aborted, s === a.signal];
    a.abort('a-reason');
    r.push(s.aborted, s.reason, b.signal.aborted);
    b.abort('b-reason');
    r.push(s.reason);
    const d = new AbortController(); d.abort('first');
    const e = new AbortController(); e.abort('second');
    const pre = AbortSignal.any([d.signal, e.signal]);
    r.push(pre.aborted, pre.reason, pre === d.signal);
    const empty = AbortSignal.any([]);
    r.push(empty.aborted, empty instanceof AbortSignal);
    let bad = 0; for (const x of [null, [null], 'x', 1]) { try { AbortSignal.any(x); } catch (err) { bad++; } }
    r.push(bad);
    r.push(AbortSignal.any.length);
    const arr = [1, 2, 3]; const rev = arr.toReversed();
    r.push(arr.join(','), rev.join(','), Object.prototype.toString.call(rev));
    const sparse = [1, , 3].toReversed();
    r.push(Object.keys(sparse).join(','), 1 in sparse);
    let revBad = 0; for (const x of [null, undefined]) { try { Array.prototype.toReversed.call(x); } catch (err) { revBad++; } }
    r.push(revBad);
    return r;
  })()`, ctx), [
    true, false, false, true, 'a-reason', false, 'a-reason',
    true, 'first', false, false, true, 4, 1,
    '1,2,3', '3,2,1', '[object Array]', '0,1,2', true, 2,
  ]);
  // Abort must propagate asynchronously to event listeners too.
  return vm.runInContext(`new Promise((resolve) => {
    const up = new AbortController();
    let fired = 0;
    AbortSignal.any([up.signal]).addEventListener('abort', () => { fired++; resolve(fired); });
    up.abort('x');
  })`, ctx).then((fired) => assert.equal(fired, 1));
});

test('compat: Uint8Array base64 / hex codecs follow the standard', () => {
  const { ctx } = createLegacyContext();
  loadClient(ctx);
  looseDeepEqual(vm.runInContext(`(() => {
    const enc = (a, o) => new Uint8Array(a).toBase64(o);
    const dec = (s, o) => { try { return Array.from(Uint8Array.fromBase64(s, o)); } catch (e) { return 'ERR ' + e.constructor.name; } };
    const hx = (a) => new Uint8Array(a).toHex();
    const r = {};
    r.enc = [
      enc([0, 1, 2, 250, 251, 252, 253, 254, 255, 104, 105]),
      enc([0, 1, 2, 250, 251], { alphabet: 'base64url' }),
      enc([0, 1, 2, 250, 251], { omitPadding: true }),
      enc([0, 1, 2, 250, 251], { alphabet: 'base64url', omitPadding: true }),
      enc([0, 1, 2, 250, 251], { alphabet: 'base64' }),
      enc([104]), enc([104], { alphabet: 'base64url' }), enc([104], { alphabet: 'base64url', omitPadding: true }),
      enc([2]), enc([2], { alphabet: 'base64url' }),
      enc([]), enc([], { alphabet: 'base64url' }), enc([], { omitPadding: true }),
      enc([251, 255], { omitPadding: 0 }), enc([251, 255], { omitPadding: 'x' }),
      enc([0, 1, 250, 255].length ? [0, 1, 250, 255] : []),
    ];
    r.enc.push(hx([0, 1, 15, 16, 127, 128, 254, 255]), hx([]), new Uint8Array([0, 1, 2, 250, 255]).subarray(1, 3).toHex());
  const entries = [ [ '', undefined ], [ 'aGVsbG8=', undefined ], [ 'aGVsbG8', undefined ], [ 'aGVsbG8==', undefined ], [ 'aGVsbG8===', undefined ], [ 'aGVsbG8=', { omitPadding: true } ], [ 'aGVsbG8', { omitPadding: true } ], [ 'aGVsbG8', { lastChunkHandling: 'strict' } ], [ 'aGVsbG8=', { lastChunkHandling: 'strict' } ], [ 'aGVs bG8=', undefined ], [ 'aGVsbG8=\\n', undefined ], [ 'aGVsbG8\\u000b=', undefined ], [ 'aGVsbG8\\u00a0=', undefined ], [ 'YQ==', undefined ], [ 'YQ', undefined ], [ 'YQ=', undefined ], [ 'YQ===', undefined ], [ 'YQ==YQ==', undefined ], [ 'Y', undefined ], [ 'YQ', { lastChunkHandling: 'strict' } ], [ 'YQ=', { lastChunkHandling: 'strict' } ], [ 'YQ', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWI', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWI=', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWJj', { lastChunkHandling: 'stop-before-partial' } ], [ 'YQ=', { lastChunkHandling: 'stop-before-partial' } ], [ 'AA=', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWJj=', { lastChunkHandling: 'stop-before-partial' } ], [ '=', { lastChunkHandling: 'stop-before-partial' } ], [ '_-8=', { alphabet: 'base64url' } ], [ '+/8=', { alphabet: 'base64url' } ], [ '-_8=', undefined ], [ '+/8=', undefined ], [ 'AAEC-vs=', { alphabet: 'base64url' } ], [ 'AAEC+vs=', { alphabet: 'base64url' } ], [ 'AAEC-vs=', undefined ], [ 'AAEC-vs', { alphabet: 'base64url' } ], [ 'A', undefined ], [ 'A=', undefined ], [ 'AA=', undefined ], [ 'AAA=', undefined ], [ 'AAAA=', undefined ], [ 'AAAA==', undefined ], [ 'AA==', undefined ], [ 'AAA', undefined ], [ 'AAE', undefined ], [ 'AAF', undefined ], [ 'AAB', undefined ], [ 'AAEC', undefined ], [ '=AAA', undefined ], [ 'AA=A', undefined ], [ 'A A', undefined ], [ 'A\\tA\\r\\n', undefined ], [ '\\t\\n\\r ', undefined ], [ 'AB==', undefined ], [ 'AAB=', undefined ], [ 'AB==', { lastChunkHandling: 'strict' } ], [ 'AAB=', { lastChunkHandling: 'strict' } ], [ 'aGVsbG8=', { lastChunkHandling: 'stop-before-partial' } ], [ 'aGVsbG8', { lastChunkHandling: 'loose', omitPadding: true } ], [ 'aGVsbG', { lastChunkHandling: 'stop-before-partial' } ], [ 'aGVsbG8=', { alphabet: 'base64url' } ], [ '_-8=', { alphabet: 'base64url', omitPadding: true } ], [ '_-8', { alphabet: 'base64url', omitPadding: true, lastChunkHandling: 'strict' } ], [ '_-8=', { alphabet: 'base64url', lastChunkHandling: 'strict' } ], [ 'AA==\\n', undefined ], [ 'AA==A', undefined ], [ 'AA== A', undefined ], [ 'AA== =', undefined ], [ 'AAAA', { lastChunkHandling: 'stop-before-partial' } ], [ 'AAAA=', { lastChunkHandling: 'stop-before-partial' } ], [ 'AA==', { lastChunkHandling: 'strict' } ], [ 'AA', { lastChunkHandling: 'stop-before-partial' } ], [ 'YQ==', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWJjYQ=', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWJjYQ', { lastChunkHandling: 'stop-before-partial' } ], [ 'YWJj!', { lastChunkHandling: 'stop-before-partial' } ], [ 'YQ==', { alphabet: 'base64' } ] ];
    const dec2 = (s, o) => { try { return Array.from(Uint8Array.fromBase64(s, o)); } catch (e) { return 'ERR ' + e.constructor.name; } };
    r.dec = entries.map(([s, o]) => dec2(s, o));
    r.bad = [
      (() => { try { Uint8Array.fromBase64(123); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromBase64('YQ==', null); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromBase64('YQ==', { alphabet: 'x' }); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromBase64('YQ==', { lastChunkHandling: 'x' }); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { new Uint8Array([1]).toBase64({ alphabet: 'x' }); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { new Uint8Array([1]).toBase64(null); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.prototype.toBase64.call([1, 2]); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.prototype.toHex.call([1, 2]); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.prototype.toHex.call(new Uint16Array([1, 2])); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromHex(123); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromHex('0'); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
      (() => { try { Uint8Array.fromHex('zz'); return 'no-throw'; } catch (e) { return e.constructor.name; } })(),
    ];
    r.hex = [
      Array.from(Uint8Array.fromHex('')), Array.from(Uint8Array.fromHex('00')), Array.from(Uint8Array.fromHex('ff')),
      Array.from(Uint8Array.fromHex('FF')), Array.from(Uint8Array.fromHex('0102ff')), Array.from(Uint8Array.fromHex('010203')),
      Array.from(Uint8Array.fromHex('01ffAA')),
    ];
    for (const bad of ['0', 'f', '01 02', '0102\\n', '0102zz', '0g', ' ']) {
      try { Uint8Array.fromHex(bad); r.hex.push('no-throw'); } catch (e) { r.hex.push(e.constructor.name); }
    }
    const d = new Uint8Array(10);
    const sb = d.setFromBase64('aGVsbG8=', { offset: 1 });
    r.setB64 = [sb.read, sb.written, Array.from(d)];
    const d2 = new Uint8Array(10); const sb2 = d2.setFromBase64(' aGVs\\nbG8=\\n'); r.setB64ws = [sb2.read, sb2.written, Array.from(d2)];
    const d3 = new Uint8Array(5); const sb3 = d3.setFromBase64('aGVsbG8='); r.full = [sb3.read, sb3.written, Array.from(d3)];
    const d4 = new Uint8Array(4); const sb4 = d4.setFromBase64('aGVsbG8='); r.partial = [sb4.read, sb4.written, Array.from(d4)];
    const d5 = new Uint8Array(0); r.zero = [d5.setFromBase64('YQ==').read, d5.setFromBase64('!!!').written, new Uint8Array(0).setFromHex('zz').written];
    const d6 = new Uint8Array(4); const sb6 = d6.setFromBase64('YQ', { lastChunkHandling: 'stop-before-partial' }); r.stop = [sb6.read, sb6.written];
    const d7 = new Uint8Array(10); const sb7 = d7.setFromBase64('aGVsbG', { lastChunkHandling: 'stop-before-partial' }); r.stopPartial = [sb7.read, sb7.written];
    const d8 = new Uint8Array(10); const sb8 = d8.setFromBase64('YWJj  \\n', { lastChunkHandling: 'stop-before-partial' }); r.stopWs = [sb8.read, sb8.written];
    const d9 = new Uint8Array(4); const sb9 = d9.setFromBase64('YWJj  YQ', { lastChunkHandling: 'stop-before-partial' }); r.stopCap = [sb9.read, sb9.written];
    r.stopErr = [];
    for (const [str, opt] of [['YQ=', { lastChunkHandling: 'stop-before-partial' }], ['=', { lastChunkHandling: 'stop-before-partial' }], ['YWJj!', { lastChunkHandling: 'stop-before-partial' }], ['YQ=', { lastChunkHandling: 'strict' }]]) {
      const dd = new Uint8Array(10);
      try { const rr = dd.setFromBase64(str, opt); r.stopErr.push([rr.read, rr.written]); } catch (e) { r.stopErr.push(e.constructor.name); }
    }
    const h1 = new Uint8Array(10); const sh1 = h1.setFromHex('0102ff', { offset: 1 }); r.setHex = [sh1.read, sh1.written, Array.from(h1)];
    const h2 = new Uint8Array(2); const sh2 = h2.setFromHex('0102ff'); r.hexCap = [sh2.read, sh2.written, Array.from(h2)];
    r.hexErrs = [];
    for (const [str, len] of [['0', 10], ['f', 10], ['010', 10], ['01 02', 10], ['0102zz', 10], ['zz', 1], ['01zz', 1], ['0123', 1]]) {
      const hh = new Uint8Array(len);
      try { const rr = hh.setFromHex(str); r.hexErrs.push([rr.read, rr.written]); } catch (e) { r.hexErrs.push(e.constructor.name); }
    }
    class MyBytes extends Uint8Array {}
    r.sub = [new MyBytes([1, 2, 3]).toBase64(), new MyBytes([1, 2]).toHex()];
    return r;
  })()`, ctx), {
    enc: [
      'AAEC+vv8/f7/aGk=', 'AAEC-vs=', 'AAEC+vs', 'AAEC-vs', 'AAEC+vs=',
      'aA==', 'aA==', 'aA', 'Ag==', 'Ag==', '', '', '', '+/8=', '+/8', 'AAH6/w==',
      '00010f107f80feff', '', '0102',
    ],
    dec: [
      [],
      [104,101,108,108,111],
      [104,101,108,108,111],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [104,101,108,108,111],
      [104,101,108,108,111],
      'ERR SyntaxError',
      [104,101,108,108,111],
      [104,101,108,108,111],
      [104,101,108,108,111],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [97],
      [97],
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      [],
      [],
      [97,98],
      [97,98,99],
      [],
      [],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [255,239],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [251,255],
      [0,1,2,250,251],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [0,1,2,250,251],
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      [0,0],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [0],
      [0,0],
      [0,1],
      [0,1],
      [0,0],
      [0,1,2],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [0],
      [0],
      [],
      [0],
      [0,0],
      'ERR SyntaxError',
      'ERR SyntaxError',
      [104,101,108,108,111],
      [104,101,108,108,111],
      [104,101,108],
      [104,101,108,108,111],
      [255,239],
      'ERR SyntaxError',
      [255,239],
      [0],
      'ERR SyntaxError',
      'ERR SyntaxError',
      'ERR SyntaxError',
      [0,0,0],
      'ERR SyntaxError',
      [0],
      [],
      [97],
      [97,98,99],
      [97,98,99],
      'ERR SyntaxError',
      [97],
    ],
    bad: [ 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'SyntaxError', 'SyntaxError' ],
    hex: [
      [], [0], [255], [255], [1, 2, 255], [1, 2, 3], [1, 255, 170],
      'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError',
    ],
    setB64: [8, 5, [104, 101, 108, 108, 111, 0, 0, 0, 0, 0]],
    setB64ws: [11, 5, [104, 101, 108, 108, 111, 0, 0, 0, 0, 0]],
    full: [8, 5, [104, 101, 108, 108, 111]],
    partial: [4, 3, [104, 101, 108, 0]],
    zero: [0, 0, 0],
    stop: [0, 0],
    stopPartial: [4, 3],
    stopWs: [7, 3],
    stopCap: [4, 3],
    stopErr: [ [0, 0], 'SyntaxError', 'SyntaxError', 'SyntaxError' ],
    setHex: [6, 3, [1, 2, 255, 0, 0, 0, 0, 0, 0, 0]],
    hexCap: [4, 2, [1, 2]],
    hexErrs: [ 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', 'SyntaxError', [2, 1], [2, 1] ],
    sub: [ 'AQID', '0102' ],
  });
  // Native behavior from Node 26: setFromBase64 / setFromHex have no `offset`
  // option; they write from index 0. A subarray is the supported way to start
  // later, and must write into the shared buffer.
  looseDeepEqual(vm.runInContext(`(() => {
    const buf = new Uint8Array(8);
    const r = buf.subarray(3).setFromBase64('aGk=');
    const buf2 = new Uint8Array(6);
    const r2 = buf2.subarray(2).setFromHex('0102');
    return [r.read, r.written, Array.from(buf), r2.read, r2.written, Array.from(buf2)];
  })()`, ctx), [
    4, 2, [0, 0, 0, 104, 105, 0, 0, 0],
    4, 2, [0, 0, 1, 2, 0, 0],
  ]);
  // Reset and verify the real PDF path: base64 in, bytes out, hex out.
  assert.equal(vm.runInContext(`(() => {
    const src = 'JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2c+PgplbmRvYmoK';
    const bytes = Uint8Array.fromBase64(src);
    return bytes.toHex() === '255044462d312e340a312030206f626a0a3c3c2f547970652f436174616c6f673e3e0a656e646f626a0a'
      && bytes.toBase64() === src && String.fromCharCode(...bytes.slice(0, 8)) === '%PDF-1.4';
  })()`, ctx), true);
});
