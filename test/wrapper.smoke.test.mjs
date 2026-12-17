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
  fs.writeFileSync(path.join(home, 'remote-control-config.json'), JSON.stringify({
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
    assert.match(adminRes.body, /手机远程控制/);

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
