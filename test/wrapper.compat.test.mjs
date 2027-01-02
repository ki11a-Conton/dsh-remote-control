/**
 * DSH-version compatibility test.
 *
 * Covers the two ticket-provider shapes the wrapper must support without
 * requiring either one to exist:
 *   - DSH 0.2.x: connection.authenticatedUrl(origin), no entry-url event.
 *   - DSH 0.3.x / 0.4.x: no connection.authenticatedUrl; a
 *     webserver/entry-url event publishes an authenticated entry URL.
 *     DSH 0.4 keeps this path and adds associated-service `:` keys; this
 *     wrapper only reads `webServer` and listens to the event, so both lines
 *     share the same assertions.
 * Also pins the manifest invariants that keep DSH from rejecting the plugin
 * on newer versions (no engines.dsh, no @deepseek-ai/dsh* peer deps).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { apply } from '../relay.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.dirname(__dirname);
const binaryName = process.platform === 'win32' ? 'dsh-remote-core.exe' : 'dsh-remote-core';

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

function firstCookie(res, prefix) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const header of list) {
    const first = header.split(';')[0];
    if (first.startsWith(prefix)) return first;
  }
  return '';
}

function startMockUpstream(expectedToken) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock.invalid');
    const authority = String(req.headers.host);
    const cookieName = `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`;
    const authed = String(req.headers.cookie ?? '').split(';').map((s) => s.trim()).includes(`${cookieName}=1`);
    if (url.pathname === '/' && url.searchParams.get('token') === expectedToken && url.searchParams.getAll('token').length === 1) {
      res.writeHead(303, {
        'set-cookie': `${cookieName}=1; Path=/; HttpOnly; SameSite=Strict`,
        location: './',
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }
    if (url.pathname === '/' && authed) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>compat</title>compat-ok');
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('authentication required');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/**
 * @param {'connection'|'entry-url'} style - which DSH ticket API this fake exposes.
 */
async function runStyle(style, t) {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
  if (![
    path.join(pluginDir, 'bin', `dsh-remote-core-${process.platform}-${arch}`),
    path.join(pluginDir, 'bin', binaryName),
    path.join(pluginDir, 'core', 'target', 'release', binaryName),
  ].some((candidate) => fs.existsSync(candidate))) {
    t.skip(`bin/${binaryName} missing; run the build script first`);
    return;
  }
  const expectedToken = style === 'connection' ? 'compat-conn-ticket' : 'compat-event-ticket';
  const upstream = await startMockUpstream(expectedToken);
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const home = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-compat-'));
  // One base directory inside the home holds the config the core reads.
  fs.mkdirSync(path.join(home, 'remote-control'), { recursive: true });
  fs.writeFileSync(path.join(home, 'remote-control', 'config.json'), JSON.stringify({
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
      publicBaseUrls: [],
      allowPublicAccessCode: false,
      tunnelScript: '',
      tunnelPwsh: '',
      upstream: upstreamOrigin,
    },
  }, null, 2));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;

  const handlers = new Map();
  const routes = [];
  const webServer = {
    getOrigin: () => upstreamOrigin,
    register(route) {
      routes.push(route);
      handlers.set(route.path, route.handler);
      return () => handlers.delete(route.path);
    },
  };
  const listeners = new Map();
  let lifecycle = null;
  const ctx = {
    webServer,
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    effect: (fn) => { lifecycle = fn; },
  };
  if (style === 'connection') {
    ctx.connection = { authenticatedUrl: (base) => `${base}/?token=${expectedToken}` };
  } else {
    // DSH 0.3: ctx.on exists and the host-side connection object has no
    // authenticatedUrl; reading ctx.connection would throw in real Cordis, so
    // the fake omits it entirely (the wrapper must not require it).
    ctx.on = (eventName, listener) => {
      listeners.set(eventName, listener);
      return () => listeners.delete(eventName);
    };
  }
  const hostServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://local.invalid').pathname;
    const handler = handlers.get(pathname);
    if (!handler) { res.writeHead(404); res.end('missing'); return; }
    handler(req, res);
  });
  await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
  const hostPort = hostServer.address().port;
  let dispose = null;
  try {
    dispose = apply(ctx, {});
    // Legacy routes opt out of DSH 0.3's default authenticated-only policy
    // (legacy DSH ignores the extra field); config routes require an
    // authenticated DSH session and keep their own handler-level gate.
    assert.equal(routes.length, 11);
    const configPaths = ['/__remote_control__/config', '/__remote_control__/config/apply', '/__remote_control__/access-code'];
    for (const route of routes) {
      if (configPaths.includes(route.path)) {
        assert.equal(route.auth, 'required', `${route.path} should require authentication`);
      } else {
        assert.equal(route.auth, 'anonymous', `${route.path} should be anonymous`);
      }
    }
    for (const routePath of configPaths) {
      assert.ok(routes.some((route) => route.path === routePath), `${routePath} route is registered`);
    }
    assert.ok(routes.some((route) => route.path === '/__remote_control__/doctor'), 'diagnostics route is registered');
    assert.ok(routes.some((route) => route.path === '/__remote_control__/device-panel'), 'device-panel route is registered');

    let statusRes;
    for (let i = 0; i < 40; i++) {
      statusRes = await request(hostPort, { path: '/__remote_control__/status' });
      if (statusRes.status === 200) break;
      await delay(250);
    }
    assert.equal(statusRes.status, 200, `status not ready: ${statusRes.body.slice(0, 200)}`);
    const status = JSON.parse(statusRes.body);
    const corePort = status.port;
    assert.ok(corePort > 0);

    // Diagnostics return language-neutral items: a stable code plus the probe's
    // params, never pre-rendered Chinese prose. The clients own all wording.
    const doctorRes = await request(hostPort, { path: '/__remote_control__/doctor' });
    assert.equal(doctorRes.status, 200);
    const doctor = JSON.parse(doctorRes.body);
    assert.equal(typeof doctor.ok, 'boolean');
    assert.ok(Array.isArray(doctor.items) && doctor.items.length > 0, 'diagnostics should list at least one check');
    for (const item of doctor.items) {
      assert.equal(typeof item.id, 'string');
      assert.equal(typeof item.code, 'string');
      assert.ok(['ok', 'warn', 'fail', 'info'].includes(item.status), `unexpected status ${item.status}`);
      assert.equal(typeof item.params, 'object');
      assert.doesNotMatch(JSON.stringify(item), /[\u4e00-\u9fff]/, `diagnostic ${item.id} must not carry Chinese prose`);
    }
    assert.ok(doctor.items.some((item) => item.code === 'upstream.ok'), 'reachable upstream is reported as upstream.ok');

    if (style === 'entry-url') {
      // The auth-token plugin contributes its URL during entry-url dispatch,
      // like DSH 0.3 does.
      const entries = [{ label: 'dsh web', url: `${upstreamOrigin}/?token=${expectedToken}`, open: true }];
      listeners.get('webserver/entry-url')(upstreamOrigin, entries);
    }

    // Pair over the LAN/local flow (access code).
    const coreOrigin = `http://127.0.0.1:${corePort}`;
    let res = await request(corePort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: coreOrigin,
        referer: `${coreOrigin}/__remote_control__/pair`,
      },
      body: 'code=123456',
    });
    assert.equal(res.status, 303);
    const deviceCookie = firstCookie(res, 'dsh_rc_device=');
    assert.ok(deviceCookie);

    // First navigation: the core asks the wrapper for a ticket and follows it
    // to the upstream, which sets the DSH cookie.
    res = await request(corePort, { path: '/', headers: { accept: 'text/html', cookie: deviceCookie } });
    assert.equal(res.status, 303, `first navigation should exchange a ticket, got ${res.status}: ${res.body.slice(0, 160)}`);
    const dshCookie = firstCookie(res, 'dsh-auth-');
    assert.ok(dshCookie, 'ticket exchange should set a dsh-auth cookie');
    // The upstream mock sets SameSite=Strict; the core must relax it to Lax so
    // a phone arriving from another app (QR scanner/chat) does not loop on the
    // ticket-exchange redirect because its Strict cookie is withheld.
    const rawSetCookies = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [res.headers['set-cookie'] || ''];
    const authSetCookie = rawSetCookies.find((c) => c.startsWith('dsh-auth-')) || '';
    assert.match(authSetCookie, /SameSite=Lax/i, 'auth cookie should be relaxed to SameSite=Lax');
    assert.doesNotMatch(authSetCookie, /SameSite=Strict/i, 'SameSite=Strict must be rewritten');

    // Second navigation: cookie is present, no ticket needed.
    res = await request(corePort, { path: '/', headers: { accept: 'text/html', cookie: `${deviceCookie}; ${dshCookie}` } });
    assert.equal(res.status, 200);
    assert.match(res.body, /compat-ok/);

    // Dispose must close the phone listener.
    const cleanup = lifecycle();
    assert.equal(typeof cleanup, 'function');
    cleanup();
    let closed = false;
    for (let i = 0; i < 40; i++) {
      if (!(await canConnect(corePort))) { closed = true; break; }
      await delay(150);
    }
    assert.equal(closed, true, 'phone listener should close after plugin dispose');
  } finally {
    try { if (dispose) dispose(); } catch { /* ignore */ }
    try { if (lifecycle) lifecycle(); } catch { /* ignore */ }
    try { hostServer.close(); } catch { /* ignore */ }
    try { upstream.close(); } catch { /* ignore */ }
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await delay(200);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

test('compat: DSH 0.2.x connection.authenticatedUrl ticket path', { timeout: 60000 }, async (t) => {
  await runStyle('connection', t);
});

test('compat: DSH 0.3.x / 0.4.x webserver/entry-url ticket path (no connection required)', { timeout: 60000 }, async (t) => {
  await runStyle('entry-url', t);
});

test('compat: manifest stays version-agnostic', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  // DSH 0.3+ rejects plugins whose engines.dsh range excludes the running
  // version, and reads @deepseek-ai/dsh* peer deps when engines.dsh is absent.
  // Declaring neither lets the plugin load on any DSH and degrade at runtime.
  assert.equal(Object.hasOwn(pkg.engines ?? {}, 'dsh'), false, 'engines.dsh must be absent for version-agnostic loading');
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    assert.ok(!(name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')), `peerDependencies must not pin ${name}`);
  }
  assert.deepEqual(pkg.dependencies && Object.keys(pkg.dependencies), ['qrcode']);
});

test('manifest: published files include both host runtime modules', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files), 'package.json must declare a files allowlist');
  for (const file of ['lib/pages.js', 'lib/dirs.js']) {
    assert.ok(pkg.files.includes(file), `published files must include ${file}`);
  }
});
