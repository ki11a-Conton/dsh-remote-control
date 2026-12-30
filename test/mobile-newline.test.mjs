/** Remote mobile composer event bridge; fresh VM, no real host or profile. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function harness({ mobile = true, local = false, inputEvent = true, targetRanges = true } = {}) {
  const listeners = new Map();
  const document = {
    documentElement: { lang: 'en' },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter(item => item !== fn)); },
    querySelectorAll() { return []; },
    getElementById() { return {}; },
  };
  const view = { InputEvent: inputEvent ? class {
    constructor(type, init) { Object.assign(this, { type, defaultPrevented: false }, init); if (!targetRanges) this.getTargetRanges = undefined; }
    preventDefault() { this.defaultPrevented = true; }
    stopImmediatePropagation() { this.stopped = true; }
    getTargetRanges() { return []; }
  } : undefined };
  document.defaultView = view;
  const root = {
    ownerDocument: document, attrs: new Map(), isContentEditable: true,
    closest(selector) { return selector === '[data-composer-input]' ? this : null; },
    getAttribute(name) { return this.attrs.get(name) ?? null; },
    setAttribute(name, value) { this.attrs.set(name, value); },
    hasAttribute(name) { return this.attrs.has(name); },
    dispatchEvent(event) {
      event.target = this;
      for (const fn of listeners.get(event.type) || []) { fn(event); if (event.stopped) break; }
      if (!event.stopped && event.type === 'beforeinput') { breaks++; event.preventDefault(); }
      return !event.defaultPrevented;
    },
  };
  let breaks = 0;
  const sandbox = { console, URL, AbortController, AbortSignal, Blob, document,
    navigator: { userAgent: mobile ? 'Mozilla/5.0 (iPhone)' : 'Mozilla/5.0 Windows NT', platform: mobile ? 'iPhone' : 'Win32', maxTouchPoints: mobile ? 5 : 0 },
    location: { protocol: 'https:', hostname: local ? 'localhost' : 'remote.example' },
    localStorage: { removeItem() {} },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext('window=globalThis; __ModuleLoader__={load(r){globalThis.registration=r}}', context);
  vm.runInContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), context);
  const registration = vm.runInContext('registration', context);
  const plugin = registration.factory(id => id === 'react' ? { createElement() {} } : {});
  const disposers = [];
  const ctx = { effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); },
    inject() {}, slots: { inject() {}, register() {} } };
  const apply = () => plugin.apply(ctx);
  apply();
  function fire(type, props = {}, target = root) {
    const event = { type, target, key: 'Enter', cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...props };
    for (const fn of listeners.get(type) || []) { fn(event); if (event.stopped) break; }
    return event;
  }
  return { root, fire, apply, listeners, breaks: () => breaks, dispose: () => disposers.forEach(fn => fn()) };
}

test('mobile composer: ordinary Enter emits one editor line break and blocks submit', () => {
  const h = harness(); const e = h.fire('keydown');
  assert.equal(e.defaultPrevented, true); assert.equal(e.stopped, true); assert.equal(h.breaks(), 1);
  assert.equal(h.root.getAttribute('enterkeyhint'), 'enter');
});
test('mobile composer: paragraph beforeinput becomes line break without recursion', () => {
  const h = harness(); const e = h.fire('beforeinput', { inputType: 'insertParagraph' });
  assert.equal(e.stopped, true); assert.equal(h.breaks(), 1);
});
test('mobile composer: native linebreak beforeinput remains owned by editor', () => {
  const h = harness(); const e = h.fire('beforeinput', { inputType: 'insertLineBreak' });
  assert.equal(e.stopped, undefined); assert.equal(e.defaultPrevented, false);
});
test('mobile composer: IME candidates and composition remain browser-owned', () => {
  const h = harness();
  for (const props of [{ isComposing: true }, { keyCode: 229 }]) assert.equal(h.fire('keydown', props).defaultPrevented, false);
  h.fire('compositionstart'); assert.equal(h.fire('keydown').defaultPrevented, false);
  h.fire('compositionend'); assert.equal(h.fire('keydown').defaultPrevented, false);
  assert.equal(h.breaks(), 0);
});
test('mobile composer: modifiers, other fields, readonly and noncancelable events are untouched', () => {
  const h = harness();
  for (const props of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { key: 'a' }, { cancelable: false }]) assert.equal(h.fire('keydown', props).defaultPrevented, false);
  assert.equal(h.fire('keydown', {}, { closest: () => null }).defaultPrevented, false);
  h.root.isContentEditable = false; assert.equal(h.fire('keydown').defaultPrevented, false);
});
test('mobile composer: desktop remote and local mobile do not install keyboard listeners', () => {
  for (const opts of [{ mobile: false }, { local: true }]) { const h = harness(opts); assert.equal(h.listeners.has('keydown'), false); }
});
test('mobile composer: repeated apply is idempotent and dispose removes listeners', () => {
  const h = harness(); h.apply(); assert.equal(h.listeners.get('keydown').length, 1);
  h.dispose(); assert.equal(h.listeners.get('keydown').length, 0);
});
test('mobile composer: missing InputEvent preserves browser input instead of discarding draft', () => {
  const h = harness({ inputEvent: false }); assert.equal(h.fire('keydown').defaultPrevented, false);
});
test('mobile composer: missing target ranges preserves unsupported editor input', () => {
  const h = harness({ targetRanges: false }); assert.equal(h.fire('keydown').defaultPrevented, false);
});
test('mobile composer: disabled editor and AltGraph are untouched; repeated Enter never inserts twice', () => {
  const h = harness();
  assert.equal(h.fire('keydown', { getModifierState: key => key === 'AltGraph' }).defaultPrevented, false);
  h.root.setAttribute('aria-disabled', 'true'); assert.equal(h.fire('keydown').defaultPrevented, false);
  h.root.setAttribute('aria-disabled', 'false'); h.fire('keydown'); h.fire('keydown', { repeat: true });
  assert.equal(h.breaks(), 1);
});
