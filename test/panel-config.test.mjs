/**
 * Settings panel tests for client.js: loads the plugin in a VM, renders Panel
 * through a tiny hook-aware React renderer, and drives /status, /config,
 * /config/apply, /access-code and /doctor against an in-memory mock server.
 * Covers skeleton/i18n, LAN/access states, pending & apply semantics, the
 * device card and its panel switch, the change-code modal, advanced editor
 * (validation/confirm/conflict/readonly/parse error), diagnostics, legacy
 * degradation, and copy/injection safety.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');
// --- Mini React: hooks, effects, refs, unmount cleanup, tiny DOM node -------
function createMiniReact(doc) {
  let current = null, dirty = false, rootElement = null, tree = null;
  let instances = new Map(), seen = new Set(), pending = [], refs = new Map();
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      const p = Object.assign({}, props || {});
      if (children.length === 1) p.children = children[0]; else if (children.length > 1) p.children = children;
      return { type, props: p };
    },
    useState(init) {
      const inst = current, i = inst.i++;
      if (!(i in inst.hooks)) inst.hooks[i] = typeof init === 'function' ? init() : init;
      return [inst.hooks[i], (v) => {
        const prev = inst.hooks[i], next = typeof v === 'function' ? v(prev) : v;
        if (!Object.is(next, prev)) { inst.hooks[i] = next; dirty = true; }
      }];
    },
    useRef(init) { const inst = current, i = inst.i++; if (!(i in inst.hooks)) inst.hooks[i] = { current: init }; return inst.hooks[i]; },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const inst = current, i = inst.i++, prev = inst.hooks[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, k) => d === prev.deps[k])) return;
      if (prev && typeof prev.cleanup === 'function') { try { prev.cleanup(); } catch (e) { /* ignore */ } }
      inst.hooks[i] = { deps: deps ? Array.from(deps) : null, fn, cleanup: null, pending: true };
      inst.effects.push(i);
    },
    useSyncExternalStore(_sub, get) { return get(); },
  };
  function matches(el, selector) {
    return selector.split(',').some((part) => {
      const sel = part.trim();
      if (!sel) return false;
      if (sel === '[data-modal-autofocus]' || sel === '[href]') return el.props[sel === '[href]' ? 'href' : 'data-modal-autofocus'] !== undefined;
      const tag = /^([a-z]+):not\(\[disabled\]\)$/.exec(sel);
      if (tag) return el.type === tag[1] && !el.props.disabled;
      if (sel === '[tabindex]:not([tabindex="-1"])') return el.props.tabIndex !== undefined && String(el.props.tabIndex) !== '-1';
      if (sel[0] === '.') return String(el.props.className || '').split(/\s+/).includes(sel.slice(1));
      if (sel[0] === '[' && sel.endsWith(']')) return el.props[sel.slice(1, -1)] !== undefined;
      return el.type === sel;
    });
  }
  function makeNode(type, props, children) {
    const el = {
      type, props, children, parent: null, focusCalls: 0, selectCalls: 0,
      focus() { this.focusCalls += 1; doc.activeElement = this; },
      select() { this.selectCalls += 1; },
      getAttribute(name) { const v = this.props ? this.props[name] : undefined; return v === undefined ? null : String(v); },
      scrollIntoView() {},
      contains(other) { for (let n = other; n; n = n.parent) if (n === this) return true; return false; },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const found = [];
        const visit = (node) => node.children.forEach((child) => { if (typeof child === 'object') { if (matches(child, sel)) found.push(child); visit(child); } });
        visit(this);
        return found;
      },
    };
    for (const child of children) if (typeof child === 'object') child.parent = el;
    return el;
  }
  function evalNode(node, key) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      const out = [];
      node.forEach((child, i) => { const ck = child && typeof child === 'object' && child.props && child.props.key !== undefined ? child.props.key : i; const val = evalNode(child, key + '[' + ck + ']'); if (Array.isArray(val)) out.push(...val); else if (val !== null) out.push(val); });
      return out;
    }
    const props = node.props || {};
    if (typeof node.type === 'function') {
      let inst = instances.get(key);
      if (!inst) { inst = { hooks: [], i: 0, effects: [] }; instances.set(key, inst); }
      seen.add(key);
      const outer = current;
      current = inst; inst.i = 0; inst.effects = [];
      let out;
      try { out = node.type(props); } finally { current = outer; }
      pending.push(inst);
      return evalNode(out, key + '/' + (node.type.name || 'fn'));
    }
    if (node.type === 'Fragment') return evalNode(props.children, key + '/F');
    const raw = evalNode(props.children, key + '/' + node.type);
    const children = raw === null || raw === undefined ? [] : Array.isArray(raw) ? raw.flat(Infinity).filter((c) => c !== null) : [raw];
    const el = makeNode(node.type, props, children);
    if (props.ref && typeof props.ref === 'object') { props.ref.current = el; refs.set(key, props.ref); }
    return el;
  }
  function dispose(inst) {
    for (const slot of inst.hooks) if (slot && typeof slot.cleanup === 'function') { try { slot.cleanup(); } catch (e) { /* ignore */ } slot.cleanup = null; }
  }
  async function flush() {
    for (let i = 0; i < 16; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  }
  async function render() {
    for (let iter = 0; iter < 60; iter += 1) {
      dirty = false; pending = []; seen = new Set();
      const prevRefs = refs; refs = new Map();
      tree = evalNode(rootElement, 'root');
      [...instances.entries()].forEach(([key, inst]) => { if (!seen.has(key)) { dispose(inst); instances.delete(key); } });
      for (const [key, ref] of prevRefs) if (!refs.has(key)) { try { ref.current = null; } catch (e) { /* ignore */ } }
      pending.forEach((inst) => inst.effects.forEach((i) => { const slot = inst.hooks[i]; if (slot && slot.pending) { slot.pending = false; slot.cleanup = slot.fn() || null; } }));
      await flush();
      if (!dirty) break;
    }
    return tree;
  }
  return {
    React,
    mount(Component) { rootElement = React.createElement(Component, {}); return render(); },
    render,
    async settle() { await flush(); return render(); },
    getTree() { return tree; },
    find(pred) { return walk(tree).find(pred) || null; },
  };
}
// --- Rendered tree helpers ---------------------------------------------------
function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((c) => walk(c, out)); return out; }
  out.push(node);
  (node.children || []).forEach((c) => walk(c, out));
  return out;
}
function text(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(text).join('');
  return (node.children || []).map(text).join('');
}
const all = (tree, pred) => walk(tree).filter(pred);
const hasClass = (node, cls) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls);
const byClass = (tree, cls) => all(tree, (n) => hasClass(n, cls));
const byId = (tree, id) => all(tree, (n) => n.props.id === id)[0] || null;
const byAria = (tree, label) => all(tree, (n) => n.props['aria-label'] === label);
const btn = (tree, label) => all(tree, (n) => n.type === 'button' && text(n).trim() === label)[0] || null;
const switchByLabel = (tree, label) => all(tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === label)[0] || null;
const cardTitles = (tree) => byClass(tree, 'rc-card-title').map((n) => text(n));
const card = (tree, label) => all(tree, (n) => n.type === 'section' && n.props['aria-label'] === label)[0];
const rowOf = (tree, label) => byClass(tree, 'rc-row').find((r) => text(byClass(r, 'rc-row-label')[0]) === label);
function treeStrings(tree, out = []) {
  if (typeof tree === 'string') out.push(tree);
  else if (Array.isArray(tree)) tree.forEach((v) => treeStrings(v, out));
  else if (tree && typeof tree === 'object') { treeStrings(tree.props, out); treeStrings(tree.children, out); }
  return out.join('\n');
}
// --- Fixtures and mock host server ------------------------------------------
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
const resp = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(data) });
function deferred() { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
function baseStatus() {
  return {
    version: '3.7.0', running: true, enabled: true, port: 18765, requestedPort: 18765, effectivePort: 18765,
    pairExpiresAt: new Date(Date.now() + 1800000).toISOString(),
    accessCodeEnabled: true, accessCode: '123456', accessCodeUsable: true, accessCodePublic: false,
    addresses: [
      { address: 'remote.example.test', kind: 'public', label: '自建服务器', url: 'https://remote.example.test/__remote_control__/pair#t=demo', qrSvg: '<svg viewBox="0 0 10 10"></svg>' },
      { address: '192.168.1.50', kind: 'lan', label: '局域网 · WLAN', url: 'http://192.168.1.50:18765/__remote_control__/pair#t=demo', qrSvg: '<svg viewBox="0 0 10 10"></svg>' },
    ],
    devices: [{ id: 'd1', name: 'Phone · Browser', createdAt: isoAgo(432000000), lastSeenAt: isoAgo(3600000), panelAccess: false }],
    issues: [], errors: [], warnings: [],
    tunnels: [{ name: 'main', configured: true, active: true, script: 'C:\\dsh-remote\\start-tunnel.ps1' }],
    configPath: 'C:\\Users\\demo\\.dsh\\remote-control-config.json',
    statePath: 'C:\\Users\\demo\\.dsh\\remote-control-state.json',
    keepAwake: { supported: true, enabled: true, active: true },
    configState: { state: 'in-sync', pendingFields: [], restartFields: [], revision: 'rev-1', writable: true, parseError: null },
  };
}
function baseConfig() {
  return {
    values: { lanAccess: 'auto', port: 18765, accessCodeEnabled: true, pairTtlMinutes: 30, deviceMaxAgeDays: 30, publicBaseUrls: ['https://remote.example.test'], publicLabels: { 'remote.example.test': '自建服务器' } },
    readOnly: { bind: ['auto'], enabled: true, allowPublicAccessCode: false, upstream: 'http://127.0.0.1:3080', logLevel: 'info', tunnelScript: 'C:\\dsh-remote\\start-tunnel.ps1', tunnelPwsh: '', tunnels: [] },
    upstreamSource: 'default', accessCode: { configured: true, length: 6, format: 'numeric' },
    preservedUnknownKeys: ['customKey'], backupPath: '', configPath: 'C:\\Users\\demo\\.dsh\\remote-control-config.json',
    writable: true, revision: 'rev-1', activeRevision: 'rev-1', state: 'in-sync', pendingFields: [], restartFields: [], parseError: null, warnings: [],
  };
}
function markExternal(server, opts) {
  server.rev += 1;
  const revision = 'rev-' + server.rev;
  Object.assign(server.config.values, clone(opts.configValues || {}));
  if (opts.status) Object.assign(server.status, clone(opts.status));
  Object.assign(server.config, { revision, state: 'external-change', pendingFields: opts.pendingFields.slice(), restartFields: (opts.restartFields || []).slice() });
  Object.assign(server.status.configState, { state: 'external-change', revision, pendingFields: opts.pendingFields.slice(), restartFields: (opts.restartFields || []).slice() });
  return revision;
}
function bump(server, clear) {
  server.rev += 1;
  const revision = 'rev-' + server.rev;
  const patch = clear ? { state: 'in-sync', pendingFields: [], restartFields: [] } : {};
  if (server.config) Object.assign(server.config, patch, { revision });
  if (server.status.configState) Object.assign(server.status.configState, patch, { revision });
}
function applyLan(server, lanAccess) {
  server.status.lanAccess = lanAccess;
  server.status.addresses = (server.status.addresses || []).filter((a) => a.kind !== 'lan');
  if (lanAccess === 'auto' && server.appliedLanAddress) {
    server.status.addresses.push({ address: server.appliedLanAddress, kind: 'lan', label: '局域网 · WLAN', url: 'http://192.168.1.50:18765/__remote_control__/pair#t=demo', qrSvg: '<svg viewBox="0 0 10 10"></svg>' });
  }
}
function confirmForChanges(changes, server) {
  const fields = [], age = server.status.deviceMaxAgeDays ?? server.config.values.deviceMaxAgeDays;
  if (changes.lanAccess !== undefined) fields.push('lanAccess');
  if (changes.port !== undefined && Number(changes.port) !== Number(server.config.values.port)) fields.push('port');
  if (changes.accessCodeEnabled === false) fields.push('accessCodeEnabled');
  if (changes.deviceMaxAgeDays !== undefined && Number(changes.deviceMaxAgeDays) < Number(age)) fields.push('deviceMaxAgeDays');
  return fields;
}
function confirmForPending(pending, server) {
  const fields = [];
  if (pending.includes('bind') || pending.includes('lanAccess')) fields.push('lanAccess');
  if (pending.includes('port')) fields.push('port');
  if (pending.includes('enabled')) fields.push('enabled');
  if (pending.includes('allowPublicAccessCode') && server.config.readOnly.allowPublicAccessCode === true && server.appliedAllowPublic !== true) fields.push('allowPublicAccessCode');
  if (pending.includes('accessCodeEnabled') && server.config.values.accessCodeEnabled === false) fields.push('accessCodeEnabled');
  if (pending.includes('deviceMaxAgeDays') && Number(server.config.values.deviceMaxAgeDays) < Number(server.appliedDeviceMaxAge)) fields.push('deviceMaxAgeDays');
  return fields;
}
function createHarness(opts = {}) {
  const requests = [], timers = [], intervals = [], winListeners = {}, docListeners = {}, clipboard = { writes: [], fail: false };
  // Controllable clock so tests can age an in-flight write past the slow-busy
  // threshold without sleeping.
  const clock = { shift: 0 };
  const RealDate = Date;
  class ClockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + clock.shift);
      else super(...args);
    }
    static now() { return RealDate.now() + clock.shift; }
  }
  const server = {
    status: opts.status || baseStatus(), config: opts.config === null ? null : (opts.config || baseConfig()),
    doctorItems: [
      { id: 'upstream', code: 'upstream.ok', status: 'ok', params: { ms: 12 } },
      { id: 'pairing', code: 'pairing.ok', status: 'ok', params: { count: 1, accessCode: true } },
      { id: 'mystery', code: 'mystery.code', status: 'ok', params: {} },
    ],
    doctorFail: false, handler: null, applyGate: null, whoami: opts.whoami || null,
    rev: 1, appliedAccessCode: '123456', appliedLanAddress: '192.168.1.50', appliedDeviceMaxAge: 30, appliedAllowPublic: false,
  };
  const lang = opts.lang || 'zh-CN';
  let codeDigit = 6, mini = null;
  const doc = {
    documentElement: { lang }, body: {}, visibilityState: 'visible', activeElement: null, head: { appendChild() {} },
    createElement() { return { style: {}, setAttribute() {}, id: '', textContent: '' }; },
    getElementById(id) { return mini ? mini.find((n) => n.props.id === id) : null; },
    querySelectorAll(sel) {
      if (!mini || sel !== '[role="switch"]') return [];
      return walk(mini.getTree()).filter((n) => n && n.props && n.props.role === 'switch');
    },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); },
  };
  mini = createMiniReact(doc);
  const sandbox = {
    console, URL, Blob, AbortController, AbortSignal, document: doc,
    Date: ClockDate,
    location: opts.location || { protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1:3080' },
    navigator: { language: lang, languages: [lang], clipboard: { writeText: async (v) => { if (clipboard.fail) throw new Error('denied'); clipboard.writes.push(v); } } },
    crypto: { getRandomValues(buf) { buf[0] = (codeDigit += 1) % 10; return buf; } },
    localStorage: { removeItem() {} },
    setTimeout(fn, ms) { const h = { fn, ms: Number(ms) || 0, cancelled: false, ran: false }; timers.push(h); return h; },
    clearTimeout(h) { if (h) h.cancelled = true; },
    setInterval(fn, ms) { const h = { fn, ms: Number(ms) || 0, cancelled: false }; intervals.push(h); return h; },
    clearInterval(h) { if (h) h.cancelled = true; },
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    fetch: async (url, init = {}) => {
      const pathName = url.replace('/__remote_control__', ''), method = init.method || 'GET';
      let body = null;
      try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = null; }
      const record = { path: pathName, method, body, headers: init.headers || {}, signal: init.signal };
      requests.push(record);
      if (server.handler) { const custom = await server.handler(record, init); if (custom) return custom; }
      return respond(pathName, method, body);
    },
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  sandbox.__ModuleLoader__ = { load(reg) { sandbox.__reg = reg; } };
  async function respond(pathName, method, body) {
    if (pathName === '/whoami') {
      return server.whoami ? resp(200, server.whoami) : resp(404, { ok: false, error: 'not-found' });
    }
    if (pathName === '/status') return resp(200, server.status);
    if (pathName === '/doctor') {
      if (server.doctorFail) { server.doctorFail = false; return resp(500, { ok: false, error: { code: 'doctor-failed', message: 'boom' } }); }
      return resp(200, { ok: true, items: server.doctorItems });
    }
    if (pathName === '/config' && method === 'GET') return server.config ? resp(200, server.config) : resp(404, { error: { code: 'not-found' } });
    if (pathName === '/config' && method === 'POST') {
      if (!server.config) return resp(404, { error: { code: 'not-found' } });
      if (!body || body.baseRevision !== server.config.revision) return resp(409, { ok: false, error: { code: 'config-conflict', details: { revision: server.config.revision }, view: clone(server.config) } });
      const changes = body.changes || {}, need = confirmForChanges(changes, server);
      if (need.length && !(Array.isArray(body.confirm) && need.every((f) => body.confirm.includes(f)))) return resp(400, { ok: false, error: { code: 'confirmation-required', details: { fields: need } } });
      const v = server.config.values;
      for (const k of ['lanAccess', 'port', 'accessCodeEnabled', 'pairTtlMinutes', 'deviceMaxAgeDays', 'publicBaseUrls', 'publicLabels']) if (changes[k] !== undefined) v[k] = clone(changes[k]);
      if (changes.port !== undefined) Object.assign(server.status, { port: Number(changes.port), requestedPort: Number(changes.port), effectivePort: Number(changes.port), portFallback: false });
      if (changes.deviceMaxAgeDays !== undefined) { server.status.deviceMaxAgeDays = Number(changes.deviceMaxAgeDays); server.appliedDeviceMaxAge = Number(changes.deviceMaxAgeDays); }
      if (changes.accessCodeEnabled !== undefined) { server.status.accessCodeEnabled = !!changes.accessCodeEnabled; server.status.accessCode = changes.accessCodeEnabled ? server.appliedAccessCode : ''; }
      if (changes.lanAccess !== undefined) applyLan(server, changes.lanAccess);
      bump(server, true);
      return resp(200, { ok: true, changed: true, config: server.config });
    }
    if (pathName === '/config/apply' && method === 'POST') {
      if (!server.config) return resp(404, { error: { code: 'not-found' } });
      if (!body || body.baseRevision !== server.config.revision) return resp(409, { ok: false, error: { code: 'config-conflict', details: { revision: server.config.revision }, view: clone(server.config) } });
      const pending = Array.isArray(server.status.configState && server.status.configState.pendingFields) ? server.status.configState.pendingFields.slice() : [];
      const need = confirmForPending(pending, server);
      if (need.length && !(Array.isArray(body.confirm) && need.every((f) => body.confirm.includes(f)))) return resp(400, { ok: false, error: { code: 'confirmation-required', details: { fields: need } } });
      if (server.applyGate) await server.applyGate.promise;
      const v = server.config.values;
      if (pending.includes('accessCode') && typeof v.accessCode === 'string' && v.accessCode) { server.appliedAccessCode = v.accessCode; server.status.accessCode = v.accessCode; }
      if (pending.includes('accessCodeEnabled')) { server.status.accessCodeEnabled = !!v.accessCodeEnabled; server.status.accessCode = v.accessCodeEnabled ? server.appliedAccessCode : ''; }
      if (pending.includes('bind') || pending.includes('lanAccess') || pending.includes('port')) {
        if (v.lanAccess !== undefined) applyLan(server, v.lanAccess);
        if (pending.includes('port') && v.port !== undefined) Object.assign(server.status, { port: Number(v.port), requestedPort: Number(v.port), effectivePort: Number(v.port), portFallback: false });
      }
      if (pending.includes('allowPublicAccessCode')) { server.appliedAllowPublic = !!server.config.readOnly.allowPublicAccessCode; server.status.accessCodePublic = server.appliedAllowPublic; server.status.allowPublicAccessCode = server.appliedAllowPublic; }
      if (pending.includes('deviceMaxAgeDays')) { server.appliedDeviceMaxAge = Number(v.deviceMaxAgeDays); server.status.deviceMaxAgeDays = server.appliedDeviceMaxAge; }
      server.status.accessCodeUsable = (server.status.addresses || []).some((a) => a.kind !== 'public' || server.status.accessCodePublic);
      bump(server, true);
      return resp(200, { ok: true, changed: true, config: server.config });
    }
    if (pathName === '/access-code' && method === 'POST') {
      if (!server.config) return resp(404, { error: { code: 'not-found' } });
      if (!body || body.baseRevision !== server.config.revision) return resp(409, { ok: false, error: { code: 'config-conflict', details: { revision: server.config.revision }, view: clone(server.config) } });
      if (body.action === 'set') {
        if (!/^\d{6}$/.test(String(body.value || ''))) return resp(400, { ok: false, error: { code: 'access-code-invalid' } });
        server.appliedAccessCode = body.value; server.status.accessCode = body.value; server.config.values.accessCode = body.value;
      }
      bump(server, true);
      return resp(200, { ok: true, changed: true, config: server.config });
    }
    if (pathName === '/revoke' && method === 'POST') {
      const id = body && body.id;
      server.status.devices = (server.status.devices || []).filter((d) => d.id !== id);
      return resp(200, server.status);
    }
    if (pathName === '/device-panel' && method === 'POST') {
      const id = body && body.id;
      server.status.devices = (server.status.devices || []).map((d) => (d.id === id ? { ...d, panelAccess: !!body.panelAccess } : d));
      return resp(200, server.status);
    }
    return resp(404, { error: { code: 'not-found' } });
  }
  vm.createContext(sandbox);
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' });
  const plugin = sandbox.__reg.factory((id) => (id === 'react' ? mini.React : {}));
  let PanelComponent = null;
  let slotRegistrations = 0;
  const slotNames = [];
  plugin.apply({ slots: { inject(name, cb) { cb(); }, register(desc, comp) { PanelComponent = comp; slotRegistrations += 1; slotNames.push(desc.name); return desc; } } });
  // A remote page registers the panel only after its whoami probe resolves.
  const ready = (async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  })();
  return {
    server, requests, doc, clipboard, mini, clock,
    ready,
    get panelComponent() { return PanelComponent; },
    get slotRegistrations() { return slotRegistrations; },
    get slotNames() { return slotNames.slice(); },
    mount: () => {
      if (!PanelComponent) throw new Error('Panel was not registered');
      return mini.mount(PanelComponent);
    },
    get tree() { return mini.getTree(); },
    settle: () => mini.settle(),
    render: () => mini.render(),
    async click(node) {
      assert.ok(node, 'click target exists');
      if (typeof node.props.onClick === 'function') await node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
      return mini.settle();
    },
    // Trigger a click without waiting for the handler's async work or a
    // re-render, so a gated request can be observed in its busy state.
    startClick(node) {
      assert.ok(node, 'click target exists');
      if (typeof node.props.onClick === 'function') return node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
      return undefined;
    },
    async change(node, value) {
      assert.ok(node, 'change target exists');
      await node.props.onChange({ target: { value }, currentTarget: node, preventDefault() {} });
      return mini.settle();
    },
    async docKey(key) {
      const event = { key, preventDefault() {}, stopPropagation() {} };
      for (const fn of (docListeners.keydown || []).slice()) await fn(event);
      return mini.settle();
    },
    async focusWindow() {
      for (const fn of (winListeners.focus || []).slice()) await fn({});
      return mini.settle();
    },
    fireTimers(maxMs = 50) {
      for (let guard = 0; guard < 100; guard += 1) {
        const next = timers.find((t) => !t.cancelled && !t.ran && t.ms <= maxMs);
        if (!next) break;
        next.ran = true;
        next.fn();
      }
    },
    fireIntervals(ms) {
      for (const item of intervals.slice()) {
        if (!item.cancelled && (ms === undefined || item.ms === ms)) item.fn();
      }
    },
  };
}
// --- 1. Skeleton, rows, centered values, i18n --------------------------------
test('panel: five cards in order, LAN parent above access child, centered QR/code + copy, zh/en labels', async () => {
  const h = createHarness();
  const tree = await h.mount();
  const txt = text(tree);
  const gets = h.requests.filter((r) => r.method === 'GET');
  assert.ok(gets.some((r) => r.path === '/config') && gets.every((r) => r.headers['x-dsh-remote-control'] === '1' && r.headers.accept === 'application/json'), 'GET config/status carry x-dsh-remote-control');
  assert.ok(txt.includes('远程控制')); assert.deepEqual(cardTitles(tree), ['连接入口', '局域网与访问码', '已配对设备', '电源', '文件']); assert.equal(cardTitles(tree).includes('高级与部署'), false);
  assert.equal(text(byClass(tree, 'rc-foot')[0]), '这是本机管理面板。'); assert.equal(btn(byClass(tree, 'rc-foot')[0], '运行诊断'), null);
  const scan = card(tree, '连接入口');
  assert.ok(text(byClass(scan, 'rc-hint-row')[0]).includes('用另一台设备扫码或打开链接，一次有效；刷新后旧二维码和链接失效；已配对设备不受影响。')); assert.ok(btn(byClass(scan, 'rc-hint-row')[0], '运行诊断'));
  assert.equal(byClass(scan, 'rc-entry-slot').length, 1); assert.equal(byClass(scan, 'rc-qr').length, 1);
  assert.ok(text(byClass(scan, 'rc-link-box')[0]).includes('https://remote.example.test/__remote_control__/pair#t=demo')); assert.ok(byAria(scan, '复制「自建服务器」链接').length === 1);
  const lanCard = card(tree, '局域网与访问码');
  const head = byClass(lanCard, 'rc-card-head')[0];
  assert.deepEqual(head.children.map((c) => text(c)), ['局域网与访问码']);
  assert.equal(all(head, (n) => n.props.role === 'switch' || n.type === 'button').length, 0, 'card head has no switch/actions');
  const rows = byClass(lanCard, 'rc-row');
  const lanRow = rows.find((r) => text(byClass(r, 'rc-row-label')[0]) === '局域网访问');
  const accessRow = rows.find((r) => text(byClass(r, 'rc-row-label')[0]) === '访问码登录');
  assert.ok(lanRow.parent === lanCard && accessRow.parent === lanCard);
  const divider = byClass(lanCard, 'rc-divider')[0];
  assert.ok(lanCard.children.indexOf(lanRow) < lanCard.children.indexOf(divider)); assert.ok(lanCard.children.indexOf(divider) < lanCard.children.indexOf(accessRow));
  assert.equal(switchByLabel(lanRow, '局域网访问').props['aria-checked'], 'true'); assert.equal(switchByLabel(accessRow, '访问码登录').props['aria-checked'], 'true');
  assert.ok(lanRow.children.includes(switchByLabel(lanRow, '局域网访问'))); assert.ok(accessRow.children.includes(switchByLabel(accessRow, '访问码登录')));
  assert.equal(text(byClass(lanCard, 'rc-lan-address')[0]), '当前局域网地址：192.168.1.50');
  const code = byClass(lanCard, 'rc-code')[0];
  assert.ok(code && text(code) === '123456' && code.props['aria-label'] === '当前访问码 123456'); assert.ok(byAria(lanCard, '复制访问码').length === 1 && byAria(lanCard, '隐藏访问码').length === 1);
  const changeBtn = byAria(lanCard, '更换访问码')[0];
  assert.ok(changeBtn); assert.equal(text(changeBtn), '更换访问码'); assert.equal(text(changeBtn).includes('…'), false, 'change-code button has no ellipsis');
  assert.equal(changeBtn.props.title, '更换访问码', 'title keeps the fuller modal wording in zh');
  const deviceCard = card(tree, '已配对设备');
  assert.ok(text(deviceCard).includes('Phone · Browser'));
  const deviceHints = byClass(deviceCard, 'rc-hint');
  assert.equal(deviceHints.length, 1, 'a non-empty device list carries exactly one hint');
  assert.equal(text(deviceHints[0]), '开关只决定这台设备能否打开面板；不改变它在 DSH 里的会话与终端能力。', 'the hint explains what the switch does and does not change');
  // Description rows switch to the state-independent copy and are not live regions.
  assert.equal(text(byClass(lanRow, 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可以连接这台电脑。');
  assert.equal(text(byClass(accessRow, 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可凭此码登录。');
  assert.equal(byClass(lanRow, 'rc-row-desc')[0].props['aria-live'], undefined);
  assert.equal(byClass(accessRow, 'rc-row-desc')[0].props['aria-live'], undefined);
  h.doc.documentElement.lang = 'en-US';
  const en = await h.render();
  assert.deepEqual(cardTitles(en), ['Connection', 'LAN & access code', 'Paired devices', 'Power', 'Files']);
  assert.ok(text(en).includes('Access-code sign-in') && text(en).includes('Change code') && text(en).includes('Run diagnostics'));
  assert.equal(text(en).includes('Change code…'), false, 'English change-code button has no ellipsis');
  assert.equal(text(en).includes('Change access code'), false, 'full wording stays in title/modal only');
  assert.equal(text(en).includes('Run diagnosis'), false, 'diagnostics label is plural');
  assert.equal(byAria(en, 'Change code')[0].props.title, 'Change access code');
  assert.ok(text(en).includes('Use DSH on this computer from another device\'s browser.'));
  assert.ok(text(en).includes('This is the management panel for this computer.'));
  assert.ok(text(byClass(en, 'rc-scan-hint')[0]).includes('Each code or link works once; refreshing voids the old code and link.'));
  assert.equal(/[\u4e00-\u9fff]/.test(text(en)), false, 'English UI must not contain CJK');
  h.doc.documentElement.lang = 'zh-CN';
  assert.ok(cardTitles(await h.render()).includes('局域网与访问码'));
});
// --- 2. LAN off / empty / M2 / public exception / keepAwake / running=false --
test('panel: LAN-off empty state has two CTAs, keeps access switch operable, hides code and gives M2 no ghost', async () => {
  const status = baseStatus();
  Object.assign(status, { addresses: [], accessCodeUsable: false, accessCodePublic: false });
  const config = baseConfig();
  config.values.lanAccess = 'loopback'; config.values.publicBaseUrls = []; config.values.publicLabels = {}; config.readOnly.bind = ['127.0.0.1'];
  const h = createHarness({ status, config });
  let tree = await h.mount();
  const txt = text(tree), scan = card(tree, '连接入口');
  assert.equal(byClass(scan, 'rc-entry-slot').length, 0); assert.equal(byClass(scan, 'rc-qr').length, 0); assert.equal(txt.includes('用另一台设备扫码或打开链接'), false);
  const empty = byClass(scan, 'rc-empty')[0];
  assert.ok(text(empty).includes('现在没有可用的连接入口。')); assert.ok(text(empty).includes('局域网或 Tailscale 网络中的设备将能访问这台电脑；系统防火墙可能询问是否允许。'));
  const enable = btn(empty, '开启局域网访问'), diag = btn(empty, '运行诊断');
  assert.ok(enable && enable.props['data-variant'] === 'outline'); assert.ok(diag && diag.props['data-variant'] === 'ghost');
  assert.equal(all(tree, (n) => n.type === 'button' && text(n).trim() === '开启局域网访问').length, 1);
  const lanSw = switchByLabel(tree, '局域网访问'), accessSw = switchByLabel(tree, '访问码登录');
  assert.equal(lanSw.props['aria-checked'], 'false'); assert.equal(accessSw.props['aria-checked'], 'true');
  assert.equal(accessSw.props.disabled, false, 'access switch stays operable while LAN is off');
  assert.equal(byClass(tree, 'rc-code').length + byAria(tree, '复制访问码').length + byAria(tree, '更换访问码').length, 0); assert.equal(text(byClass(rowOf(tree, '访问码登录'), 'rc-row-desc')[0]), '暂不可用。');
  assert.equal(/同一 Wi-Fi|same Wi-Fi|局域网 · WLAN/i.test(txt), false, 'no legacy Wi-Fi / WLAN wording');
  const m2 = byClass(tree, 'rc-note-block')[0];
  assert.ok(m2 && text(m2).includes('访问码登录已开启，但暂时不可用。')); assert.ok(text(m2).includes('开启局域网访问后即可使用。'));
  assert.equal(all(m2, (n) => n.type === 'button').length, 0, 'M2 block has no own ghost');
  tree = await h.click(accessSw);
  const write = h.requests.filter((r) => r.path === '/config' && r.method === 'POST').pop();
  assert.deepEqual(write.body, { baseRevision: 'rev-1', changes: { accessCodeEnabled: false } });
  assert.ok(text(tree).includes('关闭访问码登录？') && text(tree).includes('关闭访问码登录：新设备只能扫码配对；已配对设备不受影响。'));
  tree = await h.click(btn(tree, '取消'));
  assert.equal(switchByLabel(tree, '访问码登录').props['aria-checked'], 'true');
  const status2 = baseStatus();
  Object.assign(status2, { addresses: [status2.addresses[0]], accessCodeEnabled: false, accessCode: '', accessCodeUsable: false });
  const config2 = baseConfig();
  config2.values.lanAccess = 'auto'; config2.readOnly.bind = ['auto'];
  const tree2 = await createHarness({ status: status2, config: config2 }).mount();
  const lanAddr = byClass(tree2, 'rc-lan-address')[0];
  assert.ok(lanAddr && lanAddr.props.className.includes('is-missing')); assert.equal(text(lanAddr), '未检测到局域网地址。'); assert.equal(btn(tree2, '开启局域网访问'), null);
  assert.ok(text(rowOf(tree2, '局域网访问')).includes('已开启，但未检测到局域网地址。请检查网络连接。'));
  assert.equal(text(tree2).includes('上方连接入口包含「局域网 · WLAN」'), false);
  assert.equal(byClass(tree2, 'rc-code').length, 0); assert.equal(byClass(tree2, 'rc-note-block').length, 0);
  // Main-card 409 surfaces the localized configConflictRetry copy (zh + en).
  h.server.rev = 2; h.server.config.revision = 'rev-2'; h.server.status.configState.revision = 'rev-2';
  tree = await h.click(switchByLabel(h.tree, '访问码登录'));
  assert.ok(text(tree).includes('配置文件刚刚有更新，已刷新，请重试。'));
  const he = createHarness({ lang: 'en-US' });
  await he.mount();
  he.server.rev = 2; he.server.config.revision = 'rev-2'; he.server.status.configState.revision = 'rev-2';
  const enTree = await he.click(switchByLabel(he.tree, 'LAN access'));
  assert.ok(text(enTree).includes('The config file was just updated. It has been refreshed; try again.'));
});
test('panel: public access-code exception keeps code + warning with LAN off; keepAwake needs a supported object', async () => {
  const status = baseStatus();
  Object.assign(status, { addresses: [status.addresses[0]], accessCodePublic: true, allowPublicAccessCode: true, accessCodeUsable: true });
  const config = baseConfig();
  config.values.lanAccess = 'loopback'; config.readOnly.bind = ['127.0.0.1']; config.readOnly.allowPublicAccessCode = true;
  const tree = await createHarness({ status, config }).mount();
  const txt = text(tree);
  assert.equal(switchByLabel(tree, '局域网访问').props['aria-checked'], 'false'); assert.equal(switchByLabel(tree, '访问码登录').props.disabled, false);
  assert.equal(text(byClass(tree, 'rc-code')[0]), '123456'); assert.ok(byAria(tree, '复制访问码').length === 1 && byAria(tree, '更换访问码').length === 1);
  assert.equal(byClass(tree, 'rc-note-block').length, 0);
  assert.equal(text(byClass(rowOf(tree, '访问码登录'), 'rc-row-desc')[0]), '开启后，公网入口也可凭此码登录。');
  assert.equal(text(byClass(tree, 'rc-warn-line')[0]), '公网使用访问码安全性较低；请只与你信任的人共享。');
  assert.equal(byClass(tree, 'rc-empty').length, 0); assert.ok(cardTitles(tree).includes('电源') && switchByLabel(tree, '保持电脑唤醒'));
  const status2 = baseStatus();
  status2.keepAwake = { supported: false, enabled: false, active: false };
  const tree2 = await createHarness({ status: status2 }).mount();
  assert.equal(switchByLabel(tree2, '保持电脑唤醒').props.disabled, true); assert.ok(text(tree2).includes('仅 Windows 可用。'));
  assert.equal(cardTitles(await createHarness({ status: Object.assign(baseStatus(), { keepAwake: true }) }).mount()).includes('电源'), false);
});
test('panel: running=false turns the scan card into a failed state and hides QR/link/refresh/code', async () => {
  const status = baseStatus();
  Object.assign(status, { running: false, accessCodeEnabled: true, accessCode: '123456', accessCodeUsable: true, issues: [{ code: 'listen-failed', severity: 'error' }] });
  const tree = await createHarness({ status }).mount();
  const txt = text(tree), scan = card(tree, '连接入口');
  assert.ok(txt.includes('未运行')); assert.ok(text(scan).includes('远程服务未运行') && text(scan).includes('远程服务监听失败。')); assert.ok(btn(scan, '运行诊断'));
  assert.equal(byClass(scan, 'rc-qr').length + byClass(scan, 'rc-entry-slot').length + byClass(scan, 'rc-link-box').length, 0); assert.equal(btn(scan, '刷新二维码'), null);
  assert.equal(byClass(scan, 'rc-meta').filter((n) => n.props.role === 'timer').length, 0); assert.ok(txt.includes('远程服务未运行时，访问码暂不可用。'));
  assert.equal(byClass(tree, 'rc-code').length + byAria(tree, '复制访问码').length + byAria(tree, '更换访问码').length, 0); assert.equal(byClass(tree, 'rc-note-block').length, 0);
  assert.ok(switchByLabel(tree, '局域网访问')); assert.equal(txt.includes('没有发现局域网地址'), false); assert.equal(txt.includes('当前局域网地址：'), false);
  assert.ok(text(rowOf(tree, '局域网访问')).includes('远程服务未运行，局域网入口暂不可用；恢复后生效。')); assert.equal(txt.includes('上方连接入口包含「局域网 · WLAN」') || txt.includes('上方连接入口会多出「局域网 · WLAN」'), false);
});
// --- 3. Pending / applied truth and single-flight apply ----------------------
test('panel: live pending keeps the applied code, never leaks the new code, and shares one busy apply flight', async () => {
  const h = createHarness();
  await h.mount();
  h.server.appliedAccessCode = '654321';
  markExternal(h.server, { configValues: { accessCode: '654321' }, pendingFields: ['accessCode'] });
  let tree = await h.focusWindow();
  const bar = byClass(tree, 'rc-pending')[0];
  assert.ok(bar && text(bar).includes('配置文件有更新，尚未应用') && text(bar).includes('应用后立即生效，不会中断连接。')); assert.equal(text(tree).includes('重启远程控制内核') || text(tree).includes('远程服务将重启') || text(tree).includes('短暂中断'), false);
  assert.equal(treeStrings(tree).includes('654321'), false, 'new pending code must not appear in text or attributes');
  assert.equal(text(bar).includes('123456') || text(bar).includes('654321'), false, 'pending bar is free of code values'); assert.equal(text(byClass(tree, 'rc-code')[0]), '123456');
  const note = byClass(tree, 'rc-note-line')[0];
  assert.ok(note && text(note).includes('配置中有新的访问码，应用后生效；下方仍是当前访问码。')); assert.equal(text(note).includes('123456'), false);
  const pendingTags = byClass(tree, 'rc-pending-tag');
  assert.ok(pendingTags.length >= 1 && pendingTags.some((n) => text(n) === '待应用' && n.props.title === '应用更改后生效'), 'pending tag class/text/title');
  assert.ok(byClass(tree, 'rc-inline-apply').length >= 1 && byAria(tree, '应用配置更改').length >= 1); assert.ok(h.requests.some((r) => r.path === '/config' && r.method === 'GET'));
  // Copy still takes the applied code, not the pending one.
  await h.click(byAria(tree, '复制访问码')[0]);
  assert.deepEqual(h.clipboard.writes, ['123456']);
  tree = h.tree;
  const gate = deferred();
  h.server.applyGate = gate;
  await h.click(btn(tree, '应用更改'));
  tree = h.tree;
  let applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 1); assert.deepEqual(applies[0].body, { baseRevision: 'rev-2' });
  const topBusy = btn(tree, '正在应用…');
  assert.ok(topBusy && topBusy.props.disabled === true && topBusy.props['aria-busy'] === 'true');
  const inlineBusy = byClass(tree, 'rc-inline-apply');
  assert.ok(inlineBusy.length >= 1 && inlineBusy.every((n) => n.props.disabled === true));
  await h.click(topBusy);
  applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 1, 'second apply click is ignored while busy');
  gate.resolve();
  h.server.applyGate = null;
  tree = await h.settle();
  assert.equal(byClass(tree, 'rc-pending').length, 0); assert.equal(text(byClass(tree, 'rc-code')[0]), '654321'); assert.equal(text(tree).includes('123456'), false);
});
test('panel: restart pending uses restart copy, blocks other writers, and apply confirms with baseRevision+confirm', async () => {
  const h = createHarness();
  await h.mount();
  markExternal(h.server, { configValues: { lanAccess: 'loopback', port: 18800 }, status: { lanAccess: 'auto' }, pendingFields: ['bind', 'port'], restartFields: ['bind', 'port'] });
  let tree = await h.focusWindow();
  let txt = text(tree);
  assert.ok(text(byClass(tree, 'rc-pending')[0]).includes('应用后需要重启远程服务，远程连接会短暂中断，已配对设备无需重配。')); assert.equal(txt.includes('应用后立即生效，不会中断连接'), false);
  assert.ok(txt.includes('配置已改为关闭，尚未应用；当前局域网入口仍可用。'));
  const lanSw = switchByLabel(tree, '局域网访问');
  assert.equal(lanSw.props['aria-checked'], 'false'); assert.equal(lanSw.props.disabled, true); assert.equal(switchByLabel(tree, '访问码登录').props.disabled, true);
  assert.equal(byAria(tree, '更换访问码')[0].props.disabled, true); assert.ok(txt.includes('请先应用待处理更改。')); assert.equal(text(byClass(tree, 'rc-code')[0]), '123456');
  tree = await h.click(btn(tree, '应用更改'));
  txt = text(tree);
  assert.ok(txt.includes('确认更改')); assert.ok(txt.includes('关闭局域网访问：远程服务将重启并短暂断连；已配对的局域网设备会断开。')); assert.ok(txt.includes('监听端口 18765 → 18800：将重启远程服务并短暂断连；已配对设备无需重配。'));
  assert.deepEqual(h.requests.filter((r) => r.path === '/config/apply').pop().body, { baseRevision: 'rev-2' });
  tree = await h.click(btn(tree, '取消'));
  assert.equal(text(tree).includes('确认更改'), false); assert.equal(h.server.config.values.port, 18800); assert.equal(h.server.status.configState.pendingFields.length, 2);
  tree = await h.click(btn(tree, '应用更改'));
  let confirmModal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(confirmModal && btn(confirmModal, '应用更改'));
  assert.equal(byId(confirmModal, 'rc-modal-fallback-title').children[0], '确认更改');
  tree = await h.click(btn(confirmModal, '应用更改'));
  const applied = h.requests.filter((r) => r.path === '/config/apply').pop().body;
  assert.equal(applied.baseRevision, 'rev-2'); assert.deepEqual(applied.confirm, ['lanAccess', 'port']);
  txt = text(tree);
  assert.equal(txt.includes('配置文件有更新，尚未应用'), false); assert.equal(txt.includes('当前局域网地址：'), false); assert.equal(switchByLabel(tree, '局域网访问').props['aria-checked'], 'false');
  assert.equal(switchByLabel(tree, '局域网访问').props.disabled, false); assert.ok(txt.includes('访问码登录已开启，但暂时不可用。'));
  assert.ok(text(byClass(tree, 'rc-note-block')[0]).includes('开启局域网访问后即可使用。'));
  const s2 = baseStatus(); s2.addresses = []; Object.assign(s2, { accessCodeUsable: false, accessCodePublic: false, lanAccess: 'loopback' });
  const c2 = baseConfig(); c2.values.lanAccess = 'auto'; c2.values.publicBaseUrls = []; c2.values.publicLabels = {}; c2.readOnly.bind = ['auto'];
  Object.assign(c2, { revision: 'rev-2', state: 'external-change', pendingFields: ['bind'], restartFields: ['bind'] });
  Object.assign(s2.configState, { revision: 'rev-2', state: 'external-change', pendingFields: ['bind'], restartFields: ['bind'] });
  const t2 = await createHarness({ status: s2, config: c2 }).mount();
  const m2 = byClass(t2, 'rc-note-block')[0];
  assert.ok(m2 && text(m2).includes('访问码登录已开启，但暂时不可用。') && text(m2).includes('局域网访问的更改尚未应用；应用后即可使用访问码。'));
  assert.equal(text(m2).includes('在卡片顶部开启「局域网访问」'), false);
});
// --- 3b. Recovery rollback-failure and missing-state rebuild -----------------
test('panel recovery: rolledBack=false hides pending/apply/inline, retry failure appends reason, retry success clears', async () => {
  const h = createHarness();
  await h.mount();
  h.server.appliedAccessCode = '654321';
  markExternal(h.server, { configValues: { accessCode: '654321' }, pendingFields: ['accessCode'] });
  let tree = await h.focusWindow();
  let mode = 'fail';
  h.server.handler = (record) => {
    if (record.path !== '/config/apply') return undefined;
    if (mode === 'fail') return resp(500, { ok: false, error: { code: 'rollback-failed', message: 'rollback failed', details: { rolledBack: false, reason: 'timeout', rejectedPath: 'C:\\Users\\demo\\.dsh\\remote-control-config.rejected-1.json', configPath: 'C:\\Users\\demo\\.dsh\\remote-control-config.json' } } });
    if (mode === 'recoveryFail') return resp(500, { ok: false, error: { code: 'recovery-failed', details: { reason: 'exit' } } });
    return resp(200, { ok: true, changed: false, restartRequired: false });
  };
  tree = await h.click(btn(tree, '应用更改'));
  let txt = text(tree);
  assert.ok(txt.includes('应用失败，自动恢复也未完成：启动超时')); assert.ok(txt.includes('远程服务当前不可用'));
  assert.ok(txt.includes('remote-control-config.rejected-1.json') && txt.includes('remote-control-config.json'));
  assert.ok(byClass(tree, 'rc-pending').length === 1 && byClass(tree, 'rc-pending')[0].props.className.includes('is-error')); assert.equal(txt.includes('配置文件有更新，尚未应用'), false);
  assert.equal(btn(tree, '应用更改'), null); assert.equal(byClass(tree, 'rc-inline-apply').length, 0); assert.ok(btn(tree, '重试恢复') && btn(tree, '运行诊断')); assert.ok(txt.includes('未运行'));

  mode = 'recoveryFail';
  tree = await h.click(btn(tree, '重试恢复'));
  let applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 2, 'retry recovery posts to /config/apply'); assert.equal(applies[1].method, 'POST'); assert.equal(applies[1].body.baseRevision, 'rev-2');
  txt = text(tree);
  assert.ok(txt.includes('应用失败，自动恢复也未完成：启动超时') && txt.includes('remote-control-config.rejected-1.json'), 'original details kept');
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n) === '恢复失败：远程服务重启后提前退出').length === 1); assert.equal(btn(tree, '应用更改'), null);
  assert.equal(byClass(tree, 'rc-inline-apply').length, 0);

  mode = 'ok';
  tree = await h.click(btn(tree, '重试恢复'));
  applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 3); assert.equal(applies[2].body.baseRevision, 'rev-2');
  txt = text(tree);
  assert.equal(txt.includes('应用失败，自动恢复也未完成'), false); assert.equal(txt.includes('remote-control-config.rejected-1.json'), false); assert.equal(btn(tree, '重试恢复'), null);
  assert.ok(txt.includes('运行中'), 'running status restored'); assert.ok(txt.includes('配置文件有更新，尚未应用'), 'normal pending bar returns'); assert.ok(byClass(tree, 'rc-inline-apply').length >= 1);
});
test('panel missing state: rebuild bar posts /config with baseRevision "missing", never /config/apply, then refreshes', async () => {
  const status = baseStatus();
  status.configState = { state: 'missing', pendingFields: [], restartFields: [], revision: 'missing', writable: true, parseError: null };
  const config = baseConfig();
  Object.assign(config, { state: 'missing', revision: 'missing', pendingFields: [], restartFields: [] });
  const h = createHarness({ status, config });
  let tree = await h.mount();
  let txt = text(tree);
  assert.ok(txt.includes('配置文件已被删除')); assert.ok(txt.includes('可以按当前运行中的配置重建该文件；若高级区有未保存草稿，会一并写入。')); assert.ok(btn(tree, '重建配置文件')); assert.equal(btn(tree, '应用更改'), null);
  assert.equal(byClass(tree, 'rc-inline-apply').length, 0);
  tree = await h.click(btn(tree, '重建配置文件'));
  const posts = h.requests.filter((r) => r.path === '/config' && r.method === 'POST');
  assert.equal(posts.length, 1); assert.ok(posts[0].body.changes && Object.keys(posts[0].body.changes).length >= 1, 'non-empty no-op patch');
  assert.deepEqual(posts[0].body, { baseRevision: 'missing', changes: { pairTtlMinutes: 30 } });
  assert.equal(h.requests.filter((r) => r.path === '/config/apply').length, 0, 'apply is never called for missing state');
  const postAt = h.requests.indexOf(posts[0]);
  assert.ok(h.requests.slice(postAt + 1).some((r) => r.path === '/status' && r.method === 'GET'), 'status refreshed after rebuild');
  txt = text(tree);
  assert.equal(txt.includes('配置文件已被删除'), false); assert.equal(btn(tree, '重建配置文件'), null); assert.equal(byClass(tree, 'rc-pending').length, 0);
});
// --- 4. Change access-code modal --------------------------------------------
test('panel: change-code modal prefills the current code, filters input, validates, handles 409, sends set payload, restores focus', async () => {
  const h = createHarness();
  let tree = await h.mount();
  let opener = byAria(tree, '更换访问码')[0];
  assert.equal(text(opener), '更换访问码');
  assert.equal(opener.props['aria-label'], '更换访问码', 'visible text and aria-label match');
  assert.equal(opener.props.title, '更换访问码');
  opener.focus();
  tree = await h.click(opener);
  h.fireTimers(10);
  const modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(modal && hasClass(modal, 'rc-modal-shell'), 'change-code modal carries rc-modal-shell');
  assert.ok(byClass(modal, 'rc-modal-content').length === 1, 'change-code modal scrolls via rc-modal-content');
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '更换访问码');
  assert.ok(btn(modal, '更换访问码'), 'primary action is the short visible label');
  assert.equal(text(modal).includes('保存并更换'), false, 'old long primary label is gone');
  const modalTxt = text(modal);
  assert.ok(modalTxt.includes('新设备登录时需使用新的访问码；已配对设备不受影响。'));
  assert.ok(modalTxt.includes('仅支持 6 位数字；保存后旧码立即失效。'));
  assert.ok(modalTxt.includes('已填入当前访问码；请改成新的 6 位数字，或点「换一组」随机生成。'));
  assert.equal(modalTxt.includes('保存后旧访问码立即失效，不会中断连接。'), false);
  assert.equal(/1\s*秒|短暂中断/.test(modalTxt), false, 'no disconnect promise in change modal');
  let input = byId(tree, 'rc-code-input');
  assert.equal(input.props.value, '123456', 'modal prefills the current code, not a random one');
  assert.equal(input.props.maxLength, 6);
  assert.ok(input.focusCalls >= 1 && input.selectCalls >= 1, 'prefill focused and fully selected');
  assert.equal(input.props['aria-describedby'], 'rc-code-hint rc-code-prefill');
  const firstCode = input.props.value;
  tree = await h.click(btn(byClass(tree, 'rc-modal-fallback')[0], '更换访问码'));
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('这与当前访问码相同。')).length === 1, 'saving the unchanged current code is rejected');
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  tree = await h.docKey('Escape');
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0); assert.equal(h.doc.activeElement && h.doc.activeElement.props['aria-label'], '更换访问码');
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  opener = byAria(tree, '更换访问码')[0];
  opener.focus();
  tree = await h.click(opener);
  h.fireTimers(10);
  assert.equal(byId(tree, 'rc-code-input').props.value, '123456', 'reopening resets the draft to the current code');
  tree = await h.change(byId(tree, 'rc-code-input'), '12ab34');
  assert.equal(byId(tree, 'rc-code-input').props.value, '1234');
  tree = await h.change(byId(tree, 'rc-code-input'), '1234567');
  assert.equal(byId(tree, 'rc-code-input').props.value, '123456');
  tree = await h.change(byId(tree, 'rc-code-input'), firstCode);
  tree = await h.click(btn(tree, '换一组'));
  h.fireTimers(10);
  input = byId(tree, 'rc-code-input');
  assert.ok(/^\d{6}$/.test(input.props.value) && input.props.value !== firstCode); assert.ok(input.focusCalls >= 1 && input.selectCalls >= 1, 'regenerate refocuses and reselects');
  tree = await h.change(byId(tree, 'rc-code-input'), '12');
  let codeModal = byClass(tree, 'rc-modal-fallback')[0];
  tree = await h.click(btn(codeModal, '更换访问码'));
  h.fireTimers(10);
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('请输入 6 位数字。')).length === 1); assert.equal(byId(tree, 'rc-code-input').props.value, '12');
  assert.equal(byId(tree, 'rc-code-input').props['aria-invalid'], 'true'); assert.equal(byClass(tree, 'rc-modal-fallback').length, 1);
  assert.ok(byId(tree, 'rc-code-input').props['aria-describedby'].includes('rc-code-error'));
  assert.equal(h.doc.activeElement && h.doc.activeElement.props.id, 'rc-code-input', 'local validation focuses the input');
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  tree = await h.change(byId(tree, 'rc-code-input'), '123456');
  codeModal = byClass(tree, 'rc-modal-fallback')[0];
  tree = await h.click(btn(codeModal, '更换访问码'));
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('这与当前访问码相同。')).length === 1); assert.equal(byId(tree, 'rc-code-input').props['aria-invalid'], 'true');
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  tree = await h.change(byId(tree, 'rc-code-input'), '246810');
  h.server.rev = 2;
  h.server.config.revision = 'rev-2'; h.server.config.values.port = 18888; h.server.status.configState.revision = 'rev-2';
  codeModal = byClass(tree, 'rc-modal-fallback')[0];
  tree = await h.click(btn(codeModal, '更换访问码'));
  h.fireTimers(10);
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('配置文件刚有变动，本次修改未保存。已载入最新配置，请核对后重试。')).length === 1);
  assert.equal(byId(tree, 'rc-code-input').props.value, '246810');
  assert.equal(byId(tree, 'rc-code-input').props['aria-invalid'], undefined, 'server errors never mark the input invalid');
  assert.ok(byId(tree, 'rc-code-input').props['aria-describedby'].includes('rc-code-error'));
  assert.equal(h.doc.activeElement && h.doc.activeElement.props.id, 'rc-code-error', 'server error moves focus to the error text');
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 1, 'code modal stays open after 409');
  let posts = h.requests.filter((r) => r.path === '/access-code' && r.method === 'POST');
  assert.deepEqual(posts[0].body, { baseRevision: 'rev-1', action: 'set', value: '246810' }); assert.equal(h.server.status.accessCode, '123456');
  codeModal = byClass(tree, 'rc-modal-fallback')[0];
  tree = await h.click(btn(codeModal, '更换访问码'));
  posts = h.requests.filter((r) => r.path === '/access-code' && r.method === 'POST');
  assert.deepEqual(posts[1].body, { baseRevision: 'rev-2', action: 'set', value: '246810' }); assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  assert.equal(text(byClass(tree, 'rc-code')[0]), '246810'); assert.ok(text(byClass(tree, 'rc-toast-fallback')[0] || { children: [] }).includes('访问码已更换'));
  assert.equal(h.doc.activeElement && h.doc.activeElement.props['aria-label'], '更换访问码');
});
// --- 5. Advanced & deployment editor ----------------------------------------
function withOldDevice() {
  const status = baseStatus();
  status.devices = [
    { id: 'old', name: 'Old · Browser', createdAt: isoAgo(1728000000), lastSeenAt: isoAgo(864000000) },
    { id: 'new', name: 'New · Browser', createdAt: isoAgo(86400000), lastSeenAt: isoAgo(3600000) },
  ];
  return status;
}
test('panel: advanced collapsed by default; expanded shows three groups and validates port/TTL/days/URL', async () => {
  const h = createHarness({ status: withOldDevice() });
  let tree = await h.mount();
  let toggle = byClass(tree, 'rc-adv-toggle')[0];
  assert.equal(toggle.props['aria-expanded'], 'false'); assert.equal(toggle.props['aria-controls'], 'rc-advanced-panel');
  assert.equal(text(byClass(toggle, 'rc-adv-summary')[0]), '端口 18765 · 公网入口 1'); assert.equal(byId(tree, 'rc-advanced-panel'), null); assert.ok(text(toggle).includes('高级与部署'));
  tree = await h.click(toggle);
  toggle = byClass(tree, 'rc-adv-toggle')[0];
  assert.equal(toggle.props['aria-expanded'], 'true');
  const panel = byId(tree, 'rc-advanced-panel'), txt0 = text(tree);
  assert.ok(panel); assert.deepEqual(byClass(panel, 'rc-adv-group-title').map((n) => text(n)), ['公网入口', '网络与有效期', '只读设置']);
  for (const s of ['与「文件」卡共用配置文件，保存即生效；端口等改动会重启远程服务。', '填写 http:// 或 https:// 地址；路径会被忽略，转发由隧道或服务器负责。', '端口被占用时会自动改用其他端口，此处填写的值保持不变。', '由 DSH 自动提供', 'DSH 网页服务地址', '脚本：C:\\dsh-remote\\start-tunnel.ps1', '日志级别（当前未生效）：info', '另有 1 项未识别，原样保留', '允许公网使用访问码', '监听地址']) {
    assert.ok(txt0.includes(s), 'expanded content: ' + s);
  }
  const addBtn = byAria(panel, '添加公网入口')[0];
  assert.ok(addBtn); assert.equal(text(addBtn), '添加'); assert.equal(text(panel).includes('+ 添加'), false, 'add button has no visible plus sign');
  assert.deepEqual(byClass(panel, 'rc-adv-unit').map((n) => text(n)), ['分钟', '天']);
  assert.equal(byId(tree, 'rc-adv-port').props.value, '18765'); assert.equal(byId(tree, 'rc-adv-ttl').props.value, '30'); assert.equal(byId(tree, 'rc-adv-age').props.value, '30');
  assert.equal(byId(tree, 'rc-adv-url-0').props.value, 'https://remote.example.test'); assert.equal(btn(panel, '放弃更改'), null);
  const posts = () => h.requests.filter((r) => r.path === '/config' && r.method === 'POST').length;
  const save = (t) => btn(t, '保存并应用');
  tree = await h.change(byId(tree, 'rc-adv-port'), '99999');
  assert.equal(text(byClass(tree, 'rc-adv-summary')[0]), '未保存的更改');
  tree = await h.click(save(tree));
  assert.ok(text(tree).includes('请输入 1–65535 的端口。') && byId(tree, 'rc-adv-port').props['aria-invalid'] === 'true'); assert.equal(posts(), 0);
  tree = await h.change(byId(tree, 'rc-adv-port'), '18765');
  tree = await h.change(byId(tree, 'rc-adv-ttl'), '10081');
  tree = await h.click(save(tree));
  assert.ok(text(tree).includes('请输入 1–10080 分钟。')); assert.equal(posts(), 0);
  tree = await h.change(byId(tree, 'rc-adv-ttl'), '30');
  tree = await h.change(byId(tree, 'rc-adv-age'), '0');
  tree = await h.click(save(tree));
  assert.ok(text(tree).includes('请输入 1–3650 天。')); assert.equal(posts(), 0);
  tree = await h.change(byId(tree, 'rc-adv-age'), '30');
  tree = await h.click(byAria(tree, '添加公网入口')[0]);
  assert.ok(byId(tree, 'rc-adv-url-1'));
  tree = await h.change(byId(tree, 'rc-adv-url-1'), 'ftp://bad');
  tree = await h.click(save(tree));
  assert.ok(text(tree).includes('请输入 http:// 或 https:// 开头的完整入口地址。')); assert.equal(posts(), 0);
});
test('panel: advanced save sends dirty changes, confirms impact fields, discards locally and reports applied', async () => {
  const h = createHarness({ status: withOldDevice() });
  let tree = await h.mount();
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  tree = await h.click(byAria(tree, '添加公网入口')[0]);
  tree = await h.change(byId(tree, 'rc-adv-url-1'), 'https://new.example.test');
  tree = await h.change(byId(tree, 'rc-adv-label-1'), 'New Entry');
  tree = await h.change(byId(tree, 'rc-adv-port'), '18800');
  tree = await h.change(byId(tree, 'rc-adv-ttl'), '60');
  tree = await h.change(byId(tree, 'rc-adv-age'), '7');
  let txt = text(tree);
  assert.ok(txt.includes('超过 7 天未使用的已配对设备将在下次远程服务启动时移除，需重新配对；若本次保存触发重启，则立即移除。其中约 1 台已超期。')); assert.equal(txt.includes('。 其中'), false); assert.ok(btn(tree, '放弃更改') && btn(tree, '保存并应用'));
  tree = await h.click(btn(tree, '保存并应用'));
  txt = text(tree);
  assert.ok(txt.includes('确认更改') && txt.includes('监听端口 18765 → 18800') && txt.includes('设备登录有效期 30 → 7 天'));
  const first = h.requests.filter((r) => r.path === '/config' && r.method === 'POST')[0];
  assert.equal(first.headers['x-dsh-remote-control'], '1'); assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(first.body.baseRevision, 'rev-1'); assert.deepEqual(first.body.changes, {
    port: 18800, pairTtlMinutes: 60, deviceMaxAgeDays: 7,
    publicBaseUrls: ['https://remote.example.test', 'https://new.example.test'],
    publicLabels: { 'remote.example.test': '自建服务器', 'new.example.test': 'New Entry' },
  });
  assert.equal(first.body.confirm, undefined);
  tree = await h.click(btn(tree, '取消'));
  assert.equal(text(tree).includes('确认更改'), false); assert.equal(h.server.config.values.port, 18765); assert.equal(byId(tree, 'rc-adv-port').props.value, '18800');
  tree = await h.click(btn(tree, '保存并应用'));
  tree = await h.click(btn(byClass(tree, 'rc-modal-fallback')[0], '应用更改'));
  const posts = h.requests.filter((r) => r.path === '/config' && r.method === 'POST');
  assert.equal(posts.length, 3); assert.equal(posts[2].body.baseRevision, 'rev-1'); assert.deepEqual(posts[2].body.confirm, ['port', 'deviceMaxAgeDays']);
  txt = text(tree);
  assert.ok(txt.includes('已应用')); assert.equal(btn(tree, '保存并应用'), null); assert.equal(text(byClass(tree, 'rc-adv-summary')[0]), '端口 18800 · 公网入口 2');
  assert.equal(byId(tree, 'rc-adv-port').props.value, '18800');
  tree = await h.change(byId(tree, 'rc-adv-port'), '18999');
  const before = h.requests.length;
  tree = await h.click(btn(tree, '放弃更改'));
  assert.equal(byId(tree, 'rc-adv-port').props.value, '18800'); assert.equal(btn(tree, '保存并应用'), null); assert.equal(h.requests.length, before);
});
test('panel: 409 conflict keeps the draft, removes save/apply, and discard-reload restores disk values', async () => {
  const h = createHarness();
  let tree = await h.mount();
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  tree = await h.change(byId(tree, 'rc-adv-port'), '19000');
  h.server.rev = 2;
  h.server.config.values.port = 19001; h.server.config.revision = 'rev-2';
  Object.assign(h.server.status.configState, { state: 'external-change', revision: 'rev-2', pendingFields: ['port'], restartFields: ['port'] });
  tree = await h.click(btn(tree, '保存并应用'));
  const txt = text(tree);
  assert.ok(txt.includes('配置文件有更新；高级区有未保存草稿，请先处理冲突。')); assert.ok(btn(tree, '查看冲突')); assert.equal(btn(tree, '应用更改'), null); assert.equal(byClass(tree, 'rc-inline-apply').length, 0);
  assert.equal(text(byClass(tree, 'rc-adv-summary')[0]), '草稿冲突');
  const row = byClass(tree, 'rc-save-row')[0];
  assert.ok(row && text(row).includes('配置文件已在别处修改。当前草稿尚未保存。')); assert.ok(text(row).includes('「放弃并重新加载」会用配置文件的最新内容替换表单。')); assert.equal(btn(tree, '保存并应用'), null);
  assert.equal(byId(tree, 'rc-adv-port').props.value, '19000');
  const discard = btn(tree, '放弃并重新加载');
  assert.ok(discard && discard.props.id === 'rc-adv-discard');
  // View conflict expands (even when already expanded), scrolls and focuses the discard button.
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  assert.equal(byId(tree, 'rc-advanced-panel'), null);
  tree = await h.click(btn(tree, '查看冲突'));
  h.fireTimers(10);
  assert.ok(byId(tree, 'rc-advanced-panel'), 'advanced section reopens for the conflict');
  assert.equal(h.doc.activeElement && h.doc.activeElement.props.id, 'rc-adv-discard', 'view-conflict focuses the reload button');
  const discardNow = btn(tree, '放弃并重新加载');
  assert.ok(discardNow && discardNow.props.id === 'rc-adv-discard');
  tree = await h.click(discardNow);
  assert.equal(text(tree).includes('配置文件已在别处修改。当前草稿尚未保存。'), false); assert.equal(byId(tree, 'rc-adv-port').props.value, '19001'); assert.ok(text(tree).includes('配置文件有更新，尚未应用'));
  assert.equal(byClass(tree, 'rc-adv-summary')[0].props.className.includes('is-dirty'), false);
});
test('panel: readonly disables writes in place; parse error is debounced then shows line/column/path/reload', async () => {
  const status = baseStatus();
  status.configState.writable = false;
  const config = baseConfig();
  config.writable = false;
  const h = createHarness({ status, config });
  let tree = await h.mount();
  let txt = text(tree);
  assert.ok(txt.includes('配置文件为只读，无法在面板保存更改。') && txt.includes('配置文件为只读，无法更改。')); assert.equal(switchByLabel(tree, '局域网访问').props.disabled, true);
  assert.equal(switchByLabel(tree, '访问码登录').props.disabled, true); assert.equal(byAria(tree, '更换访问码')[0].props.disabled, true);
  assert.ok(byAria(tree, '复制访问码')[0].props.disabled !== true, 'copy still works in readonly'); assert.equal(byClass(tree, 'rc-inline-apply').length, 0);
  assert.equal(btn(tree, '应用更改'), null);
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  assert.ok(text(tree).includes('配置文件为只读，无法保存更改。')); assert.equal(byId(tree, 'rc-adv-port').props.disabled, true);
  const status2 = baseStatus();
  status2.running = false;
  Object.assign(status2.configState, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const config2 = baseConfig();
  Object.assign(config2, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const h2 = createHarness({ status: status2, config: config2 });
  let tree2 = await h2.mount();
  assert.equal(text(tree2).includes('配置文件无法解析：第 12 行'), false, 'parse error debounced on first sight'); assert.ok(text(tree2).includes('配置文件有误，无法更改。'));
  assert.equal(switchByLabel(tree2, '局域网访问').props.disabled, true);
  tree2 = await h2.focusWindow();
  txt = text(tree2);
  assert.ok(txt.includes('配置文件无法解析：第 12 行第 3 列，expected `,`。远程访问已暂停；修正文件后点「重新读取」，再点「重启并恢复」。面板不会覆盖此文件。'));
  assert.equal(txt.includes('当前仍按上次设置运行'), false, 'stopped service must not claim the last settings still run');
  assert.ok(txt.includes('C:\\Users\\demo\\.dsh\\remote-control-config.json'));
  assert.ok(btn(tree2, '重新读取')); assert.equal(switchByLabel(tree2, '访问码登录').props.disabled, true);
  // Same broken file while the service is still running keeps the running wording.
  const status3 = baseStatus();
  Object.assign(status3.configState, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const config3 = baseConfig();
  Object.assign(config3, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const h3 = createHarness({ status: status3, config: config3 });
  await h3.mount();
  const tree3 = await h3.focusWindow();
  const txt3 = text(tree3);
  assert.ok(txt3.includes('配置文件无法解析：第 12 行第 3 列，expected `,`。远程服务仍按上次设置运行；面板不会覆盖这个文件。'));
  assert.equal(txt3.includes('远程访问已暂停'), false, 'running service keeps the running wording');
  assert.ok(btn(tree3, '重新读取'));
  // No-position parse errors append the reason with the localized label.
  const s4 = baseStatus();
  Object.assign(s4.configState, { state: 'invalid', parseError: 'unexpected end of file' });
  const c4 = baseConfig();
  Object.assign(c4, { state: 'invalid', parseError: 'unexpected end of file' });
  const h4 = createHarness({ status: s4, config: c4 });
  await h4.mount();
  const t4 = await h4.focusWindow();
  assert.ok(text(t4).includes('配置文件无法解析。远程服务仍按上次设置运行；面板不会覆盖这个文件。详情：unexpected end of file'));
  const s5 = baseStatus();
  s5.running = false;
  Object.assign(s5.configState, { state: 'invalid', parseError: 'unexpected end of file' });
  const c5 = baseConfig();
  Object.assign(c5, { state: 'invalid', parseError: 'unexpected end of file' });
  const h5 = createHarness({ status: s5, config: c5, lang: 'en-US' });
  await h5.mount();
  const t5 = await h5.focusWindow();
  assert.ok(text(t5).includes('The config file can\'t be parsed, so remote access is paused. Fix the file, click "Reload", then "Restart & recover". The panel won\'t overwrite this file. Details: unexpected end of file'));
  assert.equal(/[\u4e00-\u9fff]/.test(text(t5)), false);
});
// --- 5b. Impact direction, confirm extras and confirm 409 ---------------------
test('panel impact direction: raising device age and turning public code off stay live and do not block writes', async () => {
  const h1 = createHarness();
  await h1.mount();
  markExternal(h1.server, { configValues: { deviceMaxAgeDays: 60 }, pendingFields: ['deviceMaxAgeDays'] });
  let t1 = await h1.focusWindow();
  assert.ok(text(byClass(t1, 'rc-pending')[0]).includes('应用后立即生效，不会中断连接。')); assert.equal(text(t1).includes('部分改动需要确认'), false);
  assert.equal(switchByLabel(t1, '局域网访问').props.disabled, false); assert.equal(switchByLabel(t1, '访问码登录').props.disabled, false); assert.equal(byAria(t1, '更换访问码')[0].props.disabled, false);
  assert.equal(btn(t1, '应用更改').props.disabled, false);
  t1 = await h1.click(btn(t1, '应用更改'));
  let applies = h1.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 1); assert.equal(applies[0].body.confirm, undefined, 'raising device age needs no confirmation'); assert.equal(byClass(t1, 'rc-pending').length, 0);
  assert.equal(h1.server.status.deviceMaxAgeDays, 60);

  const s2 = baseStatus();
  Object.assign(s2, { accessCodePublic: true, allowPublicAccessCode: true });
  const c2 = baseConfig();
  c2.readOnly.allowPublicAccessCode = true;
  const h2 = createHarness({ status: s2, config: c2 });
  await h2.mount();
  h2.server.config.readOnly.allowPublicAccessCode = false;
  markExternal(h2.server, { pendingFields: ['allowPublicAccessCode'] });
  let t2 = await h2.focusWindow();
  assert.ok(text(byClass(t2, 'rc-pending')[0]).includes('应用后立即生效，不会中断连接。')); assert.equal(text(t2).includes('部分改动需要确认'), false);
  assert.equal(switchByLabel(t2, '局域网访问').props.disabled, false); assert.equal(byAria(t2, '更换访问码')[0].props.disabled, false); assert.equal(btn(t2, '应用更改').props.disabled, false);
  t2 = await h2.click(btn(t2, '应用更改'));
  applies = h2.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 1); assert.equal(applies[0].body.confirm, undefined, 'turning public code off needs no confirmation'); assert.equal(byClass(t2, 'rc-pending').length, 0);
  assert.equal(h2.server.status.allowPublicAccessCode, false); assert.equal(text(byClass(t2, 'rc-code')[0]), '123456');
});
test('panel confirm: existing pending fields are listed, and a 409 recomputes the plan for re-confirmation', async () => {
  const h = createHarness();
  await h.mount();
  markExternal(h.server, { configValues: { pairTtlMinutes: 60 }, pendingFields: ['pairTtlMinutes'] });
  let tree = await h.focusWindow();
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  tree = await h.change(byId(tree, 'rc-adv-port'), '18800');
  tree = await h.click(btn(tree, '保存并应用'));
  let modal = text(byClass(tree, 'rc-modal-fallback')[0]);
  assert.ok(modal.includes('监听端口 18765 → 18800')); assert.ok(modal.includes('二维码有效期 30 → 60 分钟。'), 'existing pending field is shown in confirm dialog');
  assert.ok(modal.includes('同时应用待处理的更改，不会额外中断连接。'));
  assert.ok(modal.includes('确认更改'));

  const h2 = createHarness();
  await h2.mount();
  markExternal(h2.server, { configValues: { port: 18800 }, pendingFields: ['port'] });
  let t2 = await h2.focusWindow();
  t2 = await h2.click(btn(t2, '应用更改'));
  assert.ok(text(byClass(t2, 'rc-modal-fallback')[0]).includes('监听端口 18765 → 18800'));
  // While the confirm dialog is open the disk changes again (new revision + more impact fields).
  h2.server.config.readOnly.allowPublicAccessCode = true;
  markExternal(h2.server, { configValues: { deviceMaxAgeDays: 7 }, pendingFields: ['port', 'deviceMaxAgeDays', 'allowPublicAccessCode'] });
  t2 = await h2.click(btn(byClass(t2, 'rc-modal-fallback')[0], '应用更改'));
  h2.fireTimers(10);
  let applies = h2.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 2); assert.equal(applies[0].body.confirm, undefined); assert.equal(applies[1].body.baseRevision, 'rev-2', 'first confirm still uses the old revision');
  assert.deepEqual(applies[1].body.confirm, ['port']);
  modal = text(byClass(t2, 'rc-modal-fallback')[0]);
  assert.ok(modal.includes('配置文件刚有变动，已更新以上内容；请核对后再确认。'), 'confirm 409 note'); assert.ok(modal.includes('监听端口 18765 → 18800'));
  assert.ok(modal.includes('设备登录有效期 30 → 7 天'), 'recomputed plan adds device-age impact'); assert.ok(modal.includes('允许公网使用访问码：公网入口将接受 6 位访问码，任何拿到码的人都可从公网登录。'), 'recomputed plan adds public-code impact');
  assert.ok(byClass(t2, 'rc-modal-fallback').length === 1, 'confirm dialog stays open after 409');
  const noteNode = byId(t2, 'rc-confirm-note');
  assert.ok(noteNode && noteNode.props.role === 'alert' && hasClass(noteNode, 'is-error') && hasClass(noteNode, 'rc-confirm-note'));
  assert.equal(noteNode.props.tabIndex, -1);
  assert.equal(h2.doc.activeElement && h2.doc.activeElement.props.id, 'rc-confirm-note', 'confirm 409 focuses the note');
  t2 = await h2.click(btn(byClass(t2, 'rc-modal-fallback')[0], '应用更改'));
  applies = h2.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 3); assert.equal(applies[2].body.baseRevision, 'rev-3', 're-confirm uses the refreshed revision');
  assert.deepEqual(applies[2].body.confirm, ['port', 'allowPublicAccessCode', 'deviceMaxAgeDays']); assert.equal(byClass(t2, 'rc-modal-fallback').length, 0);
  assert.equal(byClass(t2, 'rc-pending').length, 0); assert.equal(h2.server.config.values.deviceMaxAgeDays, 7); assert.equal(h2.server.status.allowPublicAccessCode, true);
});
// --- 6. Diagnostics, legacy, safety/copy ------------------------------------
test('panel: diagnostics auto-runs /doctor, renders items, retries failure and aborts in-flight on close', async () => {
  const h = createHarness();
  let tree = await h.mount();
  tree = await h.click(btn(tree, '运行诊断'));
  assert.ok(h.requests.some((r) => r.path === '/doctor' && r.method === 'GET'));
  let modal = byClass(tree, 'rc-modal-fallback')[0];
  let txt = text(modal);
  assert.ok(hasClass(modal, 'rc-modal-shell') && hasClass(modal, 'rc-diag-modal'), 'diagnostics modal is a modal shell');
  assert.ok(byClass(modal, 'rc-modal-content').length === 1, 'diagnostics modal scrolls inside rc-modal-content');
  assert.ok(txt.includes('以下检查在本机进行；通过不代表另一台设备能连上。')); assert.ok(txt.includes('若其他设备仍连不上，请检查它的 Wi-Fi、防火墙与隧道。'));
  assert.ok(txt.includes('DSH 网页服务') && txt.includes('可访问（需登录） · 12 ms'));
  assert.ok(txt.includes('已配对 1 台设备 · 访问码：可用') && txt.includes('未识别的检查项')); assert.equal(byClass(modal, 'rc-diag-item').length, 3);
  // All-ok verdict: self-drawn icon, counts, list header/sorting, sr-only OK only.
  const verdict = byClass(modal, 'rc-diag-verdict')[0];
  assert.ok(verdict); assert.equal(verdict.props['data-tone'], 'ok'); assert.equal(text(byClass(verdict, 'rc-diag-verdict-title')[0]), '全部通过');
  assert.equal(text(byClass(verdict, 'rc-diag-verdict-sub')[0]), '3 项检查');
  const vIcon = byClass(verdict, 'rc-diag-verdict-icon')[0];
  assert.ok(vIcon && vIcon.props['aria-hidden'] === 'true');
  const vSvg = all(vIcon, (n) => n.type === 'svg')[0];
  assert.ok(vSvg && vSvg.props.viewBox === '0 0 24 24' && vSvg.props.fill === 'none' && vSvg.props.stroke === 'currentColor' && Number(vSvg.props.strokeWidth) === 1.75);
  assert.ok(all(vSvg, (n) => n.type === 'circle').length === 1 && all(vSvg, (n) => n.type === 'polyline').length === 1, 'checkCircle icon is drawn with svg shapes');
  assert.equal(text(byClass(modal, 'rc-diag-list-head')[0]), '检查项3 项');
  const items = byClass(modal, 'rc-diag-item');
  assert.deepEqual(items.map((n) => n.props['data-status']), ['ok', 'ok', 'ok']);
  for (const item of items) {
    assert.equal(byClass(item, 'rc-diag-pill').length, 0, 'ok rows have no visible pill');
    assert.equal(text(byClass(item, 'rc-sr-only')[0]), '正常', 'ok is announced sr-only');
    assert.equal(text(byClass(item, 'rc-diag-icon')[0]), '', 'row icon is self-drawn, not a text glyph');
    const svg = all(byClass(item, 'rc-diag-icon')[0], (n) => n.type === 'svg')[0];
    assert.ok(svg && svg.props['aria-hidden'] === 'true' && svg.props.focusable === 'false');
    assert.ok(all(svg, (n) => n.type === 'polyline').length === 1);
  }
  assert.equal(/[\u2713\u2717\u26A0\u2139\u{1F000}-\u{1FAFF}]/u.test(treeStrings(modal)), false, 'diagnostics never uses emoji or glyph icons');
  assert.ok(btn(modal, '关闭') && btn(modal, '重新检查'));
  tree = await h.click(btn(tree, '关闭'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  h.server.doctorFail = true;
  tree = await h.click(btn(tree, '运行诊断'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(all(modal, (n) => n.props.role === 'alert' && text(n).includes('boom')).length === 1);
  assert.equal(text(byClass(modal, 'rc-diag-verdict-sub')[0]), 'boom', 'diagFailed renders only the error text');
  assert.equal(text(modal).includes('诊断失败：'), false);
  assert.equal(text(byClass(modal, 'rc-diag-verdict-title')[0]), '诊断未能完成');
  assert.equal(byClass(modal, 'rc-diag-verdict')[0].props['data-tone'], 'fail');
  assert.ok(text(modal).includes('确认远程服务正在运行后重试。'));
  tree = await h.click(btn(tree, '重新检查'));
  assert.ok(text(byClass(tree, 'rc-modal-fallback')[0]).includes('DSH 网页服务'));
  tree = await h.click(btn(tree, '关闭'));
  h.server.handler = (record, init) => {
    if (record.path !== '/doctor') return undefined;
    return new Promise((_resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (init.signal && init.signal.aborted) abort();
      else if (init.signal) init.signal.addEventListener('abort', abort, { once: true });
    });
  };
  const before = h.requests.filter((r) => r.path === '/doctor').length;
  tree = await h.click(btn(tree, '运行诊断'));
  const doctorReq = h.requests.filter((r) => r.path === '/doctor')[before];
  assert.ok(doctorReq && doctorReq.signal);
  let loadingModal = byClass(tree, 'rc-modal-fallback')[0];
  const loading = byClass(loadingModal, 'rc-diag-loading')[0];
  assert.ok(loading && loading.props.role === 'status' && loading.props['aria-busy'] === 'true' && text(loading) === '检查中…');
  const loadingFooter = byClass(loadingModal, 'rc-modal-fallback-footer')[0];
  assert.deepEqual(all(loadingFooter, (n) => n.type === 'button').map((n) => text(n)), ['关闭'], 'loading keeps only Close in the footer');
  assert.equal(btn(loadingModal, '重新检查'), null);
  tree = await h.click(btn(tree, '关闭'));
  assert.equal(doctorReq.signal.aborted, true, 'closing aborts the in-flight doctor request'); assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  assert.equal(text(tree).includes('诊断失败'), false);
});
test('panel: legacy mode without config API/configState keeps a read-only panel and hides edit controls', async () => {
  const status = baseStatus();
  delete status.configState;
  const h = createHarness({ status, config: null });
  const tree = await h.mount();
  const txt = text(tree);
  assert.ok(txt.includes('远程服务版本较旧，暂时无法在面板修改配置；重启 DSH 或更新插件后可用。')); assert.equal(switchByLabel(tree, '局域网访问') || switchByLabel(tree, '访问码登录'), null);
  assert.equal(byClass(tree, 'rc-adv-toggle').length, 0); assert.equal(byClass(tree, 'rc-pending').length, 0); assert.ok(cardTitles(tree).includes('访问码'));
  assert.equal(text(byClass(tree, 'rc-code')[0]), '123456'); assert.ok(byAria(tree, '复制访问码').length === 1); assert.equal(byAria(tree, '更换访问码').length, 0);
  // Unsupported config API (404 here, 405/501 below) is cached across polls.
  const configGets = () => h.requests.filter((r) => r.path === '/config' && r.method === 'GET').length;
  assert.equal(configGets(), 1);
  await h.focusWindow(); await h.focusWindow();
  assert.equal(configGets(), 1, 'unsupported config API is not re-requested every poll');
  assert.ok(h.requests.filter((r) => r.path === '/status' && r.method === 'GET').length >= 3, 'status polling continues');
  for (const code of [405, 501]) {
    const hx = createHarness();
    hx.server.handler = (r) => (r.path === '/config' && r.method === 'GET' ? resp(code, { error: { code: 'not-found' } }) : undefined);
    const tx = await hx.mount();
    assert.ok(text(tx).includes('远程服务版本较旧'));
    const count = () => hx.requests.filter((r) => r.path === '/config' && r.method === 'GET').length;
    assert.equal(count(), 1);
    await hx.focusWindow(); await hx.focusWindow();
    assert.equal(count(), 1, 'unsupported ' + code + ' is cached');
  }
});
test('panel: untrusted values stay text (no HTML injection); copy feedback and error role=alert', async () => {
  const status = baseStatus();
  status.devices = [{ id: 'x', name: '<img src=x onerror=alert(1)>', createdAt: isoAgo(86400000), lastSeenAt: isoAgo(3600000) }];
  status.addresses = [{ address: 'remote.example.test', kind: 'public', label: 'Public <b>x</b>', url: 'https://remote.example.test/<img src=x onerror=alert(1)>', qrSvg: '<svg viewBox="0 0 10 10"></svg>' }];
  const h = createHarness({ status });
  const tree = await h.mount();
  const txt = text(tree);
  assert.ok(txt.includes('<img src=x onerror=alert(1)>') && txt.includes('Public <b>x</b>'), 'untrusted values remain literal text');
  const htmlNodes = all(tree, (n) => n.props.dangerouslySetInnerHTML !== undefined);
  assert.equal(htmlNodes.length, 1, 'only the trusted QR SVG uses dangerouslySetInnerHTML');
  assert.equal(htmlNodes[0].props.dangerouslySetInnerHTML.__html, '<svg viewBox="0 0 10 10"></svg>'); assert.equal(all(tree, (n) => n.props.innerHTML !== undefined).length, 0);
  const deviceName = byClass(tree, 'rc-device-name')[0];
  assert.ok(deviceName && deviceName.children.every((c) => typeof c === 'string'));
  let next = await h.click(byAria(tree, '复制访问码')[0]);
  assert.deepEqual(h.clipboard.writes, ['123456']); assert.ok(btn(next, '已复制'));
  h.clipboard.fail = true;
  next = await h.click(byAria(next, '复制访问码')[0]);
  assert.ok(all(next, (n) => n.props.role === 'alert' && text(n).includes('复制失败，请手动选择文本复制。')).length === 1);
});
test('panel copy en: remote service terminology, no device(s), English state copy and single-space age warning', async () => {
  const h = createHarness({ status: withOldDevice(), lang: 'en-US' });
  let tree = await h.mount();
  let txt = text(tree);
  assert.ok(txt.includes('LAN & access code'));
  assert.equal(/remote control core/i.test(txt), false); assert.equal(/device\(s\)/i.test(txt), false);
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  const addEn = byAria(tree, 'Add public entry')[0];
  assert.ok(addEn); assert.equal(text(addEn), 'Add', 'English add button is short and has no plus sign');
  // Change-code trigger and modal in English: visible label vs title/modal wording.
  const changeEn = byAria(tree, 'Change code')[0];
  assert.equal(text(changeEn), 'Change code'); assert.equal(text(changeEn).includes('…'), false);
  tree = await h.click(changeEn);
  h.fireTimers(10);
  let enCodeModal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(text(byId(enCodeModal, 'rc-modal-fallback-title')), 'Change access code');
  assert.ok(btn(enCodeModal, 'Change code'), 'English modal primary is Change code');
  assert.equal(btn(enCodeModal, 'Change access code'), null);
  assert.equal(btn(enCodeModal, 'Cancel') !== null, true);
  assert.equal(byId(enCodeModal, 'rc-code-input').props.value, '123456', 'English modal prefills the current code');
  tree = await h.docKey('Escape');
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  tree = await h.change(byId(tree, 'rc-adv-age'), '7');
  txt = text(tree);
  assert.ok(txt.includes('Paired devices unused for more than 7 days will be removed at the next remote service start and must pair again; if this save triggers a restart, they are removed immediately. Already past due: about 1.'));
  assert.equal(txt.includes('immediately.  Already'), false, 'single space before approx clause');
  assert.deepEqual(byClass(tree, 'rc-adv-unit').map((n) => text(n)), ['min', 'days']);
  tree = await h.change(byId(tree, 'rc-adv-age'), '1');
  txt = text(tree);
  assert.ok(txt.includes('Paired device unused for more than 1 day will be removed at the next remote service start and must pair again; if this save triggers a restart, it is removed immediately.'));
  assert.deepEqual(byClass(tree, 'rc-adv-unit').map((n) => text(n)), ['min', 'day'], 'singular units for 1');
  tree = await h.click(btn(tree, 'Run diagnostics'));
  const diag = text(byClass(tree, 'rc-modal-fallback')[0]);
  assert.ok(diag.includes("Checks run on this computer; a pass doesn't guarantee another device can connect."));
  assert.ok(diag.includes('Paired devices: 1 · Access code: available'));
  assert.ok(diag.includes('Checks') && diag.includes('Total: 3'));
  assert.ok(diag.includes('Checks run: 3'));
  assert.equal(diag.includes('3 items'), false);
  assert.equal(/remote control core/i.test(diag), false); assert.equal(/device\(s\)/i.test(diag), false);
  tree = await h.click(btn(tree, 'Close'));
  const he = createHarness({ lang: 'en-US' });
  await he.mount();
  markExternal(he.server, { configValues: { lanAccess: 'loopback', port: 18800 }, status: { lanAccess: 'auto' }, pendingFields: ['bind', 'port'], restartFields: ['bind', 'port'] });
  let et = await he.focusWindow();
  let etxt = text(et);
  assert.ok(etxt.includes('Applying restarts the remote service; remote connections drop briefly; paired devices stay paired.'));
  assert.ok(byClass(et, 'rc-pending-tag').some((n) => n.props.title === 'Takes effect after you apply changes'));
  assert.equal(/remote control core/i.test(etxt), false);
  et = await he.click(btn(et, 'Apply changes'));
  etxt = text(byClass(et, 'rc-modal-fallback')[0]);
  assert.ok(etxt.includes('Review changes') && etxt.includes('Apply changes'));
  assert.ok(etxt.includes('Turn off LAN access: the remote service restarts and connections drop briefly; paired LAN devices will disconnect.'));
  assert.ok(etxt.includes('Listen port 18765 → 18800: the remote service restarts and connections drop briefly. Paired devices stay paired.'));
  assert.equal(/remote control core/i.test(etxt), false);
  const hu = createHarness({ config: null, lang: 'en-US' });
  const ut = await hu.mount();
  assert.ok(text(ut).includes('The remote service is out of date') && /remote control core/i.test(text(ut)) === false);
});
// --- 7. Busy stability, focus return, modal contract -------------------------
test('panel: LAN and access busy keep copy stable, show a row status chip, and slowBusy only changes the title', async () => {
  const h = createHarness();
  let tree = await h.mount();
  const lanSw = switchByLabel(tree, '局域网访问');
  lanSw.focus();
  tree = await h.click(lanSw);
  let modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(modal && text(modal).includes('关闭局域网访问？'));
  const primary = btn(modal, '应用更改');
  const gate = deferred();
  h.server.handler = async (record) => {
    if (record.path === '/config' && record.method === 'POST') await gate.promise;
    return undefined;
  };
  h.startClick(primary);
  let busyTree = await h.render();
  let row = rowOf(busyTree, '局域网访问');
  let status = byClass(row, 'rc-row-status')[0];
  assert.ok(status, 'LAN row gains a busy status slot');
  assert.equal(status.props.role, 'status'); assert.equal(status.props['aria-live'], 'polite');
  assert.equal(text(status), '正在应用…'); assert.equal(status.props.title, undefined);
  assert.equal(byClass(status, 'rc-dot-fallback').length, 1); assert.equal(byClass(status, 'rc-dot-fallback')[0].props['data-state'], 'ongoing');
  assert.equal(byClass(byClass(row, 'rc-row-head')[0], 'rc-pending-tag').length, 0, 'busy chip wins over the pending tag');
  assert.equal(text(byClass(row, 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可以连接这台电脑。');
  assert.equal(byClass(row, 'rc-row-desc')[0].props['aria-live'], undefined);
  assert.equal(row.props['aria-busy'], 'true'); assert.equal(switchByLabel(row, '局域网访问').props.disabled, true);
  // slowBusy updates only the title: visible copy and structure stay identical.
  h.clock.shift = 6000;
  h.fireIntervals(500);
  const slowTree = await h.render();
  const slowRow = rowOf(slowTree, '局域网访问');
  const slowStatus = byClass(slowRow, 'rc-row-status')[0];
  assert.equal(text(slowStatus), '正在应用…', 'visible busy label does not change');
  assert.equal(slowStatus.props.title, '仍在处理，请稍候。');
  assert.equal(text(byClass(slowRow, 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可以连接这台电脑。');
  gate.resolve();
  h.server.handler = null;
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  const doneTree = await h.settle();
  assert.equal(byClass(doneTree, 'rc-modal-fallback').length, 0);
  assert.equal(byClass(doneTree, 'rc-row-status').length, 0);
  assert.equal(switchByLabel(doneTree, '局域网访问').props['aria-checked'], 'false');
  // Modal cleanup returns focus to the switch that opened it.
  assert.equal(h.doc.activeElement, lanSw);

  // Access-code toggle off -> on has no confirm step: test endBusy focus return.
  const s2 = baseStatus();
  Object.assign(s2, { accessCodeEnabled: false, accessCode: '', accessCodeUsable: false });
  const c2 = baseConfig();
  c2.values.accessCodeEnabled = false;
  const h2 = createHarness({ status: s2, config: c2 });
  const t0 = await h2.mount();
  assert.equal(text(byClass(rowOf(t0, '访问码登录'), 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可凭此码登录。');
  const sw = switchByLabel(t0, '访问码登录');
  assert.equal(sw.props['aria-checked'], 'false');
  sw.focus();
  const beforeFocus = sw.focusCalls;
  const gate2 = deferred();
  h2.server.handler = async (record) => {
    if (record.path === '/config' && record.method === 'POST') await gate2.promise;
    return undefined;
  };
  h2.startClick(sw);
  const bt = await h2.render();
  const row2 = rowOf(bt, '访问码登录');
  const st2 = byClass(row2, 'rc-row-status')[0];
  assert.ok(st2 && text(st2) === '正在保存…' && st2.props.role === 'status');
  assert.equal(text(byClass(row2, 'rc-row-desc')[0]), '开启后，局域网或 Tailscale 网络中的设备可凭此码登录。');
  assert.equal(byClass(row2, 'rc-pending-tag').length, 0);
  gate2.resolve();
  h2.server.handler = null;
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  await h2.settle();
  assert.equal(byClass(h2.tree, 'rc-row-status').length, 0);
  assert.equal(switchByLabel(h2.tree, '访问码登录').props['aria-checked'], 'true');
  // Simulate the browser dropping focus to <body>; endBusy restores it.
  h2.doc.activeElement = h2.doc.body;
  h2.fireTimers(10);
  assert.equal(h2.doc.activeElement, sw, 'focus returns to the triggering switch');
  assert.equal(sw.focusCalls, beforeFocus + 1);
});
test('panel: confirm dialogs use per-kind titles, cCodeNew, and kind=code keeps the error on the confirm layer', async () => {
  // LAN off.
  let h = createHarness();
  let tree = await h.mount();
  tree = await h.click(switchByLabel(tree, '局域网访问'));
  let modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(modal && hasClass(modal, 'rc-modal-shell') && byClass(modal, 'rc-modal-content').length === 1);
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '关闭局域网访问？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['关闭局域网访问：远程服务将重启并短暂断连；已配对的局域网设备会断开。']);
  assert.ok(btn(modal, '应用更改') && btn(modal, '取消'));
  tree = await h.click(btn(modal, '取消'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  // LAN on.
  const sOn = baseStatus();
  sOn.addresses = sOn.addresses.filter((a) => a.kind !== 'lan');
  const cOn = baseConfig();
  cOn.values.lanAccess = 'loopback'; cOn.readOnly.bind = ['127.0.0.1'];
  h = createHarness({ status: sOn, config: cOn });
  tree = await h.mount();
  assert.equal(switchByLabel(tree, '局域网访问').props['aria-checked'], 'false');
  tree = await h.click(switchByLabel(tree, '局域网访问'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '开启局域网访问？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['开启局域网访问：远程服务将重启并短暂断连；仅在可信网络下使用，防火墙可能询问是否允许。']);
  tree = await h.click(btn(modal, '取消'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  // Access off.
  h = createHarness();
  tree = await h.mount();
  tree = await h.click(switchByLabel(tree, '访问码登录'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '关闭访问码登录？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['关闭访问码登录：新设备只能扫码配对；已配对设备不受影响。']);
  tree = await h.click(btn(modal, '取消'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  // Access on (server asks for an explicit confirmation).
  const sOff = baseStatus();
  Object.assign(sOff, { accessCodeEnabled: false, accessCode: '', accessCodeUsable: false });
  const cOff = baseConfig();
  cOff.values.accessCodeEnabled = false;
  h = createHarness({ status: sOff, config: cOff });
  tree = await h.mount();
  h.server.handler = (record) => {
    if (record.path === '/config' && record.method === 'POST' && record.body && record.body.changes && record.body.changes.accessCodeEnabled === true && !record.body.confirm) {
      return resp(400, { ok: false, error: { code: 'confirmation-required', details: { fields: ['accessCodeEnabled'] } } });
    }
    return undefined;
  };
  tree = await h.click(switchByLabel(tree, '访问码登录'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '开启访问码登录？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['开启访问码登录：局域网或 Tailscale 网络中的设备可凭访问码登录。']);
  assert.ok(btn(modal, '应用更改'));
  tree = await h.click(btn(modal, '取消'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  // Code change: confirm kind=code, cCodeNew first, primary uses the short label, never echoes the code.
  h = createHarness();
  tree = await h.mount();
  let codePosts = 0;
  h.server.handler = (record) => {
    if (record.path === '/access-code' && record.method === 'POST') {
      codePosts += 1;
      if (codePosts === 1) {
        return resp(400, { ok: false, error: { code: 'confirmation-required', details: { fields: ['accessCode'] } } });
      }
      if (codePosts === 2) {
        assert.deepEqual(record.body.confirm, ['accessCode'], 'the confirmed retry carries the requested confirm field');
        h.server.rev += 1;
        const rev = 'rev-' + h.server.rev;
        h.server.config.revision = rev;
        h.server.status.configState.revision = rev;
        return resp(409, { ok: false, error: { code: 'config-conflict', details: { revision: rev } }, view: clone(h.server.config) });
      }
      return undefined;
    }
    return undefined;
  };
  tree = await h.click(byAria(tree, '更换访问码')[0]);
  h.fireTimers(10);
  tree = await h.change(byId(tree, 'rc-code-input'), '246810');
  let codeModal = byClass(tree, 'rc-modal-fallback')[0];
  tree = await h.click(btn(codeModal, '更换访问码'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '更换访问码？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['访问码：将更换为你刚才输入的新码。']);
  assert.ok(btn(modal, '更换访问码'), 'kind=code primary uses changeCode');
  assert.equal(btn(modal, '应用更改'), null);
  assert.equal(byClass(modal, 'rc-code-input').length, 0, 'code form is hidden behind the confirm layer');
  assert.equal(treeStrings(modal).includes('246810'), false, 'confirm never echoes the new code');
  tree = await h.click(btn(modal, '更换访问码'));
  h.fireTimers(10);
  // 409 during a confirmed code change: per current behavior the confirm layer
  // stays open, is refreshed in place, and shows the confirm 409 note (the
  // code-change form stays hidden behind it).
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 1, 'confirm layer stays open after 409');
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '更换访问码？');
  assert.deepEqual(all(modal, (n) => n.type === 'li').map((n) => text(n)), ['访问码：将更换为你刚才输入的新码。']);
  assert.ok(btn(modal, '更换访问码'));
  assert.equal(byClass(modal, 'rc-code-input').length, 0, 'code form stays hidden');
  const codeNote = byId(modal, 'rc-confirm-note');
  assert.ok(codeNote && codeNote.props.role === 'alert' && hasClass(codeNote, 'is-error'));
  assert.equal(text(codeNote), '配置文件刚有变动，已更新以上内容；请核对后再确认。');
  assert.equal(h.doc.activeElement && h.doc.activeElement.props.id, 'rc-confirm-note', '409 focuses the confirm note');
  assert.equal(treeStrings(modal).includes('246810'), false, 'confirm layer never echoes the new code');
  // A successful confirmed code change closes the confirm layer and the code form.
  tree = await h.click(btn(modal, '更换访问码'));
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  tree = await h.settle();
  assert.equal(codePosts, 3, 'after the 409 refresh the retry succeeds');
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0, 'successful confirmed code change closes both dialogs');
  assert.equal(text(byClass(tree, 'rc-code')[0]), '246810');
  assert.ok(text(byClass(tree, 'rc-toast-fallback')[0] || { children: [] }).includes('访问码已更换'));
  const lastCodePost = h.requests.filter((r) => r.path === '/access-code' && r.method === 'POST').pop();
  assert.equal(lastCodePost.body.baseRevision, 'rev-2');
  assert.equal(lastCodePost.body.value, '246810');
  // Recover kind: retry-recovery confirmation keeps the recover primary label.
  const hr = createHarness();
  await hr.mount();
  markExternal(hr.server, { configValues: { accessCode: '654321' }, pendingFields: ['accessCode'] });
  let tr = await hr.focusWindow();
  let applyCount = 0;
  hr.server.handler = (record) => {
    if (record.path !== '/config/apply') return undefined;
    applyCount += 1;
    if (applyCount === 1) return resp(500, { ok: false, error: { code: 'rollback-failed', message: 'rollback failed', details: { rolledBack: false, reason: 'timeout' } } });
    if (applyCount === 2) return resp(400, { ok: false, error: { code: 'confirmation-required', details: { fields: ['port'] } } });
    return resp(200, { ok: true, changed: false, restartRequired: false });
  };
  tr = await hr.click(btn(tr, '应用更改'));
  assert.ok(btn(tr, '重试恢复'));
  tr = await hr.click(btn(tr, '重试恢复'));
  const rm = byClass(tr, 'rc-modal-fallback')[0];
  assert.ok(rm);
  assert.equal(text(byId(rm, 'rc-modal-fallback-title')), '恢复远程服务？');
  assert.ok(btn(rm, '重启并恢复'), 'kind=recover primary uses safeModeRecover');
  assert.equal(btn(rm, '应用更改'), null);
  tr = await hr.click(btn(rm, '取消'));
  assert.equal(byClass(tr, 'rc-modal-fallback').length, 0);
  assert.equal(applyCount, 2, 'cancel never posts the confirmed recovery');
});
test('panel: remove-device dialog is a warning modal with a danger button, notes, and stays open on failure', async () => {
  const h = createHarness();
  let tree = await h.mount();
  const removeBtn = byAria(tree, '移除 Phone · Browser')[0];
  assert.ok(removeBtn);
  tree = await h.click(removeBtn);
  h.fireTimers(10);
  const modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(modal && hasClass(modal, 'rc-modal-shell'), 'remove modal carries rc-modal-shell');
  assert.equal(byClass(modal, 'rc-modal-content').length, 1, 'remove modal scrolls via rc-modal-content');
  assert.ok(hasClass(modal, 'is-warning'), 'remove modal uses the warning tone');
  assert.equal(text(byId(modal, 'rc-modal-fallback-title')), '移除设备？');
  const warnIcon = all(byClass(modal, 'rc-modal-fallback-title')[0], (n) => n.type === 'svg')[0];
  assert.ok(warnIcon && warnIcon.props['aria-hidden'] === 'true', 'warning title uses a self-drawn icon');
  const txt = text(modal);
  assert.ok(txt.includes('这台设备将需要重新配对才能连接；其他设备不受影响。'));
  assert.ok(txt.includes('移除只取消这台设备的配对：已打开的连接可能保留到断开，知道访问码的人仍可重新配对。'));
  assert.ok(txt.includes('如果设备丢失或不再可信，请同时更换访问码。'));
  assert.ok(text(byClass(modal, 'rc-confirm-device')[0]).includes('Phone · Browser'));
  const danger = btn(modal, '移除');
  assert.ok(danger && hasClass(danger, 'rc-confirm-danger'), 'destructive action carries rc-confirm-danger');
  assert.ok(hasClass(danger, 'rc-btn-fallback'), 'bare-DOM fallback button carries the fallback danger selector hook');
  assert.equal(byClass(modal, 'rc-confirm-danger').length, 1);
  assert.equal(btn(modal, '取消').props['data-modal-autofocus'], '');
  assert.ok(clientSource.includes('button.rc-confirm-danger, .rc-btn-fallback.rc-confirm-danger {'));
  assert.ok(clientSource.includes('button.rc-confirm-danger:hover:not(:disabled), .rc-btn-fallback.rc-confirm-danger:hover:not(:disabled)'));
  assert.ok(clientSource.includes('button.rc-confirm-danger:focus-visible, .rc-btn-fallback.rc-confirm-danger:focus-visible'));
  // A failed removal keeps the dialog and the device, and focuses the inline error.
  h.server.handler = (record) => (record.path === '/revoke' && record.method === 'POST')
    ? resp(500, { ok: false, error: { code: 'internal', message: 'boom' } })
    : undefined;
  tree = await h.click(danger);
  await new Promise((r) => setImmediate(r));
  tree = await h.settle();
  h.fireTimers(10);
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 1, 'modal stays open after a failed removal');
  const err = byId(tree, 'rc-remove-error');
  assert.ok(err && hasClass(err, 'rc-confirm-note') && hasClass(err, 'is-error') && err.props.role === 'alert' && err.props.tabIndex === -1);
  assert.ok(text(err).includes('移除失败：boom'));
  assert.equal(h.doc.activeElement && h.doc.activeElement.props.id, 'rc-remove-error', 'removal failure focuses the inline error');
  assert.equal(h.requests.filter((r) => r.path === '/revoke').length, 1);
  assert.ok(text(tree).includes('Phone · Browser'), 'device stays listed until removal succeeds');
  // A successful retry closes the dialog, removes the device and shows the toast.
  h.server.handler = null;
  const danger2 = btn(byClass(tree, 'rc-modal-fallback')[0], '移除');
  tree = await h.click(danger2);
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  tree = await h.settle();
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  assert.equal(h.requests.filter((r) => r.path === '/revoke').length, 2);
  const emptyCard = card(tree, '已配对设备');
  assert.ok(text(emptyCard).includes('还没有已配对设备。用另一台设备扫码，或输入上方访问码登录。'));
  assert.equal(text(emptyCard).includes('开关只决定这台设备能否打开面板'), false, 'the panel-switch hint goes away with an empty device list');
  assert.ok(text(byClass(tree, 'rc-toast-fallback')[0] || { children: [] }).includes('已移除设备'));
  assert.equal(byId(tree, 'rc-remove-error'), null);
});
// --- 8. Diagnostics A+ -------------------------------------------------------
test('panel diagnostics A+: verdict buckets, ordering, pills, counts and unknown handling', async () => {
  const h = createHarness();
  h.server.doctorItems = [
    { id: 'ok-up', code: 'upstream.ok', status: 'ok', params: { ms: 12 } },
    { id: 'unknown', code: 'mystery.code', status: 'weird', params: {} },
    { id: 'warn-lan', code: 'lan.missing', status: 'warn', params: {} },
    { id: 'ok-pair', code: 'pairing.ok', status: 'ok', params: { count: 2, accessCode: true } },
    { id: 'info-pub', code: 'public.missing', status: 'info', params: {} },
    { id: 'fail-up', code: 'upstream.http', status: 'fail', params: { status: 502 } },
    { id: 'fail-pub', code: 'public.fail', status: 'fail', params: { label: '公网入口 · Cloudflare Tunnel', address: 'pub.example.test', error: 'ECONNREFUSED' } },
  ];
  let tree = await h.mount();
  tree = await h.click(btn(tree, '运行诊断'));
  const modal = byClass(tree, 'rc-modal-fallback')[0];
  const verdict = byClass(modal, 'rc-diag-verdict')[0];
  assert.equal(verdict.props['data-tone'], 'fail');
  assert.equal(text(byClass(verdict, 'rc-diag-verdict-title')[0]), '2 项未通过');
  assert.equal(text(byClass(verdict, 'rc-diag-verdict-sub')[0]), '2 项通过 · 2 项未通过 · 1 项需注意 · 1 项可选 · 1 项未识别');
  const items = byClass(modal, 'rc-diag-item');
  assert.deepEqual(items.map((n) => n.props['data-status']), ['fail', 'fail', 'warn', 'info', 'unknown', 'ok', 'ok'], 'stable fail -> warn -> info -> unknown -> ok order');
  assert.deepEqual(items.map((n) => text(byClass(n, 'rc-diag-name')[0])), ['DSH 网页服务', '公网入口 · Cloudflare Tunnel', '局域网入口', '公网入口', '未知检查项', 'DSH 网页服务', '配对状态']);
  assert.ok(text(items[0]).includes('返回 HTTP 502'));
  assert.ok(text(items[0]).includes('重启 DSH 后重新检查。'));
  assert.ok(text(items[1]).includes('不可达（ECONNREFUSED）'));
  assert.deepEqual(items.slice(0, 5).map((n) => text(byClass(n, 'rc-diag-pill')[0])), ['未通过', '未通过', '需注意', '可选', '未识别']);
  for (const item of items.slice(5)) {
    assert.equal(byClass(item, 'rc-diag-pill').length, 0, 'ok rows have no visible pill');
    assert.equal(text(byClass(item, 'rc-sr-only')[0]), '正常');
  }
  assert.equal(all(byClass(items[0], 'rc-diag-icon')[0], (n) => n.type === 'line').length, 2, 'fail icon is errorCircle');
  assert.equal(all(byClass(items[2], 'rc-diag-icon')[0], (n) => n.type === 'path').length, 1, 'warn icon is warningTriangle');
  assert.equal(all(byClass(items[3], 'rc-diag-icon')[0], (n) => n.type === 'circle').length, 2, 'info icon is infoCircle');
  assert.equal(text(byClass(modal, 'rc-diag-list-head')[0]), '检查项7 项');
  assert.ok(text(items[4]).includes('未识别的检查项'));
  assert.equal(/[\u2713\u2717\u26A0\u2139\u{1F000}-\u{1FAFF}]/u.test(treeStrings(modal)), false, 'diagnostics uses no emoji or glyph icons');
});
test('panel diagnostics A+: all-ok, warn-only, info-only, unknown-only and remote.stopped verdicts', async () => {
  async function verdictFor(items, lang) {
    const h = createHarness(lang ? { lang } : {});
    h.server.doctorItems = items;
    await h.mount();
    const tree = await h.click(btn(h.tree, lang === 'en-US' ? 'Run diagnostics' : '运行诊断'));
    const modal = byClass(tree, 'rc-modal-fallback')[0];
    return { modal, verdict: byClass(modal, 'rc-diag-verdict')[0], h };
  }
  // All ok.
  let r = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'p', code: 'pairing.ok', status: 'ok', params: { count: 1, accessCode: true, accessCodeUsable: true } },
  ]);
  assert.equal(r.verdict.props['data-tone'], 'ok');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]), '全部通过');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-sub')[0]), '2 项检查');
  assert.equal(byClass(r.modal, 'rc-diag-pill').length, 0);
  // Warn only (no fail): warn count is kept and not swallowed.
  r = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'l', code: 'lan.missing', status: 'warn', params: {} },
  ]);
  assert.equal(r.verdict.props['data-tone'], 'warn');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]), '1 项需注意');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-sub')[0]), '1 项通过 · 1 项需注意');
  assert.equal(byClass(r.modal, 'rc-diag-pill')[0].props['data-tone'], 'warn');
  assert.equal(byClass(r.modal, 'rc-diag-footnote').length, 1, 'non-stopped diagnostics keep the caveat');
  // Info only: no problems found, optional count shown.
  r = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'p', code: 'pairing.empty', status: 'info', params: {} },
    { id: 'b', code: 'public.missing', status: 'info', params: {} },
  ]);
  assert.equal(r.verdict.props['data-tone'], 'info');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]), '未发现问题');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-sub')[0]), '1 项通过 · 2 项可选');
  // Unknown status is never counted as ok, and prevents the all-ok verdict.
  r = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'm', code: 'mystery.code', status: 'mystery', params: {} },
  ]);
  assert.equal(r.verdict.props['data-tone'], 'info');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]), '部分结果');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-sub')[0]), '1 项通过 · 1 项未识别');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]) === '全部通过', false);
  // Stopped service: single remote.stopped item drives the off verdict.
  r = await verdictFor([{ id: 'remote', code: 'remote.stopped', status: 'fail', params: {} }]);
  assert.equal(r.verdict.props['data-tone'], 'off');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-title')[0]), '远程服务未运行');
  assert.equal(text(byClass(r.verdict, 'rc-diag-verdict-sub')[0]), '检查已跳过');
  const powerIcon = byClass(r.verdict, 'rc-diag-verdict-icon')[0];
  assert.equal(all(powerIcon, (n) => n.type === 'path').length, 2, 'power icon is two svg paths');
  const stoppedItem = byClass(r.modal, 'rc-diag-item')[0];
  assert.ok(text(stoppedItem).includes('远程服务未运行') && text(stoppedItem).includes('未运行'));
  assert.ok(text(stoppedItem).includes('请先按面板提示恢复远程服务，然后重新检查。'));
  assert.equal(byClass(stoppedItem, 'rc-diag-pill')[0].props['data-tone'], 'fail');
  assert.equal(byClass(r.modal, 'rc-diag-footnote').length, 0, 'remote.stopped verdict omits the caveat');
  // Same verdict in English.
  const en = await verdictFor([{ id: 'remote', code: 'remote.stopped', status: 'fail', params: {} }], 'en-US');
  assert.equal(en.verdict.props['data-tone'], 'off');
  assert.equal(text(byClass(en.verdict, 'rc-diag-verdict-title')[0]), 'Remote service is off');
  assert.equal(text(byClass(en.verdict, 'rc-diag-verdict-sub')[0]), 'Checks skipped');
  const enStoppedTxt = text(en.modal);
  assert.equal(byClass(en.modal, 'rc-diag-footnote').length, 0, 'remote.stopped omits the caveat in English too');
  assert.ok(enStoppedTxt.includes('Total: 1') && enStoppedTxt.includes('Checks'));
  assert.equal(enStoppedTxt.includes('1 items'), false, 'list count uses Total, not "1 items"');
  assert.equal(enStoppedTxt.includes('1 need attention'), false);
  assert.ok(enStoppedTxt.includes('Restore the remote service as described in the panel, then check again.'));
  assert.equal(/[\u4e00-\u9fff]/.test(treeStrings(en.modal)), false);
  // English all-ok and warn-only count wording.
  const okEn = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'p', code: 'pairing.ok', status: 'ok', params: { count: 1, accessCode: true, accessCodeUsable: true } },
  ], 'en-US');
  assert.equal(text(byClass(okEn.verdict, 'rc-diag-verdict-title')[0]), 'All checks passed');
  assert.equal(text(byClass(okEn.verdict, 'rc-diag-verdict-sub')[0]), 'Checks run: 2');
  const warnEn = await verdictFor([
    { id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } },
    { id: 'l', code: 'lan.missing', status: 'warn', params: {} },
  ], 'en-US');
  assert.equal(warnEn.verdict.props['data-tone'], 'warn');
  assert.equal(text(byClass(warnEn.verdict, 'rc-diag-verdict-title')[0]), 'Needs attention: 1');
  assert.equal(text(byClass(warnEn.verdict, 'rc-diag-verdict-sub')[0]), '1 passed · Warnings: 1');
  const warnEnTxt = text(warnEn.modal);
  assert.equal(warnEnTxt.includes('1 need attention'), false, 'old "1 need attention" count copy is gone');
  assert.equal(warnEnTxt.includes('2 items'), false, 'old "2 items" list copy is gone');
  assert.ok(warnEnTxt.includes('Total: 2'));
  assert.equal(byClass(warnEn.modal, 'rc-diag-footnote').length, 1);
});
test('panel diagnostics A+: pairing usability, upstream.http and public labels localize in zh/en', async () => {
  const items = [
    { id: 'p1', code: 'pairing.ok', status: 'ok', params: { count: 2, accessCode: true, accessCodeUsable: false } },
    { id: 'p2', code: 'pairing.ok', status: 'ok', params: { count: 1, accessCode: true, accessCodeUsable: true } },
    { id: 'p3', code: 'pairing.ok', status: 'ok', params: { count: 3, accessCode: false, accessCodeUsable: false } },
    { id: 'u', code: 'upstream.http', status: 'fail', params: { status: 502 } },
    { id: 'pub1', code: 'public.http', status: 'warn', params: { label: '外网入口 · Cloudflare Tunnel', address: 'pub.example.test', status: 502, ms: 3 } },
    { id: 'pub2', code: 'public.ok', status: 'ok', params: { label: '自建服务器', address: 'pub.example.test', status: 200, ms: 8 } },
  ];
  const h = createHarness();
  h.server.doctorItems = items;
  let tree = await h.mount();
  tree = await h.click(btn(tree, '运行诊断'));
  let modal = byClass(tree, 'rc-modal-fallback')[0];
  let txt = text(modal);
  assert.ok(txt.includes('已配对 2 台设备 · 访问码：已开启，暂不可用'));
  assert.ok(txt.includes('已配对 1 台设备 · 访问码：可用'));
  assert.ok(txt.includes('已配对 3 台设备 · 访问码：已关闭'));
  assert.ok(txt.includes('返回 HTTP 502'));
  assert.ok(txt.includes('公网入口 · Cloudflare Tunnel'), 'legacy 外网入口 maps to 公网入口 in zh');
  assert.ok(txt.includes('自建服务器'), 'custom labels pass through in zh');
  tree = await h.click(btn(tree, '关闭'));

  const he = createHarness({ lang: 'en-US' });
  he.server.doctorItems = [
    { id: 'p1', code: 'pairing.ok', status: 'ok', params: { count: 2, accessCode: true, accessCodeUsable: false } },
    { id: 'p3', code: 'pairing.ok', status: 'ok', params: { count: 3, accessCode: false, accessCodeUsable: false } },
    { id: 'u', code: 'upstream.http', status: 'fail', params: { status: 502 } },
    { id: 'pub1', code: 'public.http', status: 'warn', params: { label: '公网入口 · 自建服务器', address: 'pub.example.test', status: 502, ms: 3 } },
    { id: 'pub2', code: 'public.ok', status: 'ok', params: { label: '外网入口 · Cloudflare Tunnel', address: 'pub.example.test', status: 200, ms: 8 } },
    { id: 'm', code: 'mystery.code', status: 'mystery', params: {} },
  ];
  let en = await he.mount();
  en = await he.click(btn(en, 'Run diagnostics'));
  modal = byClass(en, 'rc-modal-fallback')[0];
  txt = text(modal);
  assert.ok(txt.includes('Paired devices: 2 · Access code: on, not usable yet'));
  assert.ok(txt.includes('Paired devices: 3 · Access code: off'));
  assert.ok(txt.includes('DSH web service') && txt.includes('Returned HTTP 502'));
  assert.ok(txt.includes('Public entry · Self-hosted server'), '公网入口 label maps in EN');
  assert.ok(txt.includes('Public entry · Cloudflare Tunnel'), 'legacy 外网入口 label maps in EN');
  assert.ok(txt.includes('Unknown check') && txt.includes('Unrecognized'));
  assert.ok(text(byClass(modal, 'rc-diag-verdict-title')[0]).includes('1 failed'));
  assert.equal(text(byClass(modal, 'rc-diag-verdict-sub')[0]), '3 passed · 1 failed · Warnings: 1 · 1 unrecognized');
  assert.ok(txt.includes('Total: 6') && txt.includes('Checks'));
  assert.equal(txt.includes('1 need attention'), false);
  assert.equal(txt.includes('6 items'), false);
  assert.equal(/[\u4e00-\u9fff]/.test(treeStrings(modal)), false, 'English diagnostics must not leak CJK labels');
});
test('panel diagnostics A+: loading has only Close in the footer and the empty/error states are structured', async () => {
  // Empty.
  let h = createHarness();
  h.server.doctorItems = [];
  let tree = await h.mount();
  tree = await h.click(btn(tree, '运行诊断'));
  let modal = byClass(tree, 'rc-modal-fallback')[0];
  let verdict = byClass(modal, 'rc-diag-verdict')[0];
  assert.equal(verdict.props['data-tone'], 'info');
  assert.equal(text(byClass(verdict, 'rc-diag-verdict-title')[0]), '没有检查结果');
  assert.equal(byClass(verdict, 'rc-diag-verdict-sub').length, 0);
  assert.ok(text(byClass(modal, 'rc-diag-next')[0]).includes('远程服务没有返回检查项。请确认插件为最新版本，然后重新检查。'));
  assert.equal(byClass(modal, 'rc-diag-item').length, 0);
  assert.equal(byClass(modal, 'rc-diag-footnote').length, 0);
  assert.ok(btn(modal, '关闭') && btn(modal, '重新检查'));
  tree = await h.click(btn(modal, '关闭'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  // Loading: only Close in the footer until the request settles.
  let resolveDoctor;
  h.server.doctorItems = [{ id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } }];
  h.server.handler = (record) => (record.path === '/doctor' ? new Promise((resolve) => { resolveDoctor = resolve; }) : undefined);
  h.startClick(btn(tree, '运行诊断'));
  tree = await h.settle();
  modal = byClass(tree, 'rc-modal-fallback')[0];
  const loading = byClass(modal, 'rc-diag-loading')[0];
  assert.ok(loading && loading.props.role === 'status' && loading.props['aria-busy'] === 'true');
  assert.equal(text(loading), '检查中…');
  assert.deepEqual(all(byClass(modal, 'rc-modal-fallback-footer')[0], (n) => n.type === 'button').map((n) => text(n)), ['关闭'], 'loading renders only Close');
  assert.equal(btn(modal, '重新检查'), null);
  assert.equal(byClass(modal, 'rc-diag-verdict').length, 0);
  assert.equal(byClass(modal, 'rc-modal-content').length, 1);
  assert.ok(text(modal).includes('以下检查在本机进行；通过不代表另一台设备能连上。'));
  resolveDoctor(resp(200, { ok: true, items: [{ id: 'u', code: 'upstream.ok', status: 'ok', params: { ms: 5 } }] }));
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  tree = await h.settle();
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.equal(byClass(modal, 'rc-diag-loading').length, 0);
  assert.equal(byClass(modal, 'rc-diag-verdict')[0].props['data-tone'], 'ok');
  assert.deepEqual(all(byClass(modal, 'rc-modal-fallback-footer')[0], (n) => n.type === 'button').map((n) => text(n)), ['关闭', '重新检查']);
});
test('panel: run notices own the diagnostics CTA and the scan card does not duplicate it', async () => {
  const status = baseStatus();
  status.issues = [{ code: 'no-addresses', severity: 'warning', params: {} }];
  const h = createHarness({ status });
  const tree = await h.mount();
  const notice = byClass(tree, 'rc-run-notice')[0];
  assert.ok(notice && notice.props.role === 'status');
  assert.ok(btn(notice, '运行诊断'));
  assert.equal(all(tree, (n) => n.type === 'button' && text(n).trim() === '运行诊断').length, 1, 'only the run notice carries the diagnostics CTA');
  assert.equal(btn(card(tree, '连接入口'), '运行诊断'), null);
  // Empty scan card + run notice: still a single CTA.
  const s2 = baseStatus();
  s2.addresses = [];
  s2.issues = [{ code: 'no-addresses', severity: 'warning', params: {} }];
  const c2 = baseConfig();
  c2.values.lanAccess = 'loopback'; c2.readOnly.bind = ['127.0.0.1'];
  const t2 = await createHarness({ status: s2, config: c2 }).mount();
  assert.ok(btn(byClass(t2, 'rc-run-notice')[0], '运行诊断'));
  assert.equal(btn(byClass(card(t2, '连接入口'), 'rc-empty')[0], '运行诊断'), null);
  assert.equal(all(t2, (n) => n.type === 'button' && text(n).trim() === '运行诊断').length, 1);
});
// --- 9. i18n, DICT, dates and CSS contracts ----------------------------------
test('panel i18n: zh/en DICT parity, placeholders, no unused/stale/emoji keys, locale metadata and final copy', () => {
  const start = clientSource.indexOf('const DICT = {');
  const end = clientSource.indexOf('// Parts of the labels the core produces');
  assert.ok(start > 0 && end > start, 'DICT exists in client.js');
  const DICT = new Function(clientSource.slice(start, end) + '\nreturn DICT;')();
  const zhKeys = Object.keys(DICT.zh).sort();
  const enKeys = Object.keys(DICT.en).sort();
  assert.deepEqual(zhKeys, enKeys, 'zh/en key sets are identical');
  const placeholders = (s) => Array.from(String(s).matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();
  const sameStrings = (a, b, label) => {
    assert.equal(typeof a, 'string', label + ' zh string');
    assert.equal(typeof b, 'string', label + ' en string');
    assert.deepEqual(placeholders(a), placeholders(b), label + ' placeholders');
  };
  for (const k of zhKeys) {
    if (k === 'diagItems') {
      assert.deepEqual(Object.keys(DICT.zh.diagItems).sort(), Object.keys(DICT.en.diagItems).sort(), 'diagItems keys match');
      for (const nk of Object.keys(DICT.zh.diagItems)) {
        const a = DICT.zh.diagItems[nk];
        const b = DICT.en.diagItems[nk];
        assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), 'diagItems.' + nk + ' fields');
        for (const f of Object.keys(a)) sameStrings(a[f], b[f], 'diagItems.' + nk + '.' + f);
      }
      continue;
    }
    if (k === 'issues') {
      assert.deepEqual(Object.keys(DICT.zh.issues).sort(), Object.keys(DICT.en.issues).sort(), 'issues keys match');
      for (const nk of Object.keys(DICT.zh.issues)) sameStrings(DICT.zh.issues[nk], DICT.en.issues[nk], 'issues.' + nk);
      continue;
    }
    sameStrings(DICT.zh[k], DICT.en[k], k);
  }
  // No unused top-level keys (nested diagItems/issues are keyed by core codes).
  const outside = clientSource.slice(0, start) + clientSource.slice(end);
  const unused = zhKeys.filter((k) => k !== 'diagItems' && k !== 'issues' && !new RegExp("(['\"`])" + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\1').test(outside));
  assert.deepEqual(unused, [], 'no unused DICT keys');
  for (const stale of ['lanOnDesc', 'lanOffDesc', 'accessOnDesc', 'accessOffDesc', 'lanBusyDesc']) {
    assert.equal(stale in DICT.zh || stale in DICT.en, false, 'stale key removed: ' + stale);
  }
  // No emoji or character glyph icons anywhere in DICT or the client source.
  const emojiRe = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2713}\u{2717}\u{26A0}\u{2139}]/u;
  const bad = [];
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') { if (emojiRe.test(v)) bad.push(prefix + '.' + k); }
      else if (v && typeof v === 'object') walk(v, prefix + '.' + k);
    }
  };
  walk(DICT.zh, 'zh'); walk(DICT.en, 'en');
  assert.deepEqual(bad, [], 'DICT has no emoji or glyph icons');
  assert.equal(emojiRe.test(clientSource), false, 'client source has no emoji glyphs');
  // Legacy Wi-Fi / WLAN wording is gone everywhere.
  for (const lang of ['zh', 'en']) {
    for (const [k, v] of Object.entries(DICT[lang])) {
      if (typeof v !== 'string') continue;
      assert.equal(/LAN · WLAN|同一 Wi-Fi|same Wi-Fi/i.test(v), false, lang + '.' + k + ' legacy wording');
    }
  }
  // Key new copy.
  const expect = {
    lanDesc: ['开启后，局域网或 Tailscale 网络中的设备可以连接这台电脑。', 'When on, devices on your LAN or Tailscale network can connect to this computer.'],
    accessDesc: ['开启后，局域网或 Tailscale 网络中的设备可凭此码登录。', 'When on, devices on your LAN or Tailscale network can sign in with this code.'],
    accessPublicOnlyDesc: ['开启后，公网入口也可凭此码登录。', 'When on, public entries also accept this code.'],
    accessPublicWarn: ['公网使用访问码安全性较低；请只与你信任的人共享。', 'Access codes are less secure on public entries. Share yours only with people you trust.'],
    advIntro: ['与「文件」卡共用配置文件，保存即生效；端口等改动会重启远程服务。', 'Shares the config file with the Files card above; saving applies changes. Changing the port or other restart-only settings restarts the remote service.'],
    advUnknown: ['另有 {n} 项未识别，原样保留', 'Unrecognized entries kept as-is: {n}'],
    diagHint: ['以下检查在本机进行；通过不代表另一台设备能连上。', "Checks run on this computer; a pass doesn't guarantee another device can connect."],
    diagCaveat: ['若其他设备仍连不上，请检查它的 Wi-Fi、防火墙与隧道。', "If another device still can't connect, check its Wi-Fi, firewall and tunnel."],
    changeCode: ['更换访问码', 'Change code'],
    changeCodeAria: ['更换访问码', 'Change code'],
    changeTitle: ['更换访问码', 'Change access code'],
    saveAndChange: ['更换访问码', 'Change code'],
    savingCode: ['正在更换…', 'Changing…'],
    diagRun: ['运行诊断', 'Run diagnostics'],
    diagTitle: ['诊断', 'Diagnostics'],
    confirmTitle: ['确认更改', 'Review changes'],
    confirmContinue: ['应用更改', 'Apply changes'],
    safeModeRecover: ['重启并恢复', 'Restart & recover'],
    advConflictReload: ['放弃并重新加载', 'Discard and reload'],
    advAdd: ['添加', 'Add'],
    advAddAria: ['添加公网入口', 'Add public entry'],
    advConflictSummary: ['草稿冲突', 'Draft conflict'],
    confirmTitleLanOn: ['开启局域网访问？', 'Turn on LAN access?'],
    confirmTitleLanOff: ['关闭局域网访问？', 'Turn off LAN access?'],
    confirmTitleAccessOn: ['开启访问码登录？', 'Turn on access-code sign-in?'],
    confirmTitleAccessOff: ['关闭访问码登录？', 'Turn off access-code sign-in?'],
    confirmTitleCode: ['更换访问码？', 'Change access code?'],
    confirmTitleRecover: ['恢复远程服务？', 'Recover the remote service?'],
    cCodeNew: ['访问码：将更换为你刚才输入的新码。', 'Access code: will be replaced with the new code you entered.'],
    removeDesc: ['这台设备将需要重新配对才能连接；其他设备不受影响。', "This device will need to pair again to connect. Other devices aren't affected."],
    removeStillPair: ['移除只取消这台设备的配对：已打开的连接可能保留到断开，知道访问码的人仍可重新配对。', 'Removal unpairs this device only: open connections may stay active until they disconnect, and anyone with the access code can pair again.'],
    removeAlsoChange: ['如果设备丢失或不再可信，请同时更换访问码。', 'If the device is lost or no longer trusted, change the access code as well.'],
    panelLabel: ['面板', 'Panel'],
    panelToggleAria: ['允许「{name}」打开面板', 'Let {name} open the panel'],
    panelOn: ['已开启面板', 'Panel on'],
    panelOff: ['已关闭面板', 'Panel off'],
    panelFailed: ['切换面板失败：{error}', "Couldn't switch the panel: {error}"],
    panelUnsaved: ['已切换，但未能保存到状态文件；重启后会回到改动前的值，请检查磁盘或权限后重试。', 'Switched, but the state file could not be saved; a restart puts it back. Check disk and permissions, then retry.'],
    devicePanelHint: ['开关只决定这台设备能否打开面板；不改变它在 DSH 里的会话与终端能力。', "The switch only decides whether this device can open the panel; it doesn't change its sessions or terminal in DSH."],
    footRemotePanel: ['你可以在这台设备上使用面板。', 'You can use the panel from this device.'],
    selfDevice: ['当前设备', 'This device'],
    selfDeviceHint: ['这台设备的面板与配对请在本机管理面板里调整。', "Change this device's panel and pairing from the computer's panel."],
    changeDesc: ['新设备登录时需使用新的访问码；已配对设备不受影响。', 'New devices need the new access code to sign in; paired devices are unaffected.'],
    changeHint: ['仅支持 6 位数字；保存后旧码立即失效。', '6 digits only. Saving invalidates the old code right away.'],
    changePrefillNote: ['已填入当前访问码；请改成新的 6 位数字，或点「换一组」随机生成。', 'Your current code is filled in — change it to a new 6-digit code, or use Regenerate for a random one.'],
    cUpstream: ['DSH 网页服务地址：将使用配置文件中的值。', 'DSH web service address: will use the value from the config file.'],
    cEnabledOff: ['停用远程控制：连接入口与隧道将停止。', 'Turn off remote control: connection entries and tunnels will stop.'],
    change409: ['配置文件刚有变动，本次修改未保存。已载入最新配置，请核对后重试。', "The config file just changed, so your edit wasn't saved. The latest version is loaded — review it and try again."],
    codeSame: ['这与当前访问码相同。', "That's already the current code."],
    codeInvalidLen: ['请输入 6 位数字。', 'Enter a 6-digit code.'],
    diagAccessOn: ['访问码：可用', 'Access code: available'],
    diagAccessOff: ['访问码：已关闭', 'Access code: off'],
    diagAccessOnUnusable: ['访问码：已开启，暂不可用', 'Access code: on, not usable yet'],
    diagFailed: ['{error}', '{error}'],
    diagItemsCount: ['{count} 项', 'Total: {count}'],
    diagNeedsCount: ['{count} 项需注意', 'Warnings: {count}'],
    lanApplyBusy: ['正在应用…', 'Applying…'],
    accessSaveBusy: ['正在保存…', 'Saving…'],
    busyStillWorking: ['仍在处理，请稍候。', 'Still working — one moment.'],
    diagStateOk: ['正常', 'OK'],
    diagStateWarn: ['需注意', 'Needs attention'],
    diagStateFail: ['未通过', 'Failed'],
    diagStateInfo: ['可选', 'Optional'],
    diagStateUnknown: ['未识别', 'Unrecognized'],
    diagOk: ['全部通过', 'All checks passed'],
    diagWarn: ['{count} 项需注意', 'Needs attention: {count}'],
    diagFail: ['{count} 项未通过', '{count} failed'],
    diagNoProblems: ['未发现问题', 'No problems found'],
    diagAllCounts: ['{count} 项检查', 'Checks run: {count}'],
    diagChecksSkipped: ['检查已跳过', 'Checks skipped'],
    accessM2NoCode: ['配置中没有设置访问码；暂时无法使用。', 'No access code is set in the config, so it is unavailable for now.'],
    accessM2LanCustom: ['监听地址由配置文件指定；请检查该地址与网络连接。', 'The listen address is set in the config file; check that address and your network connection.'],
    accessM2NoAddr: ['未检测到局域网地址。', 'No LAN address found.'],
    accessM2RowDesc: ['暂不可用。', 'Not usable yet.'],
    tailscaleAddress: ['Tailscale 地址：{address}', 'Tailscale address: {address}'],
    parseErrorReason: ['详情：{reason}', 'Details: {reason}'],
  };
  for (const [k, pair] of Object.entries(expect)) {
    assert.equal(DICT.zh[k], pair[0], 'zh ' + k);
    assert.equal(DICT.en[k], pair[1], 'en ' + k);
  }
  assert.ok(DICT.en.scanHint.startsWith('Scan the QR code or open the link on another device.'));
  assert.ok(DICT.en.scanHint.includes('Each code or link works once; refreshing voids the old code and link.'));
  assert.equal(DICT.zh.diagItems['remote.stopped'].hint, '请先按面板提示恢复远程服务，然后重新检查。');
  assert.equal(DICT.en.diagItems['remote.stopped'].hint, 'Restore the remote service as described in the panel, then check again.');
  assert.ok(DICT.en.awakeDesc.includes('While remote control is running'));
  assert.ok(DICT.en.awakeDesc.includes('on battery, it may still sleep'));
  assert.ok(DICT.zh.awakeDesc.includes('远程控制运行期间'));
  assert.ok(DICT.zh.entryEmptyLanOff.includes('局域网或 Tailscale') && DICT.en.entryEmptyLanOff.includes('LAN or Tailscale'));
  assert.ok(DICT.zh.lanOnNoAddrDesc === '已开启，但未检测到局域网地址。请检查网络连接。' && DICT.en.lanOnNoAddrDesc === 'On, but no LAN address was found. Check your network connection.');
  assert.ok(DICT.zh.lanNoAddress === '未检测到局域网地址。' && DICT.en.lanNoAddress === 'No LAN address found.');
  assert.ok(DICT.zh.accessM2Title === '访问码登录已开启，但暂时不可用。' && DICT.en.accessM2Title === 'Access-code sign-in is on, but not usable yet.');
  assert.ok(DICT.zh.accessM2LanOff === '开启局域网访问后即可使用。' && DICT.en.accessM2LanOff === 'Turn on LAN access above to use it.');
  assert.ok(DICT.zh.accessM2LanPending === '局域网访问的更改尚未应用；应用后即可使用访问码。' && DICT.en.accessM2LanPending === 'A LAN access change is pending; apply it to use access-code sign-in.');
  // parseError copy is split by whether the service is running.
  assert.ok(DICT.zh.parseErrorDescRunning.includes('远程服务仍按上次设置运行') && DICT.en.parseErrorDescRunning.includes('still running with the last settings'));
  assert.ok(DICT.zh.parseErrorDescStopped.includes('远程访问已暂停') && DICT.en.parseErrorDescStopped.includes('Remote access is paused'));
  assert.ok(DICT.zh.parseErrorDescStopped.includes('重启并恢复') && DICT.en.parseErrorDescStopped.includes('Restart & recover'));
  assert.notEqual(DICT.zh.parseErrorDescRunning, DICT.zh.parseErrorDescStopped);
  assert.notEqual(DICT.en.parseErrorDescRunning, DICT.en.parseErrorDescStopped);
  assert.equal(DICT.zh.parseErrorNoPosRunning.includes('仍按上次设置运行'), true);
  assert.equal(DICT.zh.parseErrorNoPosStopped.includes('远程访问已暂停'), true);
  // locale metadata mirrors the panel title/subtitle.
  for (const [lang, file] of [['zh', 'zh.json'], ['en', 'en.json']]) {
    const meta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', file), 'utf8')).meta;
    assert.equal(meta.title, DICT[lang].title, file + ' title');
    assert.equal(meta.description, DICT[lang].subtitle, file + ' description');
  }
});
test('panel: zh dates use M月D日, device fallback names localize, and advanced units/warnings follow singular rules', async () => {
  const status = baseStatus();
  const now = new Date();
  const createdAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 5, 9, 30).toISOString();
  status.devices = [
    { id: 'a', name: '', createdAt, lastSeenAt: isoAgo(2 * 3600000) },
    { id: 'b', name: 'Phone · Browser', createdAt: isoAgo(432000000), lastSeenAt: isoAgo(3600000) },
  ];
  const h = createHarness({ status });
  const tree = await h.mount();
  const meta = byClass(tree, 'rc-device-meta')[0];
  assert.ok(meta); assert.match(text(meta), /\d+月\d+日/); assert.equal(/\d{4}\/\d+/.test(text(meta)), false, 'zh date is not slash-formatted');
  assert.equal(text(byClass(tree, 'rc-device-name')[0]), '设备', 'empty persisted names fall back to the localized label');
  h.doc.documentElement.lang = 'en-US';
  const en = await h.render();
  assert.match(text(byClass(en, 'rc-device-meta')[0]), /\d+\/\d+/);
  assert.equal(text(byClass(en, 'rc-device-name')[0]), 'Device');
  assert.equal(/[\u4e00-\u9fff]/.test(text(en)), false);
  // Advanced: zh uses 天 / 分钟 units and the singular warning still renders.
  h.doc.documentElement.lang = 'zh-CN';
  let zt = await h.render();
  zt = await h.click(byClass(zt, 'rc-adv-toggle')[0]);
  zt = await h.change(byId(zt, 'rc-adv-age'), '1');
  assert.deepEqual(byClass(zt, 'rc-adv-unit').map((n) => text(n)), ['分钟', '天']);
  assert.ok(text(zt).includes('超过 1 天未使用的已配对设备将在下次远程服务启动时移除，需重新配对；若本次保存触发重启，则立即移除。'));
  // English singular/plural warning + units.
  const he = createHarness({ status, lang: 'en-US' });
  let et = await he.mount();
  et = await he.click(byClass(et, 'rc-adv-toggle')[0]);
  et = await he.change(byId(et, 'rc-adv-age'), '1');
  assert.deepEqual(byClass(et, 'rc-adv-unit').map((n) => text(n)), ['min', 'day']);
  assert.ok(text(et).includes('Paired device unused for more than 1 day will be removed'));
  et = await he.change(byId(et, 'rc-adv-age'), '7');
  assert.deepEqual(byClass(et, 'rc-adv-unit').map((n) => text(n)), ['min', 'days']);
  assert.ok(text(et).includes('Paired devices unused for more than 7 days will be removed'));
});
test('panel modal CSS: shell scrolling, danger selector, row status, transitions and reduced motion', () => {
  const count = (needle) => clientSource.split(needle).length - 1;
  assert.equal(count("contentClassName: 'rc-modal-content'"), 4, 'all four RcModal call sites pass rc-modal-content');
  assert.equal(count("className: 'rc-modal-shell'") + count("className: 'rc-diag-modal rc-modal-shell'"), 4, 'all four modals carry rc-modal-shell');
  assert.ok(clientSource.includes('[role="dialog"].rc-modal-shell { max-height: 100%; overflow: hidden; }'));
  assert.ok(clientSource.includes('.rc-modal-content { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }'));
  // Host modals leave height to the host (no 100dvh override on rc-modal-shell);
  // only the bare-DOM fallback caps its height with 100dvh.
  assert.equal(clientSource.includes('[role="dialog"].rc-modal-shell { max-height: calc(100dvh'), false);
  assert.equal(/\[role="dialog"\]\.rc-modal-shell\s*\{[^}]*100dvh/.test(clientSource), false, 'host shell never overrides max-height with 100dvh');
  assert.ok(clientSource.includes('@supports (height: 100dvh)') && clientSource.includes('.rc-modal-fallback { max-height: calc(100dvh - 48px); }'));
  assert.ok(clientSource.includes('.rc-confirm-text + .rc-confirm-device, .rc-confirm-device + .rc-confirm-notes { margin-top: 8px; }'));
  assert.ok(clientSource.includes('.rc-confirm-notes { display: flex; flex-direction: column; gap: 6px; min-width: 0; }'));
  assert.ok(clientSource.includes('.rc-confirm-list + .rc-confirm-note, .rc-confirm-device + .rc-confirm-note, .rc-confirm-notes + .rc-confirm-note, .rc-confirm-note + .rc-confirm-note { margin-top: 8px; }'));
  assert.ok(clientSource.includes('button.rc-confirm-danger, .rc-btn-fallback.rc-confirm-danger {'));
  assert.ok(clientSource.includes('button.rc-confirm-danger:hover:not(:disabled), .rc-btn-fallback.rc-confirm-danger:hover:not(:disabled)'));
  assert.ok(clientSource.includes('button.rc-confirm-danger:focus-visible, .rc-btn-fallback.rc-confirm-danger:focus-visible'));
  assert.equal(/(^|\n)\s*\.rc-confirm-danger\s*\{/.test(clientSource), false, 'danger styling is scoped to buttons');
  assert.ok(clientSource.includes('.rc-row-status { display: inline-flex; align-items: center; gap: 6px;'));
  assert.ok(clientSource.includes('.rc button, .rc [role="switch"] { transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }'));
  assert.ok(clientSource.includes('@media (prefers-reduced-motion: reduce)') && clientSource.includes('.rc button, .rc [role="switch"] { transition: none; }'));
  assert.equal(clientSource.includes('LAN · WLAN'), false);
  assert.equal(/same wi-fi/i.test(clientSource), false);
});

test('panel narrow CSS: the stacked hint row drops the scan hint flex basis', () => {
  assert.ok(
    /@container \(max-width: 400px\) \{[\s\S]{0,700}\.rc-scan-hint \{ flex: none; \}/.test(clientSource),
    'a stacked hint row must not reserve a 280px height for the hint',
  );
});
test('panel: confirm-path writes return focus to the triggering switch when the dialog closes', async () => {
  async function runCase(opts, label, title, expectedChecked) {
    const h = createHarness(opts);
    let tree = await h.mount();
    const sw = switchByLabel(tree, label);
    sw.focus();
    tree = await h.click(sw);
    const modal = byClass(tree, 'rc-modal-fallback')[0];
    assert.ok(modal, 'confirm dialog opens for ' + label);
    assert.equal(text(byId(modal, 'rc-modal-fallback-title')), title);
    const cancelNode = btn(modal, '取消');
    assert.equal(h.doc.activeElement, cancelNode, 'modal autofocus lands on its own action');
    const cancelFocus = cancelNode.focusCalls;
    h.startClick(btn(modal, '应用更改'));
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
    tree = await h.settle();
    assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
    assert.equal(switchByLabel(tree, label).props['aria-checked'], expectedChecked);
    // Even when focus falls back to <body>, the write returns it to the switch
    // that initiated it (never to the closed dialog's Cancel button).
    h.doc.activeElement = h.doc.body;
    h.fireTimers(10);
    assert.equal(h.doc.activeElement, sw, title + ' returns focus to the triggering switch');
    assert.equal(cancelNode.focusCalls, cancelFocus, title + ' never refocuses the closed modal action');
  }
  // LAN off (on -> off).
  await runCase({}, '局域网访问', '关闭局域网访问？', 'false');
  // LAN on (off -> on) from a loopback config.
  const sOn = baseStatus();
  sOn.addresses = sOn.addresses.filter((a) => a.kind !== 'lan');
  const cOn = baseConfig();
  cOn.values.lanAccess = 'loopback'; cOn.readOnly.bind = ['127.0.0.1'];
  await runCase({ status: sOn, config: cOn }, '局域网访问', '开启局域网访问？', 'true');
  // Access off (on -> off).
  await runCase({}, '访问码登录', '关闭访问码登录？', 'false');
});
test('panel M2: no-code, custom listen and read-only states pick the right description', async () => {
  // No code set (writable): accessM2NoCode.
  const sNoCode = baseStatus();
  Object.assign(sNoCode, { addresses: [], accessCodeEnabled: true, accessCode: '', accessCodeUsable: false });
  const cPlain = baseConfig();
  let tree = await createHarness({ status: sNoCode, config: cPlain }).mount();
  let note = byClass(tree, 'rc-note-block')[0];
  assert.ok(note && text(note).includes('访问码登录已开启，但暂时不可用。'));
  assert.equal(text(byClass(note, 'rc-note-desc')[0]), '配置中没有设置访问码；暂时无法使用。');
  assert.equal(text(byClass(rowOf(tree, '访问码登录'), 'rc-row-desc')[0]), '暂不可用。');
  // No code + custom listen: the no-code description still wins.
  const cCustom = baseConfig();
  cCustom.values.lanAccess = 'custom'; cCustom.readOnly.bind = ['127.0.0.1'];
  tree = await createHarness({ status: sNoCode, config: cCustom }).mount();
  assert.equal(text(byClass(byClass(tree, 'rc-note-block')[0], 'rc-note-desc')[0]), '配置中没有设置访问码；暂时无法使用。');
  // Read-only + no code: the read-only reason wins over no-code.
  const sReadOnly = baseStatus();
  Object.assign(sReadOnly, { addresses: [], accessCodeEnabled: true, accessCode: '', accessCodeUsable: false });
  sReadOnly.configState.writable = false;
  const cReadOnly = baseConfig();
  cReadOnly.writable = false;
  tree = await createHarness({ status: sReadOnly, config: cReadOnly }).mount();
  note = byClass(tree, 'rc-note-block')[0];
  assert.ok(note && text(byClass(note, 'rc-note-desc')[0]).includes('配置文件为只读，无法更改。'));
  // Custom listen address (not reachable) with a code set: accessM2LanCustom.
  const sCustom = baseStatus();
  Object.assign(sCustom, { addresses: [], accessCodeEnabled: true, accessCode: '123456', accessCodeUsable: false });
  tree = await createHarness({ status: sCustom, config: cCustom }).mount();
  note = byClass(tree, 'rc-note-block')[0];
  assert.ok(note && text(byClass(note, 'rc-note-desc')[0]).includes('监听地址由配置文件指定；请检查该地址与网络连接。'));
  assert.equal(text(byClass(rowOf(tree, '局域网访问'), 'rc-row-desc')[0]), '监听地址由配置文件指定，此处不可切换；修改请编辑配置文件后应用。');
  // English no-code wording.
  const he = createHarness({ status: sNoCode, config: cPlain, lang: 'en-US' });
  const enTree = await he.mount();
  assert.ok(text(byClass(enTree, 'rc-note-block')[0]).includes('No access code is set in the config, so it is unavailable for now.'));
  assert.equal(/[\u4e00-\u9fff]/.test(text(enTree)), false);
});
test('panel: a Tailscale-only address is labelled as Tailscale, while LAN addresses keep the LAN label', async () => {
  const status = baseStatus();
  status.addresses = [{ address: '100.64.0.2', kind: 'tailscale', label: 'Tailscale', url: 'http://100.64.0.2:18765/__remote_control__/pair#t=demo', qrSvg: '<svg viewBox="0 0 10 10"></svg>' }];
  const h = createHarness({ status });
  let tree = await h.mount();
  const addr = byClass(card(tree, '局域网与访问码'), 'rc-lan-address')[0];
  assert.equal(text(addr), 'Tailscale 地址：100.64.0.2');
  assert.equal(text(tree).includes('当前局域网地址：'), false, 'a Tailscale address is never labelled as a LAN address');
  assert.equal(text(rowOf(tree, '局域网访问')).includes('未检测到局域网地址'), false);
  h.doc.documentElement.lang = 'en-US';
  const en = await h.render();
  assert.equal(text(byClass(card(en, 'LAN & access code'), 'rc-lan-address')[0]), 'Tailscale address: 100.64.0.2');
  assert.equal(/[\u4e00-\u9fff]/.test(text(en)), false);
  // A real LAN address still uses the LAN wording.
  const sLan = baseStatus();
  sLan.addresses = sLan.addresses.filter((a) => a.kind === 'lan');
  const lanTree = await createHarness({ status: sLan }).mount();
  assert.equal(text(byClass(card(lanTree, '局域网与访问码'), 'rc-lan-address')[0]), '当前局域网地址：192.168.1.50');
});
test('panel: a stale endBusy timer never steals focus while a newer write is busy', async () => {
  const status = baseStatus();
  Object.assign(status, { accessCodeEnabled: false, accessCode: '', accessCodeUsable: false });
  const config = baseConfig();
  config.values.accessCodeEnabled = false;
  const h = createHarness({ status, config });
  const tree0 = await h.mount();
  const sw = switchByLabel(tree0, '访问码登录');
  sw.focus();
  h.startClick(sw);
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
  await h.settle();
  assert.equal(switchByLabel(h.tree, '访问码登录').props['aria-checked'], 'true');
  assert.equal(byClass(h.tree, 'rc-row-status').length, 0);
  const focusBefore = sw.focusCalls;
  // The access write's endBusy timer is queued but not fired yet. Start a new
  // busy write (refresh QR) before it runs.
  let resolveRefresh;
  h.server.handler = (record) => (record.path === '/refresh' ? new Promise((resolve) => { resolveRefresh = resolve; }) : undefined);
  h.startClick(btn(h.tree, '刷新二维码'));
  assert.ok(btn(await h.render(), '刷新中…'), 'refresh write is busy');
  h.doc.activeElement = h.doc.body;
  h.fireTimers(10);
  assert.equal(h.doc.activeElement, h.doc.body, 'stale endBusy timer must not focus while busyRef is set');
  assert.equal(sw.focusCalls, focusBefore, 'the switch is not refocused during the newer busy write');
  resolveRefresh(resp(200, h.server.status));
  h.server.handler = null;
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  await h.settle();
});

test('panel: a device with panel access mounts the panel, a plain paired device never does', async () => {
  const remote = { protocol: 'https:', hostname: 'remote.example', host: 'remote.example' };
  const allowed = createHarness({ location: remote, whoami: { ok: true, local: false, panelAccess: true, deviceId: 'd1' } });
  await allowed.ready;
  assert.ok(allowed.panelComponent, 'a device with panel access registers the panel');
  assert.equal(allowed.requests.filter((r) => r.path === '/whoami').length, 1, 'one probe per page load');
  assert.deepEqual(allowed.slotNames.sort(), ['plugins.bundle.config', 'settings.section'], 'both panel surfaces are registered once');
  const tree = await allowed.mount();
  assert.ok(text(tree).includes('你可以在这台设备上使用面板。'));
  allowed.doc.documentElement.lang = 'en-US';
  assert.ok(text(await allowed.render()).includes('You can use the panel from this device.'));
  allowed.doc.documentElement.lang = 'zh-CN';

  const user = createHarness({ location: remote, whoami: { ok: true, local: false, panelAccess: false, deviceId: 'd2' } });
  await user.ready;
  assert.equal(user.panelComponent, null, 'a plain paired device keeps the DSH page as rendered');
  assert.equal(user.slotRegistrations, 0);
  assert.ok(user.requests.every((r) => r.path !== '/status'), 'no panel means no status polling');

  const unpaired = createHarness({ location: remote });
  await unpaired.ready;
  assert.equal(unpaired.panelComponent, null, 'a 404 probe registers nothing');
  assert.equal(unpaired.slotRegistrations, 0);

  const truthy = createHarness({ location: remote, whoami: { ok: true, local: false, panelAccess: 'true', deviceId: 'd3' } });
  await truthy.ready;
  assert.equal(truthy.panelComponent, null, 'only a real boolean panelAccess unlocks the panel');

  const local = createHarness();
  assert.ok(local.panelComponent, 'the local page registers synchronously');
  assert.ok(local.requests.every((r) => r.path !== '/whoami'), 'the local page never probes whoami');
});

test('panel: a remote panel leaves its own device alone', async () => {
  const remote = { protocol: 'https:', hostname: 'remote.example', host: 'remote.example' };
  const h = createHarness({ location: remote, whoami: { ok: true, local: false, panelAccess: true, deviceId: 'd1' } });
  h.server.status.devices.push({ id: 'd2', name: 'Tablet · Browser', createdAt: isoAgo(86400000), lastSeenAt: isoAgo(60000), panelAccess: false });
  await h.ready;
  const tree = await h.mount();
  assert.ok(text(tree).includes('当前设备'), 'the device holding the panel is marked as such');
  assert.equal(byAria(tree, '允许「Phone · Browser」打开面板').length, 0, 'its own panel switch is not offered');
  assert.equal(byAria(tree, '移除 Phone · Browser').length, 0, 'it cannot unpair itself either');
  assert.equal(byAria(tree, '允许「Tablet · Browser」打开面板').length, 1, 'other devices keep their switch');
  assert.equal(byAria(tree, '移除 Tablet · Browser').length, 1);
});

test('panel: the device switch posts the new panel access and keeps the old one on refusal', async () => {
  const h = createHarness();
  const label = '允许「Phone · Browser」打开面板';
  const posts = () => h.requests.filter((r) => r.path === '/device-panel').map((r) => r.body);
  let sw = byAria(await h.mount(), label)[0];
  assert.equal(sw.props['aria-checked'], 'false');

  await h.click(sw);
  sw = byAria(h.tree, label)[0];
  assert.equal(sw.props['aria-checked'], 'true', 'the switch follows the returned status');
  assert.ok(text(h.tree).includes('已开启面板'));

  await h.click(sw);
  sw = byAria(h.tree, label)[0];
  assert.equal(sw.props['aria-checked'], 'false', 'the same switch also revokes');
  assert.ok(text(h.tree).includes('已关闭面板'));
  assert.deepEqual(posts(), [
    { id: 'd1', panelAccess: true },
    { id: 'd1', panelAccess: false },
  ]);

  h.server.handler = () => resp(404, { error: 'unknown-device' });
  await h.click(sw);
  sw = byAria(h.tree, label)[0];
  assert.equal(sw.props['aria-checked'], 'false', 'a refused change does not flip the switch');
  assert.ok(text(h.tree).includes('设备已不存在，请刷新列表。'));

  h.server.handler = (record) => {
    if (record.path === '/device-panel') return resp(503, { error: 'state-write-failed', applied: true });
    if (record.path === '/status') {
      h.server.status.devices = h.server.status.devices.map((d) => (d.id === 'd1' ? { ...d, panelAccess: true } : d));
      return resp(200, h.server.status);
    }
    return undefined;
  };
  await h.click(byAria(h.tree, label)[0]);
  assert.ok(text(h.tree).includes('未能保存到状态文件'), 'an unpersisted panel switch explains the restart risk');
  assert.equal(byAria(h.tree, label)[0].props['aria-checked'], 'true', 'the switch follows the panel access the core now holds');
});
