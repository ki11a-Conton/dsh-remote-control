/**
 * Settings panel tests for client.js: loads the plugin in a VM, renders Panel
 * through a tiny hook-aware React renderer, and drives /status, /config,
 * /config/apply, /access-code and /doctor against an in-memory mock server.
 * Covers skeleton/i18n, LAN/access states, pending & apply semantics, the
 * change-code modal, advanced editor (validation/confirm/conflict/readonly/
 * parse error), diagnostics, legacy degradation, and copy/injection safety.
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
    devices: [{ id: 'd1', name: 'Phone · Browser', createdAt: isoAgo(432000000), lastSeenAt: isoAgo(3600000) }],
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
  const requests = [], timers = [], winListeners = {}, docListeners = {}, clipboard = { writes: [], fail: false };
  const server = {
    status: opts.status || baseStatus(), config: opts.config === null ? null : (opts.config || baseConfig()),
    doctorItems: [
      { id: 'upstream', code: 'upstream.ok', status: 'ok', params: { ms: 12 } },
      { id: 'pairing', code: 'pairing.ok', status: 'ok', params: { count: 1, accessCode: true } },
      { id: 'mystery', code: 'mystery.code', status: 'ok', params: {} },
    ],
    doctorFail: false, handler: null, applyGate: null,
    rev: 1, appliedAccessCode: '123456', appliedLanAddress: '192.168.1.50', appliedDeviceMaxAge: 30, appliedAllowPublic: false,
  };
  const lang = opts.lang || 'zh-CN';
  let codeDigit = 6, mini = null;
  const doc = {
    documentElement: { lang }, visibilityState: 'visible', activeElement: null, head: { appendChild() {} },
    createElement() { return { style: {}, setAttribute() {}, id: '', textContent: '' }; },
    getElementById(id) { return mini ? mini.find((n) => n.props.id === id) : null; },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn); },
  };
  mini = createMiniReact(doc);
  const sandbox = {
    console, URL, Blob, AbortController, AbortSignal, document: doc,
    location: { protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1:3080' },
    navigator: { language: lang, languages: [lang], clipboard: { writeText: async (v) => { if (clipboard.fail) throw new Error('denied'); clipboard.writes.push(v); } } },
    crypto: { getRandomValues(buf) { buf[0] = (codeDigit += 1) % 10; return buf; } },
    localStorage: { removeItem() {} },
    setTimeout(fn, ms) { const h = { fn, ms: Number(ms) || 0, cancelled: false, ran: false }; timers.push(h); return h; },
    clearTimeout(h) { if (h) h.cancelled = true; },
    setInterval() { return {}; }, clearInterval() {},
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
    return resp(404, { error: { code: 'not-found' } });
  }
  vm.createContext(sandbox);
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' });
  const plugin = sandbox.__reg.factory((id) => (id === 'react' ? mini.React : {}));
  let PanelComponent = null;
  plugin.apply({ slots: { inject(name, cb) { cb(); }, register(desc, comp) { PanelComponent = comp; return desc; } } });
  if (!PanelComponent) throw new Error('Panel was not registered');
  return {
    server, requests, doc, clipboard, mini,
    mount: () => mini.mount(PanelComponent),
    get tree() { return mini.getTree(); },
    settle: () => mini.settle(),
    render: () => mini.render(),
    async click(node) {
      assert.ok(node, 'click target exists');
      if (typeof node.props.onClick === 'function') await node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
      return mini.settle();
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
  assert.equal(text(byClass(tree, 'rc-foot')[0]), '此页面仅在本机可见。'); assert.equal(btn(byClass(tree, 'rc-foot')[0], '运行诊断'), null);
  const scan = card(tree, '连接入口');
  assert.ok(text(byClass(scan, 'rc-hint-row')[0]).includes('刷新后旧二维码和链接失效，已配对设备不受影响')); assert.ok(btn(byClass(scan, 'rc-hint-row')[0], '运行诊断'));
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
  assert.ok(text(byAria(lanCard, '更换访问码')[0]).includes('更换访问码…')); assert.ok(text(card(tree, '已配对设备')).includes('Phone · Browser'));
  h.doc.documentElement.lang = 'en-US';
  const en = await h.render();
  assert.deepEqual(cardTitles(en), ['Connection', 'LAN & access code', 'Paired devices', 'Power', 'Files']);
  assert.ok(text(en).includes('Access-code sign-in') && text(en).includes('Change code…') && text(en).includes('Run diagnosis'));
  assert.ok(text(en).includes('This page is visible on this computer only.')); assert.equal(/[\u4e00-\u9fff]/.test(text(en)), false, 'English UI must not contain CJK');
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
  assert.ok(text(empty).includes('现在没有可用的连接入口。')); assert.ok(text(empty).includes('开启局域网访问后，同一 Wi-Fi 下的设备才能访问这台电脑；系统防火墙可能询问是否允许。'));
  const enable = btn(empty, '开启局域网访问'), diag = btn(empty, '运行诊断');
  assert.ok(enable && enable.props['data-variant'] === 'outline'); assert.ok(diag && diag.props['data-variant'] === 'ghost');
  assert.equal(all(tree, (n) => n.type === 'button' && text(n).trim() === '开启局域网访问').length, 1);
  const lanSw = switchByLabel(tree, '局域网访问'), accessSw = switchByLabel(tree, '访问码登录');
  assert.equal(lanSw.props['aria-checked'], 'false'); assert.equal(accessSw.props['aria-checked'], 'true');
  assert.equal(accessSw.props.disabled, false, 'access switch stays operable while LAN is off');
  assert.equal(byClass(tree, 'rc-code').length + byAria(tree, '复制访问码').length + byAria(tree, '更换访问码').length, 0); assert.equal(text(byClass(rowOf(tree, '访问码登录'), 'rc-row-desc')[0]), '当前没有可用入口。');
  assert.equal(txt.includes('同一 Wi-Fi 下的设备可输入此码登录'), false);
  const m2 = byClass(tree, 'rc-note-block')[0];
  assert.ok(m2 && text(m2).includes('访问码登录已开启，但当前没有可用入口。')); assert.ok(text(m2).includes('局域网访问已关闭；在卡片顶部开启「局域网访问」后即可使用。'));
  assert.equal(all(m2, (n) => n.type === 'button').length, 0, 'M2 block has no own ghost');
  tree = await h.click(accessSw);
  const write = h.requests.filter((r) => r.path === '/config' && r.method === 'POST').pop();
  assert.deepEqual(write.body, { baseRevision: 'rev-1', changes: { accessCodeEnabled: false } }); assert.ok(text(tree).includes('确认应用更改') && text(tree).includes('访问码登录：将关闭'));
  tree = await h.click(btn(tree, '取消'));
  assert.equal(switchByLabel(tree, '访问码登录').props['aria-checked'], 'true');
  const status2 = baseStatus();
  Object.assign(status2, { addresses: [status2.addresses[0]], accessCodeEnabled: false, accessCode: '', accessCodeUsable: false });
  const config2 = baseConfig();
  config2.values.lanAccess = 'auto'; config2.readOnly.bind = ['auto'];
  const tree2 = await createHarness({ status: status2, config: config2 }).mount();
  const lanAddr = byClass(tree2, 'rc-lan-address')[0];
  assert.ok(lanAddr && lanAddr.props.className.includes('is-missing')); assert.equal(text(lanAddr), '没有发现局域网地址；检查网络连接或运行诊断'); assert.equal(btn(tree2, '开启局域网访问'), null);
  assert.ok(text(rowOf(tree2, '局域网访问')).includes('已开启，但当前没有发现局域网地址；上方连接入口暂无「局域网 · WLAN」，请检查网络连接或运行诊断。')); assert.equal(text(tree2).includes('上方连接入口包含「局域网 · WLAN」'), false);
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
  assert.equal(byClass(tree, 'rc-note-block').length, 0); assert.ok(text(rowOf(tree, '访问码登录')).includes('公网入口也可用此码登录。关闭后，新设备只能扫码配对；已配对设备不受影响。')); assert.ok(text(byClass(tree, 'rc-warn-line')[0]).includes('公网入口也可用此码登录（风险较高）；建议只把码给可信设备。'));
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
  assert.ok(txt.includes('确认应用更改')); assert.ok(txt.includes('局域网访问：将关闭；局域网入口消失，已配对局域网设备会断开。')); assert.ok(txt.includes('监听端口 18765 → 18800：远程服务将重启，远程连接短暂中断，已配对设备无需重配。'));
  assert.deepEqual(h.requests.filter((r) => r.path === '/config/apply').pop().body, { baseRevision: 'rev-2' });
  tree = await h.click(btn(tree, '取消'));
  assert.equal(text(tree).includes('确认应用更改'), false); assert.equal(h.server.config.values.port, 18800); assert.equal(h.server.status.configState.pendingFields.length, 2);
  tree = await h.click(btn(tree, '应用更改'));
  tree = await h.click(btn(tree, '确认并继续'));
  const applied = h.requests.filter((r) => r.path === '/config/apply').pop().body;
  assert.equal(applied.baseRevision, 'rev-2'); assert.deepEqual(applied.confirm, ['lanAccess', 'port']);
  txt = text(tree);
  assert.equal(txt.includes('配置文件有更新，尚未应用'), false); assert.equal(txt.includes('当前局域网地址：'), false); assert.equal(switchByLabel(tree, '局域网访问').props['aria-checked'], 'false');
  assert.equal(switchByLabel(tree, '局域网访问').props.disabled, false); assert.ok(txt.includes('访问码登录已开启，但当前没有可用入口。'));
  assert.ok(text(byClass(tree, 'rc-note-block')[0]).includes('局域网访问已关闭；在卡片顶部开启「局域网访问」后即可使用。'));
  const s2 = baseStatus(); s2.addresses = []; Object.assign(s2, { accessCodeUsable: false, accessCodePublic: false, lanAccess: 'loopback' });
  const c2 = baseConfig(); c2.values.lanAccess = 'auto'; c2.values.publicBaseUrls = []; c2.values.publicLabels = {}; c2.readOnly.bind = ['auto'];
  Object.assign(c2, { revision: 'rev-2', state: 'external-change', pendingFields: ['bind'], restartFields: ['bind'] });
  Object.assign(s2.configState, { revision: 'rev-2', state: 'external-change', pendingFields: ['bind'], restartFields: ['bind'] });
  const t2 = await createHarness({ status: s2, config: c2 }).mount();
  const m2 = byClass(t2, 'rc-note-block')[0];
  assert.ok(m2 && text(m2).includes('访问码登录已开启，但当前没有可用入口。') && text(m2).includes('局域网访问有更新尚未应用；先应用待处理更改后即可使用。'));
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
  assert.ok(txt.includes('应用失败且自动恢复未完成：启动超时')); assert.ok(txt.includes('远程服务当前不可用'));
  assert.ok(txt.includes('remote-control-config.rejected-1.json') && txt.includes('remote-control-config.json'));
  assert.ok(byClass(tree, 'rc-pending').length === 1 && byClass(tree, 'rc-pending')[0].props.className.includes('is-error')); assert.equal(txt.includes('配置文件有更新，尚未应用'), false);
  assert.equal(btn(tree, '应用更改'), null); assert.equal(byClass(tree, 'rc-inline-apply').length, 0); assert.ok(btn(tree, '重试恢复') && btn(tree, '运行诊断')); assert.ok(txt.includes('未运行'));

  mode = 'recoveryFail';
  tree = await h.click(btn(tree, '重试恢复'));
  let applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 2, 'retry recovery posts to /config/apply'); assert.equal(applies[1].method, 'POST'); assert.equal(applies[1].body.baseRevision, 'rev-2');
  txt = text(tree);
  assert.ok(txt.includes('应用失败且自动恢复未完成：启动超时') && txt.includes('remote-control-config.rejected-1.json'), 'original details kept');
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n) === '恢复失败：远程服务重启后提前退出').length === 1); assert.equal(btn(tree, '应用更改'), null);
  assert.equal(byClass(tree, 'rc-inline-apply').length, 0);

  mode = 'ok';
  tree = await h.click(btn(tree, '重试恢复'));
  applies = h.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 3); assert.equal(applies[2].body.baseRevision, 'rev-2');
  txt = text(tree);
  assert.equal(txt.includes('应用失败且自动恢复未完成'), false); assert.equal(txt.includes('remote-control-config.rejected-1.json'), false); assert.equal(btn(tree, '重试恢复'), null);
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
test('panel: change-code modal prefills/selects 6 digits, filters input, validates, handles 409, sends set payload, restores focus', async () => {
  const h = createHarness();
  let tree = await h.mount();
  let opener = byAria(tree, '更换访问码')[0];
  opener.focus();
  tree = await h.click(opener);
  h.fireTimers(10);
  const modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(modal && text(modal).includes('更换访问码') && text(modal).includes('保存并更换')); assert.ok(text(modal).includes('保存后旧访问码立即失效，不会中断连接。'));
  assert.equal(/1\s*秒|短暂中断/.test(text(modal)), false, 'no disconnect promise in change modal');
  let input = byId(tree, 'rc-code-input');
  assert.ok(/^\d{6}$/.test(input.props.value) && input.props.value !== '123456'); assert.equal(input.props.maxLength, 6);
  assert.ok(input.focusCalls >= 1 && input.selectCalls >= 1, 'prefill focused and fully selected');
  const firstCode = input.props.value;
  tree = await h.docKey('Escape');
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0); assert.equal(h.doc.activeElement && h.doc.activeElement.props['aria-label'], '更换访问码');
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  opener = byAria(tree, '更换访问码')[0];
  opener.focus();
  tree = await h.click(opener);
  h.fireTimers(10);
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
  tree = await h.click(btn(tree, '保存并更换'));
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('请输入 6 位数字。')).length === 1); assert.equal(byId(tree, 'rc-code-input').props.value, '12');
  assert.equal(byId(tree, 'rc-code-input').props['aria-invalid'], 'true'); assert.equal(byClass(tree, 'rc-modal-fallback').length, 1);
  assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  tree = await h.change(byId(tree, 'rc-code-input'), '123456');
  tree = await h.click(btn(tree, '保存并更换'));
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('新访问码与当前相同。')).length === 1); assert.equal(h.requests.filter((r) => r.path === '/access-code').length, 0);
  tree = await h.change(byId(tree, 'rc-code-input'), '246810');
  h.server.rev = 2;
  h.server.config.revision = 'rev-2'; h.server.config.values.port = 18888; h.server.status.configState.revision = 'rev-2';
  tree = await h.click(btn(tree, '保存并更换'));
  assert.ok(all(tree, (n) => n.props.role === 'alert' && text(n).includes('配置文件刚被修改，未保存')).length === 1); assert.equal(byId(tree, 'rc-code-input').props.value, '246810');
  let posts = h.requests.filter((r) => r.path === '/access-code' && r.method === 'POST');
  assert.deepEqual(posts[0].body, { baseRevision: 'rev-1', action: 'set', value: '246810' }); assert.equal(h.server.status.accessCode, '123456');
  tree = await h.click(btn(tree, '保存并更换'));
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
  assert.ok(panel); assert.deepEqual(byClass(panel, 'rc-adv-group-title').map((n) => text(n)), ['公网入口', '网络与有效期', '安全与外部（只读）']);
  for (const s of ['端口被占用时会自动改用其他端口；这里填写的值不会被改写。', '由 DSH 自动提供', '脚本：C:\\dsh-remote\\start-tunnel.ps1', '日志级别（当前未生效）：info', '另有 1 项未识别，原样保留', '允许公网使用访问码', '监听地址']) {
    assert.ok(txt0.includes(s), 'expanded content: ' + s);
  }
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
  tree = await h.click(btn(tree, '+ 添加'));
  assert.ok(byId(tree, 'rc-adv-url-1'));
  tree = await h.change(byId(tree, 'rc-adv-url-1'), 'ftp://bad');
  tree = await h.click(save(tree));
  assert.ok(text(tree).includes('请输入 http:// 或 https:// 开头的完整入口地址。')); assert.equal(posts(), 0);
});
test('panel: advanced save sends dirty changes, confirms impact fields, discards locally and reports applied', async () => {
  const h = createHarness({ status: withOldDevice() });
  let tree = await h.mount();
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  tree = await h.click(btn(tree, '+ 添加'));
  tree = await h.change(byId(tree, 'rc-adv-url-1'), 'https://new.example.test');
  tree = await h.change(byId(tree, 'rc-adv-label-1'), 'New Entry');
  tree = await h.change(byId(tree, 'rc-adv-port'), '18800');
  tree = await h.change(byId(tree, 'rc-adv-ttl'), '60');
  tree = await h.change(byId(tree, 'rc-adv-age'), '7');
  let txt = text(tree);
  assert.ok(txt.includes('超过 7 天未使用的已配对设备将在下次远程服务启动时移除，需重新配对；若本次保存触发重启，则立即移除。其中约 1 台已超期。')); assert.equal(txt.includes('。 其中'), false); assert.ok(btn(tree, '放弃更改') && btn(tree, '保存并应用'));
  tree = await h.click(btn(tree, '保存并应用'));
  txt = text(tree);
  assert.ok(txt.includes('确认应用更改') && txt.includes('监听端口 18765 → 18800') && txt.includes('设备登录有效期 30 → 7 天'));
  const first = h.requests.filter((r) => r.path === '/config' && r.method === 'POST')[0];
  assert.equal(first.headers['x-dsh-remote-control'], '1'); assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(first.body.baseRevision, 'rev-1'); assert.deepEqual(first.body.changes, {
    port: 18800, pairTtlMinutes: 60, deviceMaxAgeDays: 7,
    publicBaseUrls: ['https://remote.example.test', 'https://new.example.test'],
    publicLabels: { 'remote.example.test': '自建服务器', 'new.example.test': 'New Entry' },
  });
  assert.equal(first.body.confirm, undefined);
  tree = await h.click(btn(tree, '取消'));
  assert.equal(text(tree).includes('确认应用更改'), false); assert.equal(h.server.config.values.port, 18765); assert.equal(byId(tree, 'rc-adv-port').props.value, '18800');
  tree = await h.click(btn(tree, '保存并应用'));
  tree = await h.click(btn(tree, '确认并继续'));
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
  assert.equal(text(byClass(tree, 'rc-adv-summary')[0]), '草稿未保存 · 配置有冲突');
  const row = byClass(tree, 'rc-save-row')[0];
  assert.ok(row && text(row).includes('配置文件已在别处修改。当前草稿尚未保存。')); assert.ok(text(row).includes('「放弃草稿并重新载入」会用磁盘最新值替换表单。')); assert.equal(btn(tree, '保存并应用'), null);
  assert.equal(byId(tree, 'rc-adv-port').props.value, '19000');
  const discard = btn(tree, '放弃草稿并重新载入');
  assert.ok(discard && discard.props.id === 'rc-adv-discard');
  tree = await h.click(discard);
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
  assert.ok(txt.includes('配置文件为只读，无法在面板保存更改。') && txt.includes('配置文件为只读，暂时无法更改。')); assert.equal(switchByLabel(tree, '局域网访问').props.disabled, true);
  assert.equal(switchByLabel(tree, '访问码登录').props.disabled, true); assert.equal(byAria(tree, '更换访问码')[0].props.disabled, true);
  assert.ok(byAria(tree, '复制访问码')[0].props.disabled !== true, 'copy still works in readonly'); assert.equal(byClass(tree, 'rc-inline-apply').length, 0);
  assert.equal(btn(tree, '应用更改'), null);
  tree = await h.click(byClass(tree, 'rc-adv-toggle')[0]);
  assert.ok(text(tree).includes('配置文件不可写，无法保存更改。')); assert.equal(byId(tree, 'rc-adv-port').props.disabled, true);
  const status2 = baseStatus();
  status2.running = false;
  Object.assign(status2.configState, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const config2 = baseConfig();
  Object.assign(config2, { state: 'invalid', parseError: 'line 12 column 3: expected `,`' });
  const h2 = createHarness({ status: status2, config: config2 });
  let tree2 = await h2.mount();
  assert.equal(text(tree2).includes('配置文件无法解析：第 12 行'), false, 'parse error debounced on first sight'); assert.ok(text(tree2).includes('配置文件有误，暂时无法更改。'));
  assert.equal(switchByLabel(tree2, '局域网访问').props.disabled, true);
  tree2 = await h2.focusWindow();
  txt = text(tree2);
  assert.ok(txt.includes('配置文件无法解析：第 12 行第 3 列，expected `,`。当前仍按上次设置运行；面板不会覆盖这个文件。')); assert.ok(txt.includes('C:\\Users\\demo\\.dsh\\remote-control-config.json'));
  assert.ok(btn(tree2, '重新读取')); assert.equal(switchByLabel(tree2, '访问码登录').props.disabled, true);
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
  assert.ok(modal.includes('会同时应用待处理更新（不会额外中断连接）。'));

  const h2 = createHarness();
  await h2.mount();
  markExternal(h2.server, { configValues: { port: 18800 }, pendingFields: ['port'] });
  let t2 = await h2.focusWindow();
  t2 = await h2.click(btn(t2, '应用更改'));
  assert.ok(text(byClass(t2, 'rc-modal-fallback')[0]).includes('监听端口 18765 → 18800'));
  // While the confirm dialog is open the disk changes again (new revision + more impact fields).
  h2.server.config.readOnly.allowPublicAccessCode = true;
  markExternal(h2.server, { configValues: { deviceMaxAgeDays: 7 }, pendingFields: ['port', 'deviceMaxAgeDays', 'allowPublicAccessCode'] });
  t2 = await h2.click(btn(t2, '确认并继续'));
  let applies = h2.requests.filter((r) => r.path === '/config/apply');
  assert.equal(applies.length, 2); assert.equal(applies[0].body.confirm, undefined); assert.equal(applies[1].body.baseRevision, 'rev-2', 'first confirm still uses the old revision');
  assert.deepEqual(applies[1].body.confirm, ['port']);
  modal = text(byClass(t2, 'rc-modal-fallback')[0]);
  assert.ok(modal.includes('配置文件刚被修改，已更新确认内容，请核对后再确认。'), 'confirm 409 note'); assert.ok(modal.includes('监听端口 18765 → 18800'));
  assert.ok(modal.includes('设备登录有效期 30 → 7 天'), 'recomputed plan adds device-age impact'); assert.ok(modal.includes('允许公网使用访问码：将开启'), 'recomputed plan adds public-code impact');
  assert.ok(byClass(t2, 'rc-modal-fallback').length === 1, 'confirm dialog stays open after 409');
  t2 = await h2.click(btn(t2, '确认并继续'));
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
  assert.ok(txt.includes('连通性') && txt.includes('本机检查通过不代表另一台设备能连上')); assert.ok(txt.includes('DSH 网页服务') && txt.includes('可访问（需登录） · 12 ms'));
  assert.ok(txt.includes('已配对 1 台设备 · 访问码已启用') && txt.includes('未识别的检查项')); assert.equal(byClass(modal, 'rc-diag-item').length, 3);
  tree = await h.click(btn(tree, '关闭'));
  assert.equal(byClass(tree, 'rc-modal-fallback').length, 0);
  h.server.doctorFail = true;
  tree = await h.click(btn(tree, '运行诊断'));
  modal = byClass(tree, 'rc-modal-fallback')[0];
  assert.ok(all(modal, (n) => n.props.role === 'alert' && text(n).includes('诊断失败：boom')).length === 1);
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
  assert.ok(doctorReq && doctorReq.signal); assert.ok(text(byClass(tree, 'rc-modal-fallback')[0]).includes('检查中…'));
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
  tree = await h.change(byId(tree, 'rc-adv-age'), '7');
  txt = text(tree);
  assert.ok(txt.includes('Paired devices unused for more than 7 days will be removed at the next remote service start and must pair again; if this save triggers a restart, they are removed immediately. Already past due: about 1.'));
  assert.equal(txt.includes('immediately.  Already'), false, 'single space before approx clause');
  tree = await h.click(btn(tree, 'Run diagnosis'));
  const diag = text(byClass(tree, 'rc-modal-fallback')[0]);
  assert.ok(diag.includes("A local pass doesn't guarantee another device can connect") && diag.includes('Paired devices: 1 · Access code on'));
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
  assert.ok(etxt.includes('Listen port 18765 → 18800: the remote service will restart; remote connections drop briefly; paired devices stay paired.'));
  assert.equal(/remote control core/i.test(etxt), false);
  const hu = createHarness({ config: null, lang: 'en-US' });
  const ut = await hu.mount();
  assert.ok(text(ut).includes('The remote service is out of date') && /remote control core/i.test(text(ut)) === false);
});
