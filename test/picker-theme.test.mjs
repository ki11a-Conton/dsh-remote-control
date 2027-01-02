/**
 * Remote directory picker tests for client.js.
 *
 * The picker is the browser half of the remote "add workspace" flow: on a
 * non-local page `apply()` patches `remote.directoryPicker.pick` with a DOM
 * modal backed by POST /__remote_ui__/dirs. These tests load client.js in a
 * fresh VM context (same module-loader path as browser-compat.test.mjs), give
 * it a minimal fake DOM and a mocked fetch, then drive the picker the way a
 * remote browser does.
 *
 * Coverage: CSS theme contract (tokens/fallbacks/dark sets/no inline colors),
 * open/navigate flow, input + dirty-draft guard, named action button and
 * current crumb, empty/truncated states, loading block and stale rows, single
 * instance and style-once injection, B1 submit guard (loading/failure),
 * localized errors with retry focus, five close paths with resolve-once
 * cleanup, focus/scroll restoration, inert/Escape/Tab accessibility,
 * visualViewport sync and cleanup, POSIX/deep crumbs with chevron separators,
 * one-time pick patching, remote-only installation and the English label
 * fallback. Real-browser layout/contrast checks live outside this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');

const PICKER_STYLE_ID = 'dsh-remote-control-picker-css';
const PANEL_STYLE_ID = 'dsh-remote-control-panel-css';
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/i;

// ---------------------------------------------------------------------------
// Minimal fake DOM for the picker's createElement/attribute/class/event/focus
// surface. Selectors support tag, .class and [attr] tokens (no combinators).
// ---------------------------------------------------------------------------

class FakeClassList {
  constructor(element) { this.element = element; }
  _names() { return new Set(String(this.element.className || '').split(/\s+/).filter(Boolean)); }
  _write(names) { this.element.className = [...names].join(' '); }
  add(...names) {
    const set = this._names();
    for (const name of names) set.add(name);
    this._write(set);
  }
  remove(...names) {
    const set = this._names();
    for (const name of names) set.delete(name);
    this._write(set);
  }
  contains(name) { return this._names().has(name); }
}

function matchesSelector(element, selector) {
  const sel = selector.trim();
  if (!sel || /\s/.test(sel)) return false;
  const token = /([a-zA-Z][\w-]*)|\.([\w-]+)|\[([\w-]+)\]/g;
  let consumed = 0;
  let matched = false;
  let part;
  while ((part = token.exec(sel)) !== null) {
    if (part.index !== consumed) return false;
    consumed = token.lastIndex;
    if (part[1]) {
      if (element.tagName !== part[1].toUpperCase()) return false;
    } else if (part[2]) {
      if (!element.classList.contains(part[2])) return false;
    } else if (!element.hasAttribute(part[3])) {
      return false;
    }
    matched = true;
  }
  return matched && consumed === sel.length;
}

function addListener(map, type, listener) {
  if (!map.has(type)) map.set(type, []);
  const list = map.get(type);
  if (!list.includes(listener)) list.push(listener);
}

function removeListener(map, type, listener) {
  const list = map.get(type);
  const index = list ? list.indexOf(listener) : -1;
  if (index !== -1) list.splice(index, 1);
}

function fireEvent(target, evt) {
  if (evt.target === undefined) evt.target = target;
  if (typeof evt.preventDefault !== 'function') {
    evt.defaultPrevented = false;
    evt.preventDefault = function preventDefault() { this.defaultPrevented = true; };
  }
  if (typeof evt.stopImmediatePropagation !== 'function') {
    evt.stopImmediatePropagation = function stopImmediatePropagation() { this.immediatePropagationStopped = true; };
  }
  for (const listener of (target.listeners.get(evt.type) || []).slice()) listener.call(target, evt);
  return !evt.defaultPrevented;
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.id = '';
    this.style = { cssText: '' };
    this.classList = new FakeClassList(this);
    this.disabled = false;
    this.inert = false;
    this.focusCalls = [];
    this.value = '';
    this.type = '';
    this.title = '';
    this.placeholder = '';
    this._text = '';
  }
  get textContent() {
    return this.children.length === 0 ? this._text : this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this._text = value === undefined || value === null ? '' : String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const index = this.children.indexOf(reference);
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      child.parentNode = null;
      const doc = this.ownerDocument;
      if (doc && doc.activeElement && child.contains(doc.activeElement)) doc.activeElement = doc.body;
    }
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get isConnected() {
    const doc = this.ownerDocument;
    if (!doc) return false;
    for (let node = this; node; node = node.parentNode) {
      if (node === doc.documentElement || node === doc) return true;
    }
    return false;
  }
  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }
  focus(options) {
    this.focusCalls.push(options === undefined ? null : options);
    if (this.isConnected && this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  getClientRects() { return this.isConnected ? [{ width: 1, height: 1 }] : []; }
  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === 'id') this.id = text;
    if (key === 'class') this.className = text;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  addEventListener(type, listener) { addListener(this.listeners, type, listener); }
  removeEventListener(type, listener) { removeListener(this.listeners, type, listener); }
  dispatchEvent(event) { return fireEvent(this, event); }
  click() { return this.dispatchEvent({ type: 'click' }); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const selectors = String(selector).split(',').map((part) => part.trim()).filter(Boolean);
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (selectors.some((sel) => matchesSelector(child, sel))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

class FakeDocument {
  constructor(options = {}) {
    this.listeners = new Map();
    this.documentElement = new FakeElement('html', this);
    this.documentElement.lang = options.lang === undefined ? 'zh-CN' : String(options.lang);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tagName) { return new FakeElement(tagName, this); }
  getElementById(id) {
    const stack = [this.documentElement];
    while (stack.length > 0) {
      const element = stack.pop();
      if (element.id === id) return element;
      for (const child of element.children) stack.push(child);
    }
    return null;
  }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  addEventListener(type, listener) { addListener(this.listeners, type, listener); }
  removeEventListener(type, listener) { removeListener(this.listeners, type, listener); }
  dispatchEvent(event) { return fireEvent(this, event); }
}

function* walkElements(root) {
  yield root;
  for (const child of root.children) yield* walkElements(child);
}

// ---------------------------------------------------------------------------
// Virtual host filesystem served by the mocked /__remote_ui__/dirs route.
// ---------------------------------------------------------------------------

const DRIVES = ['C:\\', 'D:\\'];
const crumbsOf = (root, ...parts) => {
  const sep = root.includes('\\') ? '\\' : '/';
  const crumbs = [{ name: root, path: root }];
  let current = root;
  for (const part of parts) {
    current = current.endsWith(sep) ? current + part : current + sep + part;
    crumbs.push({ name: part, path: current });
  }
  return crumbs;
};
const folder = (name, target, hidden = false) => ({ name, path: target, hidden });
const listing = (target, names, entries, truncated = false) => ({
  path: target,
  crumbs: names,
  roots: DRIVES,
  entries,
  truncated,
});

const LISTINGS = {
  'C:\\': listing('C:\\', crumbsOf('C:\\'), [
    folder('Users', 'C:\\Users'),
    folder('$Recycle.Bin', 'C:\\$Recycle.Bin', true),
    folder('empty', 'C:\\empty'),
    folder('huge', 'C:\\huge'),
  ]),
  'C:\\Users': listing('C:\\Users', crumbsOf('C:\\', 'Users'), [folder('alice', 'C:\\Users\\alice')]),
  'C:\\Users\\alice': listing('C:\\Users\\alice', crumbsOf('C:\\', 'Users', 'alice'), [
    folder('docs', 'C:\\Users\\alice\\docs'),
    folder('.config', 'C:\\Users\\alice\\.config', true),
  ]),
  'C:\\Users\\alice\\docs': listing('C:\\Users\\alice\\docs', crumbsOf('C:\\', 'Users', 'alice', 'docs'), []),
  'C:\\empty': listing('C:\\empty', crumbsOf('C:\\', 'empty'), []),
  'C:\\huge': listing('C:\\huge', crumbsOf('C:\\', 'huge'), [folder('d0001', 'C:\\huge\\d0001')], true),
  'D:\\': listing('D:\\', crumbsOf('D:\\'), [folder('Projects', 'D:\\Projects')]),
};

const POSIX_ROOT = {
  path: '/',
  home: '/home/alice',
  crumbs: crumbsOf('/'),
  roots: [],
  entries: [folder('home', '/home')],
  truncated: false,
};
const POSIX_DEEP = {
  path: '/home/alice/projects',
  home: '/home/alice',
  crumbs: crumbsOf('/', 'home', 'alice', 'projects'),
  roots: [],
  entries: [folder('app', '/home/alice/projects/app')],
  truncated: false,
};

function jsonResponse(data, options = {}) {
  const ok = options.ok === undefined ? true : !!options.ok;
  return { ok, status: options.status === undefined ? (ok ? 200 : 500) : options.status, json: async () => data };
}

function createVisualViewport(options = {}) {
  const listeners = new Map();
  const viewport = {
    height: options.height === undefined ? 800 : options.height,
    offsetTop: options.offsetTop === undefined ? 0 : options.offsetTop,
    addEventListener(type, listener) { addListener(listeners, type, listener); },
    removeEventListener(type, listener) { removeListener(listeners, type, listener); },
    fire(type) {
      for (const listener of (listeners.get(type) || []).slice()) listener.call(viewport, { type });
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
  };
  return viewport;
}

function errorResponse(status, payload) {
  return { ok: false, status, json: async () => payload };
}

function defaultResponder(record) {
  const requested = record.body && typeof record.body.path === 'string' ? record.body.path : '';
  const entry = LISTINGS[requested === '' ? 'C:\\' : requested];
  if (!entry) return errorResponse(404, { error: 'not-found', message: 'ENOENT: ' + requested });
  return jsonResponse(JSON.parse(JSON.stringify(entry)));
}

// ---------------------------------------------------------------------------
// VM harness: load client.js, build the plugin module and apply() it remotely.
// ---------------------------------------------------------------------------

const REACT_STUB = {
  Fragment: 'Fragment',
  createElement: (type, props, ...children) => ({ type, props, children }),
  useCallback: (fn) => fn,
  useEffect() {},
  useRef: (value) => ({ current: value }),
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
};

function createHarness(options = {}) {
  const document = new FakeDocument({ lang: options.lang });
  const navLang = options.navLang || (options.lang === 'en' ? 'en-US' : 'zh-CN');
  const fetchState = { requests: [], responder: options.responder || defaultResponder };
  const visualViewport = options.visualViewport ? createVisualViewport(options.visualViewport) : null;

  async function fetchMock(url, init = {}) {
    if (String(url).endsWith('/__remote_control__/whoami')) {
      return errorResponse(404, { ok: false, error: 'not-an-admin' });
    }
    let body = null;
    try { body = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch { body = null; }
    const record = {
      url, method: init.method, headers: init.headers || {}, body, rawBody: init.body,
      cache: init.cache, credentials: init.credentials,
    };
    fetchState.requests.push(record);
    return await fetchState.responder(record, init);
  }

  const localStorage = { removed: [], removeItem(key) { this.removed.push(key); } };
  const sandbox = {
    console, AbortController, AbortSignal, URL, Blob, document, fetch: fetchMock, localStorage,
    navigator: { language: navLang, languages: [navLang], userAgent: '' },
    location: options.location || { protocol: 'https:', hostname: 'remote.example', host: 'remote.example' },
  };
  if (visualViewport) sandbox.visualViewport = visualViewport;
  const context = vm.createContext(sandbox);
  vm.runInContext(
    'globalThis.window = globalThis; globalThis.__ModuleLoader__ = { load(registration) { globalThis.__registration = registration; } };',
    context,
  );
  vm.runInContext(clientSource, context, { filename: 'client.js' });
  const registration = vm.runInContext('__registration', context);
  const plugin = registration.factory((id) => {
    if (id === 'react') return REACT_STUB;
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
    throw new Error('Unexpected require: ' + id);
  });

  const state = { injectCalls: [], slotInjects: [], pickerNs: options.pickerNs || {} };
  const applyCtx = {
    inject(names, callback) {
      state.injectCalls.push({ names: Array.from(names || []), callback });
      if (typeof callback === 'function') callback({ remote: { directoryPicker: state.pickerNs } });
    },
    slots: {
      inject(name, callback) {
        state.slotInjects.push(name);
        if (typeof callback === 'function') callback();
      },
      register(descriptor) { return descriptor; },
    },
  };
  if (options.noInject) {
    delete applyCtx.inject;
    applyCtx.remote = { directoryPicker: state.pickerNs };
  }
  const apply = () => plugin.apply(applyCtx);
  apply();

  return {
    document,
    fetchState,
    localStorage,
    state,
    visualViewport,
    apply,
    flush: () => new Promise((resolve) => setImmediate(resolve)),
    get pickerNs() { return state.pickerNs; },
    pick() { return state.pickerNs.pick(); },
  };
}

function openPicker(h) {
  return { promise: h.pick(), overlay: h.document.querySelector('[data-dsh-remote-dir-picker]') };
}

function rowNames(overlay) {
  return overlay.querySelectorAll('[data-rcp-entry]').map((row) => row.querySelector('.rcp-row-name').textContent);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function extractBlock(css, marker) {
  const start = css.indexOf(marker);
  assert.notEqual(start, -1, `missing CSS block marker: ${marker}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  assert.notEqual(close, -1, `missing closing brace after: ${marker}`);
  return css.slice(open + 1, close);
}

function rcpNames(block) {
  return [...new Set([...block.matchAll(/--rcp-([a-z0-9-]+)\s*:/g)].map((match) => match[1]))].sort();
}

// ---------------------------------------------------------------------------
// 1. CSS theme contract
// ---------------------------------------------------------------------------

test('picker CSS: DSH tokens with fallbacks, dark parity, color-mix fallbacks, touch targets and compact layout', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  await h.flush();

  const style = h.document.getElementById(PICKER_STYLE_ID);
  assert.ok(style, 'style#dsh-remote-control-picker-css is injected');
  assert.equal(style.getAttribute('data-dsh-remote-control'), 'picker');
  const css = style.textContent;

  // Required DSH semantic tokens; every reference carries a fallback.
  for (const token of [
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-label-primary',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-border-l2',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-bg-mask-1',
  ]) {
    assert.ok(css.includes(token), `picker CSS references ${token}`);
  }
  assert.equal(css.match(/var\(--dsw-[a-z0-9-]+\)/g), null, 'every var(--dsw-*) reference has a fallback');

  // Explicit dark selectors and the guarded prefers-color-scheme fallback.
  assert.ok(css.includes('body[data-ds-dark-theme] [data-dsh-remote-dir-picker]'));
  assert.ok(css.includes("html[data-ds-theme-source='dark'] [data-dsh-remote-dir-picker]"));
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
  const mediaAt = css.indexOf('@media (prefers-color-scheme: dark)');
  const mediaRuleAt = css.indexOf('html:not([data-ds-theme-source]) [data-dsh-remote-dir-picker] {');
  const explicitDarkAt = css.indexOf("html[data-ds-theme-source='dark'] [data-dsh-remote-dir-picker],");
  assert.ok(mediaRuleAt > mediaAt, 'media fallback lives inside the prefers-color-scheme block');
  assert.ok(explicitDarkAt > mediaRuleAt, 'media fallback is guarded and precedes the explicit dark selectors');

  // Light, media-dark and explicit-dark blocks define the same --rcp-* names;
  // dark blocks swap the values and set color-scheme.
  const baseBlock = extractBlock(css, '[data-dsh-remote-dir-picker] {');
  const mediaDark = extractBlock(css, 'html:not([data-ds-theme-source]) [data-dsh-remote-dir-picker] {');
  const explicitDark = extractBlock(css, 'body[data-ds-dark-theme] [data-dsh-remote-dir-picker] {');
  const baseNames = rcpNames(baseBlock);
  assert.ok(baseNames.length >= 17 && baseNames.includes('focus-ring'), 'full --rcp-* fallback set');
  assert.deepEqual(rcpNames(mediaDark), baseNames, 'media dark defines the same --rcp-* names');
  assert.deepEqual(rcpNames(explicitDark), baseNames, 'explicit dark defines the same --rcp-* names');
  const valueOf = (block, name) => (block.match(new RegExp(`--rcp-${name}:\\s*([^;]+);`)) || [])[1];
  for (const name of ['bg', 'text', 'border', 'shadow', 'focus-ring']) {
    assert.notEqual(valueOf(mediaDark, name), valueOf(baseBlock, name), `dark flips --rcp-${name}`);
    assert.equal(valueOf(explicitDark, name), valueOf(mediaDark, name), `explicit dark matches media dark for --rcp-${name}`);
  }
  for (const darkBlock of [mediaDark, explicitDark]) assert.match(darkBlock, /color-scheme:\s*dark;/);
  assert.match(baseBlock, /--rcp-shadow:[^;]*0 0 0 0\.5px var\(--rcp-border\)/, 'fallback shadow carries the ring');
  const usedRcp = [...new Set([...css.matchAll(/var\(--rcp-([a-z0-9-]+)/g)].map((match) => match[1]))].sort();
  assert.deepEqual(usedRcp, baseNames, 'every --rcp-* reference is defined in the fallback set');

  // Key semantic-token wiring and the borderless elevation panel.
  assert.match(css, /\[data-dsh-remote-dir-picker\] \{[^}]*background:\s*var\(--dsw-alias-bg-mask-1, var\(--rcp-backdrop\)\)/);
  const panelBlock = extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-panel {');
  assert.match(panelBlock, /border:\s*0;/);
  assert.match(panelBlock, /background:\s*var\(--dsw-alias-bg-layer-2, var\(--rcp-bg\)\)/);
  assert.match(panelBlock, /color:\s*var\(--dsw-alias-label-primary, var\(--rcp-text\)\)/);
  assert.match(panelBlock, /box-shadow:\s*var\(--dsw-elevation-prominent, var\(--rcp-shadow\)\)/);
  const primaryBlock = extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-btn-primary {');
  assert.match(primaryBlock, /background:\s*var\(--dsw-alias-button-primary-fill, var\(--rcp-primary-bg\)\)/);
  assert.match(primaryBlock, /color:\s*var\(--dsw-alias-label-primary-foreground, var\(--rcp-primary-text\)\)/);

  // color-mix() declarations keep a solid color fallback before them.
  for (const [marker, token] of [
    ['.rcp-status.is-error {', '--dsw-alias-state-error-primary, var(--rcp-danger)'],
  ]) {
    const block = extractBlock(css, `[data-dsh-remote-dir-picker] ${marker}`);
    const pureAt = block.indexOf('color: var(');
    const mixAt = block.indexOf('color: color-mix(');
    assert.ok(pureAt !== -1 && mixAt > pureAt, `${marker} has a solid fallback before color-mix`);
    assert.ok(block.includes(token), `${marker} mixes ${token}`);
  }

  // Touch targets, scrollable list, scrollable crumb/root rows and compact mode.
  assert.match(extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-crumb {'), /(?:^|\n)\s*(?:min-)?height:\s*40px;/);
  const crumbBlock = extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-crumb {');
  assert.match(crumbBlock, /color:\s*var\(--dsw-alias-label-secondary, var\(--rcp-text-muted\)\)/);
  assert.match(crumbBlock, /text-decoration:\s*none;/);
  assert.equal(crumbBlock.includes('text-decoration: underline'), false, 'ancestor crumbs are not underlined links');
  const sepBlock = extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-crumb-sep::before {');
  assert.match(sepBlock, /border-right:\s*1px solid currentColor;/);
  assert.match(sepBlock, /transform:\s*rotate\(-45deg\)/);
  assert.match(extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-chip {'), /min-height:\s*44px;/);
  assert.match(extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-foot .rcp-btn {'), /min-height:\s*44px;/);
  const listBlock = extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-list {');
  assert.match(listBlock, /flex:\s*1 1 0;/);
  assert.match(listBlock, /min-height:\s*0;/);
  for (const cls of ['.rcp-crumbs', '.rcp-roots']) {
    const block = extractBlock(css, `[data-dsh-remote-dir-picker] ${cls} {`);
    assert.match(block, /flex-wrap:\s*nowrap;/);
    assert.match(block, /overflow-x:\s*auto;/);
  }
  const compactAt = css.indexOf('@media (max-height: 420px)');
  assert.ok(compactAt > 0, 'compact short-viewport layout exists');
  assert.match(css.slice(compactAt), /\.rcp-row \{ min-height: 44px;/);
  assert.match(extractBlock(css, '[data-dsh-remote-dir-picker] .rcp-btn:disabled {'), /cursor:\s*not-allowed;/);

  // No hard-coded colors outside --rcp-*; no inline colors on rendered elements.
  const withoutCustomProperties = css.replace(/--[\w-]+\s*:[^;{}]+;/g, '');
  assert.equal(
    withoutCustomProperties.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g),
    null,
    'no color literals outside --rcp-* definitions',
  );
  for (const element of walkElements(overlay)) {
    const inline = `${element.style.cssText} ${element.getAttribute('style') || ''}`;
    assert.equal(COLOR_LITERAL_RE.test(inline), false, `no inline color on <${element.tagName}>`);
  }
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

// ---------------------------------------------------------------------------
// 2. Open / navigate
// ---------------------------------------------------------------------------

test('picker: opens with title, input, roots, crumbs and hidden rows; navigates via entry, crumb and drive', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  assert.ok(overlay);
  assert.equal(overlay.parentNode, h.document.body);
  assert.equal(overlay.getAttribute('role'), 'dialog');
  assert.equal(overlay.getAttribute('aria-modal'), 'true');
  const panel = overlay.querySelector('[data-rcp-panel]');
  assert.equal(overlay.querySelector('.rcp-title').textContent, '选择工作区文件夹');
  const input = overlay.querySelector('[data-rcp-input]');
  assert.equal(input.placeholder, '输入路径');
  assert.equal(overlay.querySelector('[data-rcp-go]').textContent, '前往');
  assert.equal(overlay.querySelector('[data-rcp-cancel]').textContent, '取消');
  const select = overlay.querySelector('[data-rcp-select]');
  assert.equal(select.textContent, '选择文件夹');
  assert.equal(overlay.querySelector('[data-rcp-close]').getAttribute('aria-label'), '取消');
  const status = overlay.querySelector('[data-rcp-status]');
  assert.equal(status.textContent, '正在读取…');
  const list = overlay.querySelector('[data-rcp-list]');
  assert.equal(list.getAttribute('aria-busy'), 'true');
  assert.equal(select.disabled, true);
  assert.equal(overlay.querySelectorAll('[data-rcp-entry]').length, 0);
  const loadingBlock = overlay.querySelector('[data-rcp-loading]');
  assert.ok(loadingBlock, 'initial load shows a centered loading block');
  assert.equal(loadingBlock.querySelector('.rcp-spinner').getAttribute('aria-hidden'), 'true');

  // First request: POST {path:""} to the host dirs route.
  assert.equal(h.fetchState.requests.length, 1);
  const first = h.fetchState.requests[0];
  assert.equal(first.url, '/__remote_ui__/dirs');
  assert.equal(first.method, 'POST');
  assert.equal(first.rawBody, '{"path":""}');
  assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(first.headers['x-dsh-remote-control'], '1');

  await h.flush();
  assert.equal(input.value, 'C:\\');
  assert.equal(status.textContent, '');
  assert.equal(select.disabled, false);
  assert.equal(select.textContent, '选择「C:\\」');
  assert.equal(select.getAttribute('aria-label'), '选择「C:\\」');
  assert.equal(overlay.querySelector('[data-rcp-loading]'), null, 'loading block is replaced by rows');
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.deepEqual(overlay.querySelectorAll('.rcp-crumb').map((b) => b.textContent), ['C:\\']);
  assert.equal(overlay.querySelector('.rcp-crumb').getAttribute('aria-current'), 'location');
  assert.equal(overlay.querySelector('.rcp-crumb').classList.contains('is-current'), true);
  const rootsRow = overlay.querySelector('[data-dsh-remote-dir-roots]');
  assert.equal(rootsRow.querySelector('.rcp-roots-label').textContent, '盘符:');
  assert.deepEqual(rootsRow.querySelectorAll('.rcp-chip').map((b) => b.textContent), ['C:\\', 'D:\\']);
  assert.deepEqual(
    panel.children.map((el) => el.className),
    ['rcp-head', 'rcp-path-row', 'rcp-hint', 'rcp-crumbs', 'rcp-roots', 'rcp-list', 'rcp-status', 'rcp-foot'],
    'roots row sits between crumbs and the list',
  );
  let rows = overlay.querySelectorAll('[data-rcp-entry]');
  assert.deepEqual(rowNames(overlay), ['Users', '$Recycle.Bin', 'empty', 'huge']);
  assert.equal(rows[1].classList.contains('is-hidden'), true);
  assert.equal(rows[0].classList.contains('is-hidden'), false);

  // Entry click posts its absolute path and rerenders.
  rows[0].click();
  assert.equal(status.textContent, '正在读取…');
  assert.deepEqual(h.fetchState.requests[1].body, { path: 'C:\\Users' });
  await h.flush();
  assert.equal(input.value, 'C:\\Users');
  assert.deepEqual(rowNames(overlay), ['alice']);
  assert.deepEqual(overlay.querySelectorAll('.rcp-crumb').map((b) => b.textContent), ['C:\\', 'Users']);
  assert.equal(select.textContent, '选择「Users」');
  assert.equal(overlay.querySelectorAll('.rcp-crumb')[1].getAttribute('aria-current'), 'location');
  const sep = overlay.querySelector('.rcp-crumb-sep');
  assert.equal(sep.textContent, '', 'separator is a chevron glyph, not a slash character');
  assert.equal(sep.getAttribute('aria-hidden'), 'true');

  // Crumb click jumps back to the root.
  overlay.querySelectorAll('.rcp-crumb')[0].click();
  await h.flush();
  assert.deepEqual(h.fetchState.requests[h.fetchState.requests.length - 1].body, { path: 'C:\\' });
  assert.equal(input.value, 'C:\\');

  // Drive chip switches roots; the old roots row is replaced, not duplicated.
  const oldRoots = overlay.querySelector('[data-dsh-remote-dir-roots]');
  oldRoots.querySelectorAll('.rcp-chip')[1].click();
  await h.flush();
  assert.equal(input.value, 'D:\\');
  assert.deepEqual(rowNames(overlay), ['Projects']);
  assert.equal(oldRoots.parentNode, null);
  assert.equal(overlay.querySelectorAll('[data-dsh-remote-dir-roots]').length, 1);

  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

test('picker: Go/Enter navigate, other keys do not; empty directory and truncation status', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const input = overlay.querySelector('[data-rcp-input]');
  const go = overlay.querySelector('[data-rcp-go]');
  const status = overlay.querySelector('[data-rcp-status]');

  // Go trims the typed path.
  input.value = '  C:\\Users\\alice  ';
  go.click();
  await h.flush();
  assert.equal(input.value, 'C:\\Users\\alice');
  assert.deepEqual(rowNames(overlay), ['docs', '.config']);

  // Enter navigates; other keys do not.
  input.value = 'C:\\huge';
  const enter = { type: 'keydown', key: 'Enter' };
  input.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  await h.flush();
  assert.equal(status.textContent, '条目太多，仅显示前 1000 个');
  assert.deepEqual(rowNames(overlay), ['d0001']);
  const before = h.fetchState.requests.length;
  input.dispatchEvent({ type: 'keydown', key: 'a' });
  assert.equal(h.fetchState.requests.length, before);

  // Empty directory shows the empty state and clears truncation text.
  input.value = 'C:\\empty';
  go.click();
  await h.flush();
  assert.equal(status.textContent, '');
  assert.equal(rowNames(overlay).length, 0);
  assert.equal(overlay.querySelector('[data-rcp-empty]').textContent, '这个文件夹里没有子文件夹');
  assert.equal(overlay.querySelector('[data-dsh-remote-dir-roots]').querySelectorAll('.rcp-chip').length, 2);

  // Navigating back removes the empty state.
  input.value = 'C:\\';
  go.click();
  await h.flush();
  assert.equal(overlay.querySelector('[data-rcp-empty]'), null);
  assert.equal(rowNames(overlay).length, 4);
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

test('picker minimal: dirty draft blocks submit, current folder is named and revealed, scroll and focus recover', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const input = overlay.querySelector('[data-rcp-input]');
  const select = overlay.querySelector('[data-rcp-select]');
  const hint = overlay.querySelector('[data-rcp-hint]');
  const list = overlay.querySelector('[data-rcp-list]');
  const crumbs = overlay.querySelector('.rcp-crumbs');
  assert.equal(select.textContent, '选择「C:\\」');
  assert.equal(select.getAttribute('aria-label'), '选择「C:\\」');
  let settled = false;
  promise.then(() => { settled = true; });

  // Editing the path without submitting blocks "select current folder".
  input.value = 'C:\\Users';
  input.dispatchEvent({ type: 'input' });
  assert.equal(select.disabled, true);
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, '路径已修改，按「前往」打开后再选择。');
  select.click();
  await h.flush();
  assert.equal(settled, false, 'a dirty draft must never submit the old folder');

  // Editing back to the shown folder restores the action.
  input.value = 'C:\\';
  input.dispatchEvent({ type: 'input' });
  assert.equal(select.disabled, false);
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '');

  // Even without an input event the handler refuses a mismatched draft.
  input.value = 'C:\\Users';
  select.click();
  await h.flush();
  assert.equal(settled, false);

  // Navigating by row: old rows go stale and disabled, crumbs and focus update.
  const rows = overlay.querySelectorAll('[data-rcp-entry]');
  rows[0].focus();
  list.scrollTop = 120;
  crumbs.scrollWidth = 420;
  rows[0].click();
  assert.equal(overlay.querySelector('[data-rcp-loading]'), null, 'navigation keeps the old list instead of a loading block');
  assert.equal(list.classList.contains('is-stale'), true);
  assert.equal(rows.every((row) => row.disabled), true);
  await h.flush();
  assert.equal(select.textContent, '选择「Users」');
  assert.equal(select.getAttribute('aria-label'), '选择「Users」');
  const trail = overlay.querySelectorAll('.rcp-crumb');
  assert.deepEqual(trail.map((b) => b.textContent), ['C:\\', 'Users']);
  assert.equal(trail[1].classList.contains('is-current'), true);
  assert.equal(trail[1].getAttribute('aria-current'), 'location');
  assert.equal(crumbs.scrollLeft, 420, 'breadcrumb scrolls to the current folder');
  assert.equal(list.scrollTop, 0, 'new folder starts at the top');
  assert.equal(list.classList.contains('is-stale'), false);
  assert.equal(h.document.activeElement, overlay.querySelector('[data-rcp-entry]'), 'focus lands on the first row');
  select.click();
  await h.flush();
  assert.equal(settled, true);
  assert.equal((await promise).value, 'C:\\Users');
});

test('picker minimal: $ replacement sequences survive and only the visible short name truncates', async () => {
  const special = 'A$&B$$C';
  const longSpecial = 'A$&B$$CDEFGHIJK';
  const tricky = "A$`B$'C";
  const names = [special, longSpecial, tricky];
  const h = createHarness({
    responder: (record) => {
      const target = record.body && record.body.path;
      if (target === '' || target === 'C:\\') {
        return jsonResponse({
          path: 'C:\\',
          crumbs: crumbsOf('C:\\'),
          roots: DRIVES,
          entries: names.map((name) => folder(name, 'C:\\' + name)),
          truncated: false,
        });
      }
      const name = target.slice('C:\\'.length);
      return jsonResponse({
        path: target,
        crumbs: crumbsOf('C:\\', name),
        roots: DRIVES,
        entries: [],
        truncated: false,
      });
    },
  });
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const select = overlay.querySelector('[data-rcp-select]');
  const backToRoot = async () => {
    overlay.querySelectorAll('.rcp-crumb')[0].click();
    await h.flush();
  };

  // 7 characters: under the zh 8-char cap, so the name is verbatim everywhere.
  overlay.querySelectorAll('[data-rcp-entry]')[0].click();
  await h.flush();
  assert.equal(select.textContent, '选择「A$&B$$C」');
  assert.equal(select.getAttribute('aria-label'), '选择「A$&B$$C」');
  assert.equal(select.title, '选择「A$&B$$C」');

  // 15 characters: only the visible label truncates; aria/title keep the full name.
  await backToRoot();
  overlay.querySelectorAll('[data-rcp-entry]')[1].click();
  await h.flush();
  assert.equal(select.textContent, '选择「A$&B$$C…」');
  assert.equal(select.getAttribute('aria-label'), '选择「A$&B$$CDEFGHIJK」');
  assert.equal(select.title, '选择「A$&B$$CDEFGHIJK」');

  // $` and $' sequences are not replacement patterns either.
  await backToRoot();
  overlay.querySelectorAll('[data-rcp-entry]')[2].click();
  await h.flush();
  assert.equal(select.textContent, "选择「A$`B$'C」");
  assert.equal(select.getAttribute('aria-label'), "选择「A$`B$'C」");
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

test('picker minimal: current crumb is inert, IME Enter is ignored, Go restores the action and empty folders stay selectable', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const input = overlay.querySelector('[data-rcp-input]');
  const select = overlay.querySelector('[data-rcp-select]');
  const hint = overlay.querySelector('[data-rcp-hint]');
  const panel = overlay.querySelector('[data-rcp-panel]');

  // Clicking the current crumb while drafting must neither reload nor drop the draft.
  const currentCrumb = overlay.querySelector('.rcp-crumb.is-current');
  assert.equal(currentCrumb.getAttribute('tabindex'), '-1');
  input.value = 'D:\\Projects\\new';
  input.dispatchEvent({ type: 'input' });
  const before = h.fetchState.requests.length;
  currentCrumb.click();
  await h.flush();
  assert.equal(h.fetchState.requests.length, before, 'current crumb does not navigate');
  assert.equal(input.value, 'D:\\Projects\\new');
  assert.equal(hint.hidden, false);
  assert.equal(select.disabled, true);

  // Composition Enter must not submit the draft.
  input.focus();
  const composing = { type: 'keydown', key: 'Enter', isComposing: true };
  input.dispatchEvent(composing);
  const legacyIme = { type: 'keydown', key: 'Enter', keyCode: 229 };
  input.dispatchEvent(legacyIme);
  assert.equal(composing.defaultPrevented, false);
  assert.equal(legacyIme.defaultPrevented, false);
  assert.equal(h.fetchState.requests.length, before);

  // Editing then pressing Enter navigates: the hint clears, the action returns
  // and focus stays in the input.
  input.value = 'C:\\Users\\alice';
  input.dispatchEvent({ type: 'input' });
  const enter = { type: 'keydown', key: 'Enter' };
  input.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.equal(overlay.querySelector('[data-rcp-loading]'), null);
  await h.flush();
  assert.equal(input.value, 'C:\\Users\\alice');
  assert.equal(hint.hidden, true);
  assert.equal(hint.textContent, '');
  assert.equal(select.disabled, false);
  assert.equal(select.textContent, '选择「alice」');
  assert.equal(h.document.activeElement, input, 'Go keeps focus in the input');

  // A row click that returns an empty folder moves focus to the panel and
  // still allows selecting that folder.
  const docsRow = overlay.querySelector('[data-rcp-entry]');
  docsRow.focus();
  docsRow.click();
  await h.flush();
  assert.equal(overlay.querySelector('[data-rcp-empty]').textContent, '这个文件夹里没有子文件夹');
  assert.equal(h.document.activeElement, panel, 'empty listing falls back to the panel');
  assert.equal(select.disabled, false);
  assert.equal(select.textContent, '选择「docs」');
  select.click();
  await h.flush();
  assert.equal((await promise).value, 'C:\\Users\\alice\\docs');
});

test('picker focus: failed loads focus retry, repeat failure focuses the fresh retry, success returns to the first row', async () => {
  let fail = true;
  const h = createHarness({
    responder: (record) => (fail ? Promise.reject(new Error('offline')) : defaultResponder(record)),
  });
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const status = overlay.querySelector('[data-rcp-status]');
  const panel = overlay.querySelector('[data-rcp-panel]');
  assert.equal(overlay.querySelector('[data-rcp-loading]'), null, 'initial failure clears the loading block');
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：请检查网络连接后重试');
  assert.equal(h.document.activeElement, panel, 'initial failure leaves focus on the panel');

  const firstRetry = status.querySelector('[data-rcp-retry]');
  firstRetry.focus();
  firstRetry.click();
  assert.equal(status.textContent, '正在读取…');
  await h.flush();
  const secondRetry = status.querySelector('[data-rcp-retry]');
  assert.notEqual(secondRetry, firstRetry);
  assert.equal(secondRetry.isConnected, true);
  assert.equal(h.document.activeElement, secondRetry, 'repeat failure focuses the fresh retry button');

  fail = false;
  secondRetry.click();
  await h.flush();
  assert.equal(status.classList.contains('is-error'), false);
  assert.equal(status.textContent, '');
  assert.equal(overlay.querySelector('[data-rcp-retry]'), null);
  assert.equal(h.document.activeElement, overlay.querySelector('[data-rcp-entry]'), 'success focuses the first row');
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

// ---------------------------------------------------------------------------
// 3. Single instance, style-once and submit guard (B1)
// ---------------------------------------------------------------------------

test('picker: one open instance shares promise/overlay, injects style once and reopens fresh after close', async () => {
  const h = createHarness();
  const styleCount = () => h.document.head.children.filter((el) => el.id === PICKER_STYLE_ID).length;
  const p1 = h.pick();
  const overlay = h.document.querySelector('[data-dsh-remote-dir-picker]');
  const p2 = h.pick();
  assert.equal(p2, p1, 'second pick while loading returns the same promise');
  assert.equal(h.document.querySelectorAll('[data-dsh-remote-dir-picker]').length, 1);
  assert.equal(h.fetchState.requests.length, 1, 'second pick does not reload the listing');
  await h.flush();
  const style = h.document.getElementById(PICKER_STYLE_ID);
  assert.equal(styleCount(), 1);
  assert.ok(style.textContent.includes('--dsw-alias-bg-layer-2'));
  assert.equal(h.document.head.children.length, 1);

  // Give the open picker a distinctive state; repeated pick leaves it alone.
  const input = overlay.querySelector('[data-rcp-input]');
  const status = overlay.querySelector('[data-rcp-status]');
  input.value = 'C:\\huge';
  overlay.querySelector('[data-rcp-go]').click();
  await h.flush();
  const before = h.fetchState.requests.length;
  const p3 = h.pick();
  assert.equal(p3, p1);
  assert.equal(h.document.querySelectorAll('[data-dsh-remote-dir-picker]').length, 1);
  assert.equal(h.fetchState.requests.length, before, 'repeated pick does not reload');
  assert.equal(input.value, 'C:\\huge', 'input is not reset');
  assert.equal(status.textContent, '条目太多，仅显示前 1000 个', 'status is not reset');

  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await p1).value, null);
  assert.equal((await p3).value, null);
  assert.equal(h.document.body.children.length, 0);

  // After close, a new pick opens a fresh overlay/promise and reuses the style.
  const p4 = h.pick();
  assert.notEqual(p4, p1);
  await h.flush();
  const secondOverlay = h.document.querySelector('[data-dsh-remote-dir-picker]');
  assert.notEqual(secondOverlay, overlay);
  assert.equal(styleCount(), 1, 'reopening reuses the same style element');
  assert.equal(h.document.getElementById(PICKER_STYLE_ID), style);
  assert.equal(secondOverlay.querySelector('[data-rcp-input]').value, 'C:\\');
  secondOverlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await p4).value, null);
  assert.equal(h.document.body.children.length, 0);
});

test('picker B1: select stays disabled while loading and only submits the rendered folder', async () => {
  const h = createHarness();
  const gate = deferred();
  h.fetchState.responder = (record) => gate.promise.then(() => defaultResponder(record));
  const promise = h.pick();
  const overlay = h.document.querySelector('[data-dsh-remote-dir-picker]');
  const select = overlay.querySelector('[data-rcp-select]');
  const list = overlay.querySelector('[data-rcp-list]');
  const input = overlay.querySelector('[data-rcp-input]');
  let settled = false;
  promise.then(() => { settled = true; });

  // Initial load: disabled until the first listing renders.
  assert.equal(select.disabled, true);
  assert.equal(list.getAttribute('aria-busy'), 'true');
  select.click();
  await h.flush();
  assert.equal(settled, false, 'disabled select during initial load does not resolve');
  gate.resolve();
  await h.flush();
  assert.equal(select.disabled, false);
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.equal(input.value, 'C:\\');

  // Delayed navigation: the old path must not be submittable while loading.
  const next = deferred();
  h.fetchState.responder = (record) => record.body && record.body.path === 'C:\\Users'
    ? next.promise.then(() => defaultResponder(record))
    : defaultResponder(record);
  overlay.querySelectorAll('[data-rcp-entry]')[0].click();
  assert.equal(select.disabled, true);
  assert.equal(list.getAttribute('aria-busy'), 'true');
  select.click();
  await h.flush();
  assert.equal(settled, false, 'loading must not submit the previous path');
  next.resolve();
  await h.flush();
  assert.equal(select.disabled, false);
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.equal(input.value, 'C:\\Users');
  assert.deepEqual(rowNames(overlay), ['alice']);
  select.click();
  await h.flush();
  assert.equal(settled, true);
  assert.equal((await promise).value, 'C:\\Users');
});

test('picker B1: a failed navigation keeps the typed path and old listing but blocks submit until success', async () => {
  const h = createHarness();
  const promise = h.pick();
  await h.flush();
  const overlay = h.document.querySelector('[data-dsh-remote-dir-picker]');
  const select = overlay.querySelector('[data-rcp-select]');
  const list = overlay.querySelector('[data-rcp-list]');
  const input = overlay.querySelector('[data-rcp-input]');
  const status = overlay.querySelector('[data-rcp-status]');
  let settled = false;
  let result;
  promise.then((value) => { settled = true; result = value; });

  h.fetchState.responder = (record) => record.body && record.body.path === 'C:\\missing'
    ? errorResponse(404, { error: 'not-found', message: 'ENOENT: C:\\missing' })
    : defaultResponder(record);
  input.value = 'C:\\missing';
  overlay.querySelector('[data-rcp-go]').click();
  assert.equal(select.disabled, true);
  assert.equal(list.getAttribute('aria-busy'), 'true');
  await h.flush();
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：文件夹不存在');
  assert.equal(status.classList.contains('is-error'), true);
  assert.equal(status.getAttribute('role'), 'alert');
  assert.ok(status.querySelector('[data-rcp-retry]'), 'error offers retry');
  assert.equal(list.classList.contains('is-stale'), true, 'old listing is dimmed');
  assert.equal(overlay.querySelectorAll('[data-rcp-entry]').every((row) => row.disabled), true, 'old rows are not clickable');
  assert.equal(input.value, 'C:\\missing', 'input keeps the failed path');
  assert.deepEqual(rowNames(overlay), ['Users', '$Recycle.Bin', 'empty', 'huge'], 'old listing stays visible');
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.equal(select.disabled, true, 'select stays disabled after failure');
  select.click();
  await h.flush();
  assert.equal(settled, false, 'old path cannot be submitted after failure');

  // Retry re-requests the failed path and restores the view.
  h.fetchState.responder = (record) => record.body && record.body.path === 'C:\\missing'
    ? jsonResponse({ path: 'C:\\missing', home: 'C:\\Users\\alice', crumbs: crumbsOf('C:\\', 'missing'), roots: DRIVES, entries: [folder('sub', 'C:\\missing\\sub')], truncated: false })
    : defaultResponder(record);
  status.querySelector('[data-rcp-retry]').click();
  await h.flush();
  assert.equal(status.classList.contains('is-error'), false);
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(input.value, 'C:\\missing');
  assert.deepEqual(rowNames(overlay), ['sub']);

  // A successful navigation re-enables submit and submits the new path.
  input.value = 'C:\\Users';
  overlay.querySelector('[data-rcp-go]').click();
  await h.flush();
  assert.equal(status.classList.contains('is-error'), false);
  assert.equal(status.textContent, '');
  assert.equal(select.disabled, false);
  assert.equal(list.classList.contains('is-stale'), false);
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.deepEqual(rowNames(overlay), ['alice']);
  select.click();
  await h.flush();
  assert.equal(settled, true);
  assert.equal(result.value, 'C:\\Users');
});

// ---------------------------------------------------------------------------
// 4. Finish paths, errors and accessibility
// ---------------------------------------------------------------------------

test('picker finish: select, cancel, close, Escape and backdrop each resolve once and clean up', async () => {
  const cases = [
    { name: 'select', expected: 'C:\\', run(h, overlay) { overlay.querySelector('[data-rcp-select]').click(); } },
    { name: 'cancel', expected: null, run(h, overlay) { overlay.querySelector('[data-rcp-cancel]').click(); } },
    { name: 'close', expected: null, run(h, overlay) { overlay.querySelector('[data-rcp-close]').click(); } },
    {
      name: 'Escape',
      expected: null,
      run(h, overlay) {
        const event = { type: 'keydown', key: 'Escape' };
        h.document.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true, 'Escape default is prevented');
        assert.equal(event.immediatePropagationStopped, true, 'Escape stops immediate propagation');
      },
    },
    { name: 'backdrop', expected: null, run(h, overlay) { overlay.dispatchEvent({ type: 'click', target: overlay }); } },
  ];
  for (const item of cases) {
    const h = createHarness();
    const { promise, overlay } = openPicker(h);
    await h.flush();
    let resolutions = 0;
    let result;
    promise.then((value) => { resolutions += 1; result = value; });

    if (item.name === 'backdrop') {
      // Clicking inside the panel (target is not the overlay) must not dismiss.
      overlay.dispatchEvent({ type: 'click', target: overlay.querySelector('[data-rcp-panel]') });
      await h.flush();
      assert.equal(resolutions, 0, 'click inside the panel does not finish');
    }
    item.run(h, overlay);
    await h.flush();
    assert.equal(resolutions, 1, `${item.name} resolves once`);
    assert.equal(result.ok, true);
    assert.equal(result.value, item.expected, item.name);
    assert.equal(overlay.parentNode, null, `${item.name} removes the overlay`);
    assert.equal(h.document.body.children.length, 0);
    assert.equal(h.document.querySelector('[data-dsh-remote-dir-picker]'), null);
    assert.equal((h.document.listeners.get('keydown') || []).length, 0, `${item.name} removes the keydown listener`);

    // Late triggers after settlement are no-ops.
    overlay.querySelector('[data-rcp-select]').click();
    overlay.querySelector('[data-rcp-cancel]').click();
    overlay.querySelector('[data-rcp-close]').click();
    overlay.dispatchEvent({ type: 'click', target: overlay });
    h.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await h.flush();
    assert.equal(resolutions, 1, `${item.name} late triggers do not resolve again`);
    assert.equal((await promise).value, item.expected);
  }
});

test('picker errors: initial failure, HTTP error, non-JSON, rejected fetch and recovery toggle is-error', async () => {
  const h = createHarness({ responder: () => Promise.reject(new Error('无法连接主机')) });
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const input = overlay.querySelector('[data-rcp-input]');
  const go = overlay.querySelector('[data-rcp-go]');
  const status = overlay.querySelector('[data-rcp-status]');
  const select = overlay.querySelector('[data-rcp-select]');
  const list = overlay.querySelector('[data-rcp-list]');
  let settled = false;
  promise.then(() => { settled = true; });

  // Initial fetch fails: error state, aria-busy cleared, select stays disabled.
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：请检查网络连接后重试');
  assert.equal(status.classList.contains('is-error'), true);
  assert.equal(select.disabled, true);
  assert.equal(list.getAttribute('aria-busy'), 'false');
  select.click();
  await h.flush();
  assert.equal(settled, false, 'select cannot resolve after the initial failure');
  assert.equal(overlay.parentNode, h.document.body);

  h.fetchState.responder = (record) => {
    const target = record.body && record.body.path;
    if (target === 'C:\\bad') return errorResponse(500, { error: 'io-error', message: '磁盘不可用' });
    if (target === 'C:\\denied') return errorResponse(403, { error: 'denied', message: '权限不足' });
    if (target === 'C:\\file') return errorResponse(400, { error: 'not-directory', message: '不是目录' });
    if (target === 'C:\\badjson') return { ok: false, status: 502, json: async () => { throw new Error('x'); } };
    if (target === 'C:\\offline') return Promise.reject(new Error('网络中断'));
    return defaultResponder(record);
  };

  // Retry succeeds and enables submit.
  input.value = 'C:\\Users';
  go.click();
  await h.flush();
  assert.equal(status.classList.contains('is-error'), false);
  assert.equal(status.textContent, '');
  assert.equal(select.disabled, false);
  assert.deepEqual(rowNames(overlay), ['alice']);

  // HTTP 500 with a JSON message: old listing remains, select disabled.
  input.value = 'C:\\bad';
  go.click();
  await h.flush();
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：请检查网络连接后重试');
  assert.equal(status.classList.contains('is-error'), true);
  assert.equal(select.disabled, true);
  assert.deepEqual(rowNames(overlay), ['alice'], 'old listing stays visible after an error');
  select.click();
  await h.flush();
  assert.equal(settled, false);

  // Known backend codes map to localized copy instead of raw messages.
  for (const [target, expected] of [['C:\\denied', '读取失败：没有权限访问'], ['C:\\file', '读取失败：这不是文件夹']]) {
    input.value = target;
    go.click();
    await h.flush();
    assert.equal(status.querySelector('[data-rcp-error-text]').textContent, expected);
    assert.equal(status.querySelector('[data-rcp-error-text]').textContent.includes('权限不足'), false);
  }

  // Non-JSON body falls back to "HTTP <status>"; a new load clears is-error.
  input.value = 'C:\\badjson';
  go.click();
  assert.equal(status.classList.contains('is-error'), false, 'a new load clears is-error immediately');
  await h.flush();
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：请检查网络连接后重试');
  assert.equal(status.classList.contains('is-error'), true);

  // Rejected fetch (network failure).
  input.value = 'C:\\offline';
  go.click();
  await h.flush();
  assert.equal(status.querySelector('[data-rcp-error-text]').textContent, '读取失败：请检查网络连接后重试');
  assert.equal(status.classList.contains('is-error'), true);

  // Successful navigation clears the error and restores submit.
  input.value = 'C:\\';
  go.click();
  await h.flush();
  assert.equal(status.classList.contains('is-error'), false);
  assert.equal(status.textContent, '');
  assert.equal(select.disabled, false);
  assert.deepEqual(rowNames(overlay), ['Users', '$Recycle.Bin', 'empty', 'huge']);
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});

test('picker a11y: focus moves to the panel, background becomes inert and both restore on close', async () => {
  const h = createHarness();
  const app = h.document.createElement('div');
  const trigger = h.document.createElement('button');
  h.document.body.appendChild(app);
  h.document.body.appendChild(trigger);
  trigger.focus();
  assert.equal(h.document.activeElement, trigger);

  const { promise, overlay } = openPicker(h);
  const panel = overlay.querySelector('[data-rcp-panel]');
  assert.equal(panel.getAttribute('tabindex'), '-1');
  assert.equal(h.document.activeElement, panel, 'focus moves into the panel');
  assert.equal(panel.focusCalls[0].preventScroll, true);
  assert.equal(app.inert, true, 'background sibling is inert while open');
  assert.equal(trigger.inert, true, 'opener is inert while open');
  assert.equal(overlay.inert, false);

  const escape = { type: 'keydown', key: 'Escape' };
  h.document.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(escape.immediatePropagationStopped, true);
  assert.equal((await promise).value, null);
  assert.equal(app.inert, false, 'background inert is restored');
  assert.equal(trigger.inert, false, 'opener inert is restored');
  assert.equal(h.document.activeElement, trigger, 'focus returns to the opener');
  assert.equal(trigger.focusCalls.at(-1).preventScroll, true);
});

test('picker a11y: every Tab is owned and moves in DOM order; a detached opener is not refocused', async () => {
  const h = createHarness();
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const panel = overlay.querySelector('[data-rcp-panel]');
  const close = overlay.querySelector('[data-rcp-close]');
  const input = overlay.querySelector('[data-rcp-input]');
  const go = overlay.querySelector('[data-rcp-go]');
  const select = overlay.querySelector('[data-rcp-select]');
  const pressTab = (shiftKey = false) => {
    const event = { type: 'keydown', key: 'Tab', shiftKey };
    h.document.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true, 'Tab is always intercepted');
    assert.equal(event.immediatePropagationStopped, true, 'Tab stops immediate propagation');
  };
  assert.equal(h.document.activeElement, panel);
  pressTab();
  assert.equal(h.document.activeElement, close, 'panel -> close');
  pressTab();
  assert.equal(h.document.activeElement, input, 'close -> input');
  pressTab();
  assert.equal(h.document.activeElement, go, 'input -> go');
  select.focus();
  pressTab();
  assert.equal(h.document.activeElement, close, 'select -> close');
  pressTab(true);
  assert.equal(h.document.activeElement, select, 'close Shift+Tab -> select');
  panel.focus();
  pressTab(true);
  assert.equal(h.document.activeElement, select, 'panel Shift+Tab -> select');
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);

  // An opener removed while the picker is open must not be refocused.
  const h2 = createHarness();
  const trigger = h2.document.createElement('button');
  h2.document.body.appendChild(trigger);
  trigger.focus();
  const second = openPicker(h2);
  assert.equal(h2.document.activeElement, second.overlay.querySelector('[data-rcp-panel]'));
  trigger.remove();
  second.overlay.querySelector('[data-rcp-cancel]').click();
  await second.promise;
  assert.equal(trigger.focusCalls.length, 1, 'detached opener is not focused again');
  assert.equal(h2.document.activeElement, h2.document.body);
});

// ---------------------------------------------------------------------------
// 5. Patch guard, remote-only installation and language fallback
// ---------------------------------------------------------------------------

test('picker: pick is patched once, honours the installed flag, and installs without ctx.inject', async () => {
  const h = createHarness();
  assert.equal(h.state.injectCalls.length, 1);
  const call = h.state.injectCalls[0];
  assert.deepEqual(call.names, ['remote', 'remote.directoryPicker']);
  assert.equal(h.pickerNs.__dshRemotePickerInstalled, true);
  const pick = h.pickerNs.pick;
  h.apply();
  call.callback({ remote: { directoryPicker: h.pickerNs } });
  assert.equal(h.state.injectCalls.length, 2);
  assert.equal(h.pickerNs.pick, pick, 're-apply and re-inject do not re-patch pick');

  const promise = pick();
  await h.flush();
  const overlay = h.document.querySelector('[data-dsh-remote-dir-picker]');
  assert.ok(overlay);
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);

  // A namespace already marked installed keeps its original pick untouched.
  let sentinelCalls = 0;
  const sentinel = () => { sentinelCalls += 1; return 'sentinel'; };
  const h2 = createHarness({ pickerNs: { pick: sentinel, __dshRemotePickerInstalled: true } });
  assert.equal(h2.pickerNs.pick, sentinel);
  assert.equal(sentinelCalls, 0);
  assert.equal(h2.state.injectCalls.length, 1);

  // Without ctx.inject the plugin falls back to ctx.remote directly.
  const h3 = createHarness({ noInject: true });
  assert.equal(h3.state.injectCalls.length, 0);
  assert.equal(h3.pickerNs.__dshRemotePickerInstalled, true);
  assert.equal(typeof h3.pickerNs.pick, 'function');
});

test('picker: only remote pages install the picker; local pages keep DSH and mount the panel instead', () => {
  const remote = createHarness({ location: { protocol: 'https:', hostname: 'remote.example', host: 'remote.example' } });
  assert.equal(remote.state.injectCalls.length, 1);
  assert.equal(typeof remote.pickerNs.pick, 'function');
  assert.equal(remote.document.getElementById(PANEL_STYLE_ID), null);
  assert.deepEqual(remote.localStorage.removed, ['dsh-rc-layout']);

  const lan = createHarness({ location: { protocol: 'http:', hostname: '192.168.1.20', host: '192.168.1.20:8080' } });
  assert.equal(typeof lan.pickerNs.pick, 'function');

  for (const location of [
    { protocol: 'http:', hostname: 'localhost', host: 'localhost:3080' },
    { protocol: 'http:', hostname: '::1', host: '[::1]:3080' },
    { protocol: 'dsh-app:', hostname: 'remote.example', host: 'remote.example' },
  ]) {
    const local = createHarness({ location });
    assert.equal(local.state.injectCalls.length, 0, `${location.hostname} must not patch directoryPicker`);
    assert.equal(local.pickerNs.pick, undefined);
    assert.equal(local.state.slotInjects.length, 2);
    assert.ok(local.document.getElementById(PANEL_STYLE_ID));
    assert.equal(local.localStorage.removed.length, 0);
  }
});

test('picker: English labels follow the page language fallback', async () => {
  const h = createHarness({ lang: 'en', navLang: 'en-US' });
  const { promise, overlay } = openPicker(h);
  await h.flush();
  assert.equal(overlay.querySelector('.rcp-title').textContent, 'Choose a workspace folder');
  const input = overlay.querySelector('[data-rcp-input]');
  assert.equal(input.placeholder, 'Type a path');
  assert.equal(overlay.querySelector('[data-rcp-go]').textContent, 'Go');
  assert.equal(overlay.querySelector('[data-rcp-close]').getAttribute('aria-label'), 'Cancel');
  const select = overlay.querySelector('[data-rcp-select]');
  assert.equal(select.textContent, 'Use “C:\\”');
  assert.equal(select.getAttribute('aria-label'), 'Use “C:\\”');

  input.value = 'C:\\draft';
  input.dispatchEvent({ type: 'input' });
  const hint = overlay.querySelector('[data-rcp-hint]');
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Path changed — press Go to open it first.');
  input.value = 'C:\\';
  input.dispatchEvent({ type: 'input' });
  assert.equal(hint.hidden, true);

  // Error codes and retry use the English copy.
  for (const [code, expected] of [
    ['not-found', 'Failed: folder not found'],
    ['not-directory', 'Failed: not a folder'],
    ['denied', 'Failed: permission denied'],
    ['io-error', 'Failed: check the connection and try again'],
  ]) {
    h.fetchState.responder = () => errorResponse(400, { error: code, message: 'raw' });
    overlay.querySelector('[data-rcp-go]').click();
    await h.flush();
    const status = overlay.querySelector('[data-rcp-status]');
    assert.equal(status.querySelector('[data-rcp-error-text]').textContent, expected, code);
    assert.equal(status.querySelector('[data-rcp-retry]').textContent, 'Retry');
  }

  // 16-character names fit the cap; longer ones truncate only the visible label.
  const long16 = 'ABCDEFGHIJKLMNOP';
  const long17 = 'ABCDEFGHIJKLMNOPQ';
  h.fetchState.responder = (record) => {
    const target = record.body && record.body.path;
    for (const name of [long16, long17]) {
      if (target === 'C:\\' + name) {
        return jsonResponse({
          path: target,
          crumbs: crumbsOf('C:\\', name),
          roots: DRIVES,
          entries: [],
          truncated: false,
        });
      }
    }
    return defaultResponder(record);
  };
  input.value = 'C:\\' + long16;
  overlay.querySelector('[data-rcp-go]').click();
  await h.flush();
  assert.equal(select.textContent, 'Use “' + long16 + '”');
  assert.equal(select.getAttribute('aria-label'), 'Use “' + long16 + '”');
  input.value = 'C:\\' + long17;
  overlay.querySelector('[data-rcp-go]').click();
  await h.flush();
  assert.equal(select.textContent, 'Use “ABCDEFGHIJKLMNO…”');
  assert.equal(select.getAttribute('aria-label'), 'Use “' + long17 + '”');
  assert.equal(select.title, 'Use “' + long17 + '”');

  input.value = 'C:\\empty';
  overlay.querySelector('[data-rcp-go]').click();
  await h.flush();
  assert.equal(overlay.querySelector('[data-rcp-empty]').textContent, 'No subfolders here');
  overlay.querySelector('[data-rcp-close]').click();
  assert.equal((await promise).value, null);
});

test('picker visualViewport: overlay follows height/offsetTop, updates on resize/scroll and cleans up', async () => {
  const h = createHarness({ visualViewport: { height: 720, offsetTop: 18 } });
  const { promise, overlay } = openPicker(h);
  const vv = h.visualViewport;
  assert.ok(vv, 'harness exposes the injected visualViewport');
  assert.equal(overlay.style.height, '720px');
  assert.equal(overlay.style.top, '18px');
  assert.equal(overlay.style.bottom, 'auto');
  assert.equal(vv.listenerCount('resize'), 1);
  assert.equal(vv.listenerCount('scroll'), 1);

  vv.height = 480;
  vv.offsetTop = 32;
  vv.fire('resize');
  assert.equal(overlay.style.height, '480px');
  assert.equal(overlay.style.top, '32px');
  assert.equal(overlay.style.bottom, 'auto');

  vv.height = 501.4;
  vv.offsetTop = 0;
  vv.fire('scroll');
  assert.equal(overlay.style.height, '501px');
  assert.equal(overlay.style.top, '0px');

  await h.flush();
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
  assert.equal(vv.listenerCount('resize'), 0);
  assert.equal(vv.listenerCount('scroll'), 0);
  const settledHeight = overlay.style.height;
  vv.height = 300;
  vv.fire('resize');
  assert.equal(overlay.style.height, settledHeight, 'late viewport events do not touch the closed overlay');

  // Without a visualViewport object the picker opens and closes cleanly.
  const h2 = createHarness();
  assert.equal(h2.visualViewport, null);
  const second = openPicker(h2);
  await h2.flush();
  assert.equal(second.overlay.style.height, undefined);
  second.overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await second.promise).value, null);
});

test('picker POSIX: root and deep crumbs, chevron separators and named action stay exact', async () => {
  const h = createHarness({
    responder: (record) => {
      const target = record.body && record.body.path;
      return jsonResponse(target === '/' ? POSIX_ROOT : POSIX_DEEP);
    },
  });
  const { promise, overlay } = openPicker(h);
  await h.flush();
  const select = overlay.querySelector('[data-rcp-select]');
  assert.equal(select.textContent, '选择「projects」');
  assert.equal(select.getAttribute('aria-label'), '选择「projects」');
  assert.equal(select.title, '选择「projects」');
  let trail = overlay.querySelectorAll('.rcp-crumb');
  assert.deepEqual(trail.map((b) => b.textContent), ['/', 'home', 'alice', 'projects']);
  const separators = overlay.querySelectorAll('.rcp-crumb-sep');
  assert.equal(separators.length, 3);
  for (const sep of separators) {
    assert.equal(sep.tagName, 'SPAN');
    assert.equal(sep.textContent, '', 'separator DOM stays an empty chevron span');
    assert.equal(sep.getAttribute('aria-hidden'), 'true');
  }
  assert.equal(trail[0].getAttribute('aria-current'), null);
  assert.equal(trail[3].classList.contains('is-current'), true);
  assert.equal(trail[3].getAttribute('aria-current'), 'location');
  assert.equal(overlay.querySelector('[data-dsh-remote-dir-roots]'), null, 'empty roots render no drive row');

  // Jumping to the POSIX root renders the bare root crumb and names it.
  trail[0].click();
  await h.flush();
  assert.deepEqual(h.fetchState.requests[h.fetchState.requests.length - 1].body, { path: '/' });
  trail = overlay.querySelectorAll('.rcp-crumb');
  assert.deepEqual(trail.map((b) => b.textContent), ['/']);
  assert.equal(overlay.querySelectorAll('.rcp-crumb-sep').length, 0);
  assert.equal(trail[0].classList.contains('is-current'), true);
  assert.equal(trail[0].getAttribute('aria-current'), 'location');
  assert.equal(select.textContent, '选择「/」');
  assert.equal(select.getAttribute('aria-label'), '选择「/」');
  assert.equal(select.title, '选择「/」');
  assert.equal(overlay.querySelector('[data-rcp-entry]').querySelector('.rcp-row-name').textContent, 'home');
  overlay.querySelector('[data-rcp-cancel]').click();
  assert.equal((await promise).value, null);
});
