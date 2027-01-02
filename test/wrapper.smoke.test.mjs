/**
 * Wrapper smoke test: load relay.js with a fake DSH webServer/connection.
 * Verifies the Rust core is spawned, host routes work (status + QR, admin,
 * refresh guard) and plugin dispose tears the core/phone listener down.
 * No DSH profile or plugin installation is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { apply } from '../relay.js';
import { adminPageHtml } from '../lib/pages.js';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.dirname(__dirname);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function request(port, { method = 'GET', path: requestPath = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(15000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

test('wrapper: spawns Rust core, host routes + QR, dispose closes phone listener', { timeout: 60000 }, async (t) => {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
  const binaryName = process.platform === 'win32' ? 'dsh-remote-core.exe' : 'dsh-remote-core';
  const hasBinary = [
    path.join(pluginDir, 'bin', `dsh-remote-core-${process.platform}-${arch}`),
    path.join(pluginDir, 'bin', binaryName),
    path.join(pluginDir, 'core', 'target', 'release', binaryName),
  ].some((candidate) => fs.existsSync(candidate));
  if (!hasBinary) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  const home = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-wrapper-'));
  // The plugin keeps everything in one base inside the home, so this is where
  // the core reads its config.
  const base = path.join(home, 'remote-control');
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    config: {
      enabled: true,
      port: 0,
      bind: ['127.0.0.1'],
      accessCodeEnabled: true,
      accessCode: '123456',
      pairTtlMinutes: 5,
      deviceMaxAgeDays: 30,
      logLevel: 'silent',
      publicBaseUrls: ['https://pub.example.test'],
      allowPublicAccessCode: false,
      tunnelScript: '',
      tunnelPwsh: '',
    },
  }, null, 2));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const handlers = new Map();
  const webServer = {
    getOrigin: () => 'http://127.0.0.1:9',
    register({ path: routePath, handler }) {
      handlers.set(routePath, handler);
      return () => handlers.delete(routePath);
    },
  };
  const connection = { authenticatedUrl: () => 'http://127.0.0.1:9/?token=unused' };
  let lifecycle = null;
  const ctx = {
    webServer,
    connection,
    logger: {
      error: (...a) => console.error('WARN', ...a),
      warn: (...a) => console.error('WARN', ...a),
      info: (...a) => { if (process.env.DSH_SMOKE_DEBUG) console.log('INFO', ...a); },
      debug: () => {},
    },
    effect: (fn) => { lifecycle = fn; },
  };
  const hostServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://local.invalid').pathname;
    const handler = handlers.get(pathname);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('host route not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
  const hostPort = hostServer.address().port;
  let dispose = null;
  try {
    dispose = apply(ctx, {});
    assert.equal(typeof dispose, 'function');
    assert.equal(typeof lifecycle, 'function');

    let statusRes;
    for (let i = 0; i < 40; i++) {
      statusRes = await request(hostPort, { path: '/__remote_control__/status' });
      if (statusRes.status === 200) break;
      await delay(250);
    }
    assert.equal(statusRes.status, 200, `status did not become ready: ${statusRes.body.slice(0, 200)}`);
    const status = JSON.parse(statusRes.body);
    assert.equal(status.running, true);
    assert.equal(status.devices.length, 0);
    assert.ok(status.port > 0);
    assert.equal(status.addresses.length, 1);
    assert.equal(status.addresses[0].address, 'pub.example.test');
    assert.match(status.addresses[0].url, /__remote_control__\/pair#t=/);
    assert.match(status.addresses[0].qrSvg || '', /^<svg/);
    assert.equal(status.adminPath, '/__remote_control__/admin');
    const firstToken = new URL(status.addresses[0].url.replace('#', '?')).searchParams.get('t');
    const phonePort = status.port;

    // Admin page uses the existing JS admin surface and points at host routes.
    const adminRes = await request(hostPort, { path: '/__remote_control__/admin' });
    assert.equal(adminRes.status, 200);
    assert.match(adminRes.body, /远程控制/);

    // Refresh requires the CSRF header and rotates the pair token.
    let refreshRes = await request(hostPort, { method: 'POST', path: '/__remote_control__/refresh' });
    assert.equal(refreshRes.status, 403);
    refreshRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/refresh',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{}',
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = JSON.parse(refreshRes.body);
    const secondToken = new URL(refreshed.addresses[0].url.replace('#', '?')).searchParams.get('t');
    assert.notEqual(secondToken, firstToken);
    assert.match(refreshed.addresses[0].qrSvg || '', /^<svg/);

    // Revoke validation (bad payload) and method guard.
    let revokeRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/revoke',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{}',
    });
    assert.equal(revokeRes.status, 400);
    revokeRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/revoke',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{"id":"missing"}',
    });
    assert.equal(revokeRes.status, 200);

    // Device panel access: CSRF header, method guard, and the core's own 404
    // comes back as 404 instead of being flattened into "core unavailable".
    let panelRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/device-panel',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(panelRes.status, 403);
    panelRes = await request(hostPort, { path: '/__remote_control__/device-panel' });
    assert.equal(panelRes.status, 405);
    panelRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/device-panel',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{}',
    });
    assert.equal(panelRes.status, 400);
    panelRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/device-panel',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{"id":"x","panelAccess":"true"}',
    });
    assert.equal(panelRes.status, 400);
    assert.equal(JSON.parse(panelRes.body).error, 'missing-panel-access', 'a non-boolean flag is refused by name');
    panelRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_control__/device-panel',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: '{"id":"missing","panelAccess":true}',
    });
    assert.equal(panelRes.status, 404);
    assert.equal(JSON.parse(panelRes.body).error, 'unknown-device', 'the core refusal reaches the panel unchanged');

    // Directory listing for the phone picker: guarded by the CSRF header, and
    // it lists a real subdirectory of the temp DSH home we created.
    fs.mkdirSync(path.join(home, 'sample-workspace'));
    let dirsRes = await request(hostPort, { method: 'POST', path: '/__remote_ui__/dirs', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(dirsRes.status, 403);
    dirsRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_ui__/dirs',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ path: home }),
    });
    assert.equal(dirsRes.status, 200);
    const dirs = JSON.parse(dirsRes.body);
    assert.equal(dirs.path, home);
    assert.ok(dirs.entries.some((entry) => entry.name === 'sample-workspace'));
    dirsRes = await request(hostPort, {
      method: 'POST',
      path: '/__remote_ui__/dirs',
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ path: path.join(home, 'missing-dir') }),
    });
    assert.equal(dirsRes.status, 404);

    // Keep-awake toggle: method and header guard, payload validation, and a
    // round trip whose persisted intent survives in the status document.
    const keepHeaders = { 'content-type': 'application/json', 'x-dsh-remote-control': '1' };
    let awakeRes = await request(hostPort, { method: 'GET', path: '/__remote_control__/keep-awake' });
    assert.equal(awakeRes.status, 405);
    awakeRes = await request(hostPort, { method: 'POST', path: '/__remote_control__/keep-awake', headers: { 'content-type': 'application/json' }, body: '{"enabled":true}' });
    assert.equal(awakeRes.status, 403);
    awakeRes = await request(hostPort, { method: 'POST', path: '/__remote_control__/keep-awake', headers: keepHeaders, body: '{"enabled":"yes"}' });
    assert.equal(awakeRes.status, 400);
    assert.equal(typeof status.keepAwake, 'object');
    assert.equal(status.keepAwake.enabled, false);
    assert.equal(status.keepAwake.active, false);
    if (process.platform === 'win32') {
      awakeRes = await request(hostPort, { method: 'POST', path: '/__remote_control__/keep-awake', headers: keepHeaders, body: '{"enabled":true}' });
      assert.equal(awakeRes.status, 200, awakeRes.body);
      const on = JSON.parse(awakeRes.body);
      assert.equal(on.keepAwake.enabled, true);
      assert.equal(on.keepAwake.active, true);
      assert.equal(on.keepAwake.supported, true);
      const onDisk = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8'));
      assert.equal(onDisk.config.keepAwake, true);
      awakeRes = await request(hostPort, { method: 'POST', path: '/__remote_control__/keep-awake', headers: keepHeaders, body: '{"enabled":false}' });
      assert.equal(awakeRes.status, 200, awakeRes.body);
      const off = JSON.parse(awakeRes.body);
      assert.equal(off.keepAwake.enabled, false);
      assert.equal(off.keepAwake.active, false);
      const offDisk = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8'));
      assert.equal(offDisk.config.keepAwake, false);
    }

    // Phone listener is up before dispose.
    assert.equal(await canConnect(phonePort), true);

    // Cordis calls the effect factory and then invokes the disposer it returns.
    const cleanup = lifecycle();
    assert.equal(typeof cleanup, 'function', 'effect factory must return the cleanup function');
    cleanup();
    await new Promise((resolve) => hostServer.close(resolve));
    let closed = false;
    for (let i = 0; i < 40; i++) {
      if (!(await canConnect(phonePort))) { closed = true; break; }
      await delay(150);
    }
    assert.equal(closed, true, 'phone listener should close after plugin dispose');
  } finally {
    try { if (dispose) dispose(); } catch { /* ignore */ }
    try { if (lifecycle) lifecycle(); } catch { /* ignore */ }
    try { hostServer.close(); } catch { /* ignore */ }
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await delay(200);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('admin page script: renders after the body (and #root) exists', async () => {
  const html = adminPageHtml();
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'admin page should include an inline script');
  const scriptPos = html.indexOf('<script>');
  const rootPos = html.indexOf('id="root"');
  assert.ok(scriptPos >= 0 && rootPos > scriptPos, 'admin script is injected in <head>, before #root is parsed');

  class FakeNode {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.className = '';
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this._text = '';
      this.onclick = null;
      this.innerHTML = '';
    }
    appendChild(child) { this.children.push(child); return child; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map((child) => child.textContent || '').join(' '); }
  }

  let domReady = false;
  const root = new FakeNode('div');
  const document = {
    getElementById(id) { return domReady && id === 'root' ? root : null; },
    createElement(tag) { return new FakeNode(tag); },
    createTextNode(text) { return { textContent: String(text) }; },
    body: new FakeNode('body'),
  };
  const status = {
    running: true,
    upstream: 'http://127.0.0.1:9',
    addresses: [{ label: '测试入口', address: 'test.example', url: 'https://test.example/__remote_control__/pair#t=x', qrSvg: '<svg></svg>' }],
    devices: [],
    pairExpiresAt: Date.now() + 60_000,
    accessCodeEnabled: false,
    configPath: 'C:/config.json',
    statePath: 'C:/state.json',
  };
  const sandbox = {
    document,
    navigator: {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(status) }),
    alert() {},
    confirm() { return false; },
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref?.(),
    clearTimeout,
    Date,
    JSON,
    console,
  };
  vm.runInContext(scriptMatch[1], vm.createContext(sandbox), { filename: 'admin-page.js' });
  assert.equal(root.children.length, 0, 'head script must not render before <body> is parsed');
  domReady = true;
  await delay(50);
  assert.match(root.textContent, /远程控制/);
  assert.match(root.textContent, /运行中/);
  assert.doesNotMatch(root.textContent, /读取中/);
});
