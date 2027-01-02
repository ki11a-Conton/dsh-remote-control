/**
 * Smoke test for the Rust core (bin/dsh-remote-core.exe) against a mock DSH
 * upstream and a mock ticket callback. No DSH profile, plugin install or real
 * DSH process is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.dirname(__dirname);
const TICKET = 'rust-smoke-ticket';
const ADMIN_SECRET = 'rust-smoke-admin-secret';
const TICKET_SECRET = 'rust-smoke-ticket-secret';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findPwsh() {
  if (process.env.DSH_TEST_PWSH) return process.env.DSH_TEST_PWSH;
  if (process.platform !== 'win32') {
    const probe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 10000 });
    return !probe.error && probe.status === 0 ? 'pwsh' : '';
  }
  const where = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8', windowsHide: true });
  const listed = String(where.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Node cannot stat the WindowsApps execution alias, so probe by running it.
  for (const candidate of [...listed, 'pwsh']) {
    const probe = spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return '';
}

const binaryName = process.platform === 'win32' ? 'dsh-remote-core.exe' : 'dsh-remote-core';

function corePath() {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
  const candidates = [
    process.env.DSH_REMOTE_CORE,
    path.join(pluginDir, 'bin', `dsh-remote-core-${process.platform}-${arch}`),
    path.join(pluginDir, 'bin', binaryName),
    path.join(pluginDir, 'core', 'target', 'release', binaryName),
    path.join(pluginDir, 'core', 'target', 'debug', binaryName),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

/** Kill a core process together with its tunnel children on any platform. */
function killCoreTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
  setTimeout(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ } }, 1500).unref();
}

/**
 * The one directory the current layout keeps a layer's files in. A writable DSH
 * home puts it at `<home>/remote-control`; the runtime and private fallback
 * layers are their own base.
 */
function baseDir(root) {
  return path.join(root, 'remote-control');
}

/** Write a document as `<base>/<name>`, creating the base first. */
function writeInBase(base, name, value) {
  fs.mkdirSync(base, { recursive: true });
  const target = path.join(base, name);
  fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return target;
}

/** Spawn the core with the given environment and resolve once it reports ready. */
function startCore(bin, env) {
  const child = spawn(bin, [], {
    cwd: pluginDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_REMOTE_UPSTREAM: 'http://127.0.0.1:9',
      DSH_REMOTE_TICKET_URL: '',
      DSH_REMOTE_TICKET_SECRET: '',
      DSH_REMOTE_PARENT_PID: String(process.pid),
      ...env,
    },
  });
  const handle = { child, stderr: '', ready: null };
  child.stderr.on('data', (chunk) => { handle.stderr += String(chunk); });
  handle.ready = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`core not ready:\n${handle.stderr}`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (!out.includes('\n')) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(out.slice(0, out.indexOf('\n')))); }
      catch (err) { reject(err); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`core exited ${code}:\n${handle.stderr}`)); });
  });
  return handle;
}

function rawRequest(port, { method = 'GET', path: requestPath = '/', host = '', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers: { ...(host ? { host } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function setCookies(res) {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}

function cookieValue(res, name) {
  for (const header of setCookies(res)) {
    const first = header.split(';')[0];
    if (name.endsWith('-')) {
      if (first.startsWith(name)) return first;
    } else if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  return '';
}

function startMockUpstream() {
  const wss = new WebSocketServer({ noServer: true });
  const cookieNameFor = (req) => `dsh-auth-${createHash('sha256').update(String(req.headers.host)).digest('base64url')}`;
  const isAuthed = (req) => {
    const prefix = `${cookieNameFor(req)}=1`;
    return String(req.headers.cookie ?? '').split(';').map((s) => s.trim()).includes(prefix);
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock.invalid');
    const authed = isAuthed(req);
    if (url.pathname === '/') {
      if (!authed) {
        if (url.searchParams.get('token') === TICKET) {
          res.writeHead(303, {
            'set-cookie': `${cookieNameFor(req)}=1; Path=/; HttpOnly; SameSite=Lax`,
            location: './',
            'cache-control': 'no-store',
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('dsh web authentication required');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>Rust core mock DSH</h1></body></html>');
      return;
    }
    if (!authed) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('auth required');
      return;
    }
    if (url.pathname === '/api/echo') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          method: req.method,
          host: req.headers.host,
          origin: req.headers.origin ?? null,
          cookie: req.headers.cookie ?? '',
          tokenInQuery: url.searchParams.get('token'),
          query: Object.fromEntries(url.searchParams.entries()),
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      return;
    }
    if (url.pathname.startsWith('/__remote_control__/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ arrived: url.pathname }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://mock.invalid');
    const authed = isAuthed(req) || url.searchParams.get('token') === TICKET;
    if (!authed) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => ws.send(`echo:${data.toString()}`));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      wss,
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => {
        try { wss.close(); } catch { /* ignore */ }
        server.close(() => done());
      }),
    }));
  });
}

function startTicketServer() {
  const server = http.createServer((req, res) => {
    if (req.url !== '/ticket' || req.headers['x-dsh-core-secret'] !== TICKET_SECRET) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":"forbidden"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: `http://127.0.0.1:1/?token=${TICKET}` }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      url: `http://127.0.0.1:${server.address().port}/ticket`,
      close: () => new Promise((done) => server.close(() => done())),
    }));
  });
}

test('Rust core: pairing, DSH ticket exchange, HTTP/WS proxy, panel access, public guard', { timeout: 90000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  const home = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-'));
  const upstream = await startMockUpstream();
  const ticket = await startTicketServer();
  writeInBase(baseDir(home), 'config.json', {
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
      publicBaseUrl: '',
      publicBaseUrls: ['https://pub.example.test'],
      publicLabels: { 'pub.example.test': 'Cloudflare Tunnel' },
      allowPublicAccessCode: false,
      tunnelScript: '',
      tunnelPwsh: '',
    },
  });
  const child = spawn(bin, [], {
    cwd: pluginDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_REMOTE_UPSTREAM: upstream.url,
      DSH_REMOTE_TICKET_URL: ticket.url,
      DSH_REMOTE_TICKET_SECRET: TICKET_SECRET,
      DSH_REMOTE_ADMIN_SECRET: ADMIN_SECRET,
      DSH_REMOTE_PARENT_PID: String(process.pid),
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  let stdout = '';
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`core did not become ready. stderr:\n${stderr}`)), 20000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      const index = stdout.indexOf('\n');
      if (index >= 0) {
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout.slice(0, index))); }
        catch (err) { reject(new Error(`bad ready line: ${stdout.slice(0, 200)} (${err.message})`)); }
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`core exited early code=${code} signal=${signal}\n${stderr}`));
    });
  });
  assert.equal(ready.ready, true);
  assert.ok(ready.adminPort > 0);
  assert.ok(ready.proxyPort > 0);
  const proxyPort = ready.proxyPort;
  const adminPort = ready.adminPort;
  const publicHost = 'pub.example.test';
  const admin = (method, requestPath, body = '') => rawRequest(adminPort, {
    method,
    path: requestPath,
    headers: {
      'x-dsh-core-secret': ADMIN_SECRET,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body,
  });

  try {
    // Admin API is secret protected.
    let res = await rawRequest(adminPort, { path: '/status' });
    assert.equal(res.status, 403);
    res = await admin('GET', '/status');
    assert.equal(res.status, 200);
    let status = JSON.parse(res.body);
    assert.equal(status.running, true);
    assert.equal(status.upstream, upstream.url);
    assert.equal(status.devices.length, 0);
    assert.equal(status.requestedPort, 0);
    assert.equal(status.effectivePort, proxyPort);
    assert.equal(status.portFallback, false);
    assert.equal(status.addresses.length, 1);
    assert.equal(status.addresses[0].label, '公网入口 · Cloudflare Tunnel');
    assert.ok(Array.isArray(status.tunnels), 'status.tunnels should be an array');
    assert.equal(status.tunnels.length, 0);
    assert.match(status.addresses[0].url, /^https:\/\/pub\.example\.test\/__remote_control__\/pair#t=/);
    const token = new URL(status.addresses[0].url.replace('#', '?')).searchParams.get('t');
    assert.equal(token.length, 43);

    // Public pair page has no access-code form; local page does.
    res = await rawRequest(proxyPort, { path: '/__remote_control__/pair', host: publicHost });
    assert.equal(res.status, 200);
    assert.equal(res.headers['referrer-policy'], 'same-origin');
    assert.equal(res.body.includes('name="code"'), false);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /Public entries need a one-time pairing link or QR code/);
    assert.equal(/[\u4e00-\u9fff]/.test(res.body), false, 'English public pair page must not contain CJK');
    assert.match(res.body, /location\.hash/);
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/pair',
      host: publicHost,
      headers: { 'accept-language': 'zh-CN,zh;q=0.9' },
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /<html lang="zh-CN">/);
    assert.match(res.body, /公网入口需使用一次性配对链接或二维码/);
    res = await rawRequest(proxyPort, { path: '/__remote_control__/pair', host: `127.0.0.1:${proxyPort}` });
    assert.equal(res.status, 200);
    assert.match(res.body, /name="code"/);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /<label for="code">Access code<\/label>/);
    assert.match(res.body, />Connect<\/button>/);
    assert.match(res.body, /Works on LAN and Tailscale entries only\./);
    assert.equal(/[\u4e00-\u9fff]/.test(res.body), false, 'English local pair page must not contain CJK');
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/pair',
      host: `127.0.0.1:${proxyPort}`,
      headers: { 'accept-language': 'zh-CN,zh;q=0.9' },
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /<html lang="zh-CN">/);
    assert.match(res.body, /<label for="code">访问码<\/label>/);
    assert.match(res.body, />连接<\/button>/);
    assert.match(res.body, /仅局域网和 Tailscale 入口可用。/);

    // Public access-code POST refused.
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: publicHost,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'code=123456',
    });
    assert.equal(res.status, 403);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /Access codes can&#39;t be used through public entries\.|Access codes can't be used through public entries\./);
    assert.match(res.body, />Pair again<\/a>/);
    assert.equal(/[\u4e00-\u9fff]/.test(res.body), false, 'English public-pair rejection page must not contain CJK');
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: publicHost,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'zh-CN' },
      body: 'code=123456',
    });
    assert.equal(res.status, 403);
    assert.match(res.body, /<html lang="zh-CN">/);
    assert.match(res.body, /公网入口不支持访问码登录。/);
    assert.match(res.body, />重新配对<\/a>/);

    // Chromium-style same-origin form POST with Origin: null pairs.
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: publicHost,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
        'sec-fetch-site': 'same-origin',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      },
      body: `t=${encodeURIComponent(token)}`,
    });
    assert.equal(res.status, 303);
    const deviceCookie = cookieValue(res, 'dsh_rc_device');
    assert.ok(deviceCookie.startsWith('dsh_rc_device='));

    // Same token without the device cookie is one-time only.
    res = await rawRequest(proxyPort, { path: `/__remote_control__/pair?t=${encodeURIComponent(token)}`, host: publicHost });
    assert.equal(res.status, 410);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /QR code expired/);
    assert.match(res.body, />Pair again<\/a>/);
    assert.equal(/[\u4e00-\u9fff]/.test(res.body), false, 'English expired-QR page must not contain CJK');
    res = await rawRequest(proxyPort, {
      path: `/__remote_control__/pair?t=${encodeURIComponent(token)}`,
      host: publicHost,
      headers: { 'accept-language': 'zh-CN' },
    });
    assert.equal(res.status, 410);
    assert.match(res.body, /<html lang="zh-CN">/);
    assert.match(res.body, /二维码已失效/);
    assert.match(res.body, />重新配对<\/a>/);
    res = await rawRequest(proxyPort, {
      path: `/__remote_control__/pair?t=${encodeURIComponent(token)}`,
      host: publicHost,
      headers: { cookie: deviceCookie },
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/');

    // First navigation: no DSH cookie -> core asks ticket callback and appends
    // ?token=...; mock DSH sets its authority-scoped cookie and redirects.
    res = await rawRequest(proxyPort, {
      path: '/',
      host: publicHost,
      headers: { accept: 'text/html', cookie: deviceCookie },
    });
    assert.equal(res.status, 303);
    const dshCookie = cookieValue(res, 'dsh-auth-');
    assert.ok(dshCookie.startsWith('dsh-auth-'));
    const jar = `${deviceCookie}; ${dshCookie}`;

    // Authenticated index: 200 HTML, device cookie refreshed (sliding expiry).
    res = await rawRequest(proxyPort, {
      path: '/',
      host: publicHost,
      headers: { accept: 'text/html', cookie: jar },
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /Rust core mock DSH/);
    assert.ok(setCookies(res).some((c) => c.startsWith('dsh_rc_device=') && c.includes('Max-Age=')));

    // The control plane stays closed until the device is granted panel access;
    // whoami answers for any paired device so a phone can learn which it is.
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/status',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 404);
    assert.equal(res.body, 'Not Found\n', 'core, not the upstream, answers before the panel grant');
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/whoami',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).panelAccess, false);

    // The upstream parser also treats a backslash as a separator, so a path that
    // only looks outside the namespace here would land on a host route there.
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__\\status',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 400, 'a backslash path is refused before it can be proxied');

    const beforeGrant = JSON.parse((await admin('GET', '/status')).body);
    res = await admin('POST', '/device-panel', JSON.stringify({ id: beforeGrant.devices[0].id, panelAccess: true }));
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).devices[0].panelAccess, true);

    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/status',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).arrived, '/__remote_control__/status');
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/whoami',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(JSON.parse(res.body).panelAccess, true);
    assert.equal(JSON.parse(res.body).deviceId, beforeGrant.devices[0].id, 'whoami names the device it answers for');

    // The panel hides a device's own row, but the control plane does not: the
    // kernel forwards a panel change a device sends for itself instead of
    // special-casing the caller, and hand-editing the state file works too.
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/device-panel',
      host: publicHost,
      headers: { cookie: jar, 'x-dsh-remote-control': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ id: beforeGrant.devices[0].id, panelAccess: false }),
    });
    assert.equal(res.status, 200, 'a device may still send a panel change for itself');
    assert.equal(JSON.parse(res.body).arrived, '/__remote_control__/device-panel');

    // Dot segments are collapsed by the upstream parser, so the core refuses
    // them outright instead of letting them reach a host route.
    res = await rawRequest(proxyPort, {
      path: '/x/../__remote_control__/status',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 400);
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/%2e%2e/status',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 400, 'an encoded dot segment is refused too');
    res = await rawRequest(proxyPort, {
      path: '/__remote_control__/admin',
      host: publicHost,
      headers: { cookie: jar },
    });
    assert.equal(res.status, 404, 'the local admin page stays out of the whitelist');

    // API proxy: Origin is rewritten to the upstream origin; Host too; ticket
    // is not present when the DSH cookie is already valid.
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/api/echo?x=1',
      host: publicHost,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        origin: `https://${publicHost}`,
        cookie: jar,
      },
      body: '{"hello":"rust"}',
    });
    assert.equal(res.status, 200);
    const echo = JSON.parse(res.body);
    assert.equal(echo.method, 'POST');
    assert.equal(echo.host, new URL(upstream.url).host);
    assert.equal(echo.origin, upstream.url);
    assert.equal(echo.tokenInQuery, null);
    assert.equal(echo.query.x, '1');
    assert.equal(echo.body, '{"hello":"rust"}');
    assert.match(echo.cookie, /dsh_rc_device=/);
    assert.match(echo.cookie, /dsh-auth-/);

    // Cross-site authenticated request is refused.
    res = await rawRequest(proxyPort, {
      path: '/api/echo',
      host: publicHost,
      headers: { origin: 'https://evil.example', cookie: jar },
    });
    assert.equal(res.status, 403);

    // SSE-ish stream is passed through incrementally.
    // (WS test below covers the raw upgrade path.)
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/remote.mux`, {
        headers: { cookie: jar, origin: `http://127.0.0.1:${proxyPort}` },
        handshakeTimeout: 8000,
      });
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        try { ws.terminate(); } catch { /* ignore */ }
        err ? reject(err) : resolve();
      };
      ws.on('open', () => ws.send('rust-ws-ping'));
      ws.on('message', (data) => {
        try {
          assert.equal(data.toString(), 'echo:rust-ws-ping');
          finish();
        } catch (err) { finish(err); }
      });
      ws.on('unexpected-response', (_req, response) => finish(new Error(`ws HTTP ${response.statusCode}`)));
      ws.on('error', (err) => finish(err));
      setTimeout(() => finish(new Error('ws echo timeout')), 10000);
    });

    // Local access code still pairs (LAN/local path).
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: `127.0.0.1:${proxyPort}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'code=123456',
    });
    assert.equal(res.status, 303);
    const secondCookie = cookieValue(res, 'dsh_rc_device');
    assert.ok(secondCookie.startsWith('dsh_rc_device='));

    // Admin refresh rotates the pairing token.
    res = await admin('POST', '/refresh', '{}');
    assert.equal(res.status, 200);
    const refreshed = JSON.parse(res.body);
    const newToken = new URL(refreshed.addresses[0].url.replace('#', '?')).searchParams.get('t');
    assert.notEqual(newToken, token);
    assert.equal(refreshed.devices.length, 2);

    // Admin revoke invalidates that device.
    const deviceId = refreshed.devices.find((d) => !d.createdAt.startsWith('20'))?.id
      || refreshed.devices[refreshed.devices.length - 1].id;
    res = await admin('POST', '/revoke', JSON.stringify({ id: deviceId }));
    assert.equal(res.status, 200);
    const afterRevoke = JSON.parse(res.body);
    assert.equal(afterRevoke.devices.length, 1);

    // WebKit (iOS Safari/Chrome) sends Origin: null without Sec-Fetch-Site for
    // no-referrer form posts. Pairing must accept that instead of 403.
    res = await rawRequest(proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: publicHost,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.8127.86 Mobile/15E148 Safari/604.1',
      },
      body: `t=${encodeURIComponent(newToken)}`,
    });
    assert.equal(res.status, 303, 'WebKit-style Origin:null pair POST must not be rejected');
    const webkitCookie = cookieValue(res, 'dsh_rc_device');
    assert.ok(webkitCookie.startsWith('dsh_rc_device='));

    // A cross-site top-level navigation (opened from another app) must not be
    // blocked with 403; the ticket exchange should proceed and the DSH auth
    // cookie must be relaxed to SameSite=Lax.
    res = await rawRequest(proxyPort, {
      path: '/',
      host: publicHost,
      headers: {
        accept: 'text/html',
        cookie: webkitCookie,
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
      },
    });
    assert.equal(res.status, 303, 'cross-site document navigation must reach ticket exchange');
    const laxAuth = setCookies(res).find((c) => c.startsWith('dsh-auth-')) || '';
    assert.ok(laxAuth, 'ticket exchange should set dsh-auth cookie');
    assert.match(laxAuth, /SameSite=Lax/i);
    assert.doesNotMatch(laxAuth, /SameSite=Strict/i);
    const webkitAuth = cookieValue(res, 'dsh-auth-');

    res = await rawRequest(proxyPort, {
      path: '/',
      host: publicHost,
      headers: {
        accept: 'text/html',
        cookie: `${webkitCookie}; ${webkitAuth}`,
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
      },
    });
    assert.equal(res.status, 200, 'cross-site top-level navigation should load the app');

    // Remove the WebKit probe device again; the original device remains.
    const beforeRevoke = JSON.parse((await admin('GET', '/status')).body);
    const webkitDeviceId = beforeRevoke.devices[0].id;
    res = await admin('POST', '/revoke', JSON.stringify({ id: webkitDeviceId }));
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).devices.length, 1);

    // No unpaired access to the app; unauthenticated navigation gets pair page.
    res = await rawRequest(proxyPort, { path: '/', host: publicHost, headers: { accept: 'text/html' } });
    assert.equal(res.status, 200);
    assert.match(res.body, /<html lang="en">/);
    assert.match(res.body, /Public entries need a one-time pairing link or QR code/);

    // Backend config/state were updated in the base of the temp DSH home, and
    // the home root itself holds no remote-control file in the old layout.
    const state = JSON.parse(fs.readFileSync(path.join(baseDir(home), 'state.json'), 'utf8'));
    assert.equal(state.version, 1);
    assert.equal(state.devices.length, 1);
    const savedConfig = JSON.parse(fs.readFileSync(path.join(baseDir(home), 'config.json'), 'utf8'));
    assert.equal(savedConfig.config.port, 0, 'port 0 stays auto; the bound port is runtime state (effectivePort)');
    assert.deepEqual(
      fs.readdirSync(home).filter((name) => name.startsWith('remote-control-')),
      [],
      'nothing of the pre-base layout is left in the home root',
    );
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('CORE STDERR:\n' + stderr);
    killCoreTree(child);
    await upstream.close();
    await ticket.close();
    await delay(150);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Rust core: an unwritable DSH home falls back to a per-user private directory', { timeout: 60000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  const root = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-fallback-'));
  // A DSH home that is a regular file makes every path inside it unusable:
  // ENOTDIR on Unix, not-found on Windows. Both must fall back instead of
  // starting in safe mode with an "invalid config" complaint.
  const fakeHome = path.join(root, 'home-is-a-file');
  fs.writeFileSync(fakeHome, 'not a directory');
  // The data directory is unusable as well, so the last resort is reached.
  const fakeDataRoot = path.join(root, 'data-is-a-file');
  fs.writeFileSync(fakeDataRoot, 'not a directory');
  const tmpRoot = path.join(root, 'tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const localAppDataRoot = path.join(root, 'localappdata');
  fs.mkdirSync(localAppDataRoot, { recursive: true });
  // Windows falls back to the per-user application data directory, Unix to a
  // per-user directory under the temp root, so the old shared temp directory
  // is a candidate on neither platform.
  const fallbackDir = process.platform === 'win32'
    ? path.join(localAppDataRoot, 'dsh-remote-control')
    : path.join(tmpRoot, `dsh-remote-control-${process.getuid()}`);
  // Owner-only, so the kernel's trust check accepts the pre-created directory
  // regardless of the host umask.
  fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
  // The private fallback directory is its own base, so the same short names
  // apply there as in a home base.
  const fallbackState = path.join(fallbackDir, 'state.json');
  const sharedDir = path.join(tmpRoot, 'dsh-remote-control');
  const sharedState = path.join(sharedDir, 'remote-control-state.json');
  const now = new Date().toISOString();
  writeInBase(fallbackDir, 'config.json', {
    version: 1,
    updatedAt: now,
    config: {
      enabled: true,
      port: 0,
      bind: ['127.0.0.1'],
      accessCodeEnabled: true,
      accessCode: '246810',
      pairTtlMinutes: 5,
      deviceMaxAgeDays: 30,
      logLevel: 'silent',
      publicBaseUrl: '',
      publicBaseUrls: [],
      publicLabels: {},
      allowPublicAccessCode: false,
      tunnelScript: '',
      tunnelPwsh: '',
    },
  });
  // Anything found in the shared temp directory belongs to no one, on either
  // platform: this record must never turn into a paired device with panel
  // access, and the file must be left alone.
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.writeFileSync(sharedState, JSON.stringify({
    version: 1,
    pairToken: '',
    pairExpiresAt: 0,
    revoked: {},
    devices: [{
      id: 'planted', tokenHash: 'hash', name: 'planted', userAgent: '',
      createdAt: now, lastSeenAt: now, panelAccess: true, panelAccessUpdatedAt: 10,
    }],
  }));
  const authHeaders = { 'x-dsh-core-secret': 'fallback-test-admin' };
  const readStatus = async (port) => JSON.parse(
    (await rawRequest(port, { path: '/status', headers: authHeaders })).body,
  );
  let stderr = '';
  let child = null;
  const startCore = () => {
    child = spawn(bin, [], {
      cwd: pluginDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DSH_HOME: fakeHome,
        DSH_REMOTE_DATA_DIR: fakeDataRoot,
        DSH_REMOTE_UPSTREAM: 'http://127.0.0.1:9',
        DSH_REMOTE_TICKET_URL: '',
        DSH_REMOTE_TICKET_SECRET: '',
        DSH_REMOTE_ADMIN_SECRET: 'fallback-test-admin',
        DSH_REMOTE_PARENT_PID: String(process.pid),
        TEMP: tmpRoot,
        TMP: tmpRoot,
        TMPDIR: tmpRoot,
        LOCALAPPDATA: localAppDataRoot,
      },
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    return new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`core not ready:\n${stderr}`)), 15000);
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (!out.includes('\n')) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(out.slice(0, out.indexOf('\n')))); }
        catch (err) { reject(err); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`core exited ${code}:\n${stderr}`)); });
    });
  };
  try {
    let ready = await startCore();
    assert.ok(Number(ready.adminPort) > 0);
    let current = await readStatus(ready.adminPort);
    assert.equal(current.statePath, fallbackState, 'state belongs to the per-user private directory');
    if (process.platform !== 'win32') {
      assert.match(path.basename(path.dirname(current.statePath)), /^dsh-remote-control-\d+$/);
    }
    assert.notEqual(current.statePath, sharedState, 'never the shared temp directory');
    assert.equal(current.devices.length, 0, 'a planted shared state file is not imported');
    assert.equal(fs.existsSync(sharedState), true, 'nor is it deleted');

    // Pairing must persist there, not in the DSH home.
    const paired = await rawRequest(ready.proxyPort, {
      method: 'POST',
      path: '/__remote_control__/pair',
      host: `127.0.0.1:${ready.proxyPort}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'code=246810',
    });
    assert.equal(paired.status, 303, `local pairing should succeed:\n${stderr}`);
    assert.ok(cookieValue(paired, 'dsh_rc_device').startsWith('dsh_rc_device='));
    await delay(200);
    let persisted = JSON.parse(fs.readFileSync(fallbackState, 'utf8'));
    assert.equal(persisted.devices.length, 1);
    const deviceId = persisted.devices[0].id;
    assert.match(persisted.pairToken, /^[A-Za-z0-9_-]{43}$/);

    // The same device must survive a restart while the home stays unwritable.
    killCoreTree(child);
    await delay(300);
    ready = await startCore();
    current = await readStatus(ready.adminPort);
    assert.equal(current.statePath, fallbackState);
    assert.equal(current.devices.length, 1, 'the paired device survives a restart');
    assert.equal(current.devices[0].id, deviceId);
    persisted = JSON.parse(fs.readFileSync(fallbackState, 'utf8'));
    assert.equal(persisted.devices.length, 1);
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('FALLBACK TEST STDERR:\n' + stderr);
    killCoreTree(child);
    await delay(200);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Rust core: a leftover fallback state is merged into a writable home', { timeout: 45000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  const root = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-merge-'));
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'plugin-data');
  const runtimeDir = path.join(dataRoot, '.runtime');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const now = new Date().toISOString();
  const config = {
    version: 1,
    updatedAt: now,
    config: {
      enabled: true, port: 0, bind: ['127.0.0.1'], accessCodeEnabled: false, accessCode: '',
      pairTtlMinutes: 5, deviceMaxAgeDays: 30, logLevel: 'silent', publicBaseUrl: '', publicBaseUrls: [],
      publicLabels: {}, allowPublicAccessCode: false, tunnelScript: '', tunnelPwsh: '',
    },
  };
  writeInBase(baseDir(home), 'config.json', config);
  const device = (id, panelAccess, panelAccessUpdatedAt) => ({
    id, tokenHash: 'hash', name: 'phone', userAgent: '',
    createdAt: now, lastSeenAt: now, panelAccess, panelAccessUpdatedAt,
  });
  // A file an earlier version wrote: the panel keys were named admin*.
  const legacyDevice = (id, admin, adminUpdatedAt) => ({
    id, tokenHash: 'hash', name: 'phone', userAgent: '',
    createdAt: now, lastSeenAt: now, admin, adminUpdatedAt,
  });
  const stateOf = (devices, revoked) => JSON.stringify({
    version: 1, pairToken: '', pairExpiresAt: 0, devices, revoked: revoked || {},
  });
  const homeState = path.join(baseDir(home), 'state.json');
  // Both documents sit in the current layout, so the run below is the ordinary
  // path: the base is authoritative and the runtime layer is the leftover.
  const leftover = path.join(runtimeDir, 'state.json');
  writeInBase(baseDir(home), 'state.json', stateOf([device('d1', true, 1000), device('d2', false, 0)]));
  fs.writeFileSync(leftover, stateOf([legacyDevice('d1', false, 2000)], { d2: Date.parse(now) + 1000 }));
  const child = spawn(bin, [], {
    cwd: pluginDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_REMOTE_DATA_DIR: dataRoot,
      DSH_REMOTE_UPSTREAM: 'http://127.0.0.1:9',
      DSH_REMOTE_TICKET_URL: '',
      DSH_REMOTE_TICKET_SECRET: '',
      DSH_REMOTE_ADMIN_SECRET: 'merge-test-admin',
      DSH_REMOTE_PARENT_PID: String(process.pid),
      TEMP: path.join(root, 'tmp'),
      TMP: path.join(root, 'tmp'),
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  try {
    const ready = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`core not ready:\n${stderr}`)), 15000);
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (out.includes('\n')) {
          clearTimeout(timer);
          try { resolve(JSON.parse(out.slice(0, out.indexOf('\n')))); }
          catch (err) { reject(err); }
        }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`core exited ${code}:\n${stderr}`)); });
    });
    const authHeaders = { 'x-dsh-core-secret': 'merge-test-admin' };
    const status = JSON.parse((await rawRequest(ready.adminPort, { path: '/status', headers: authHeaders })).body);
    assert.equal(status.statePath, homeState, 'the writable home is authoritative again');
    assert.equal(status.devices.length, 1, 'the tombstoned device stays gone');
    assert.equal(status.devices[0].id, 'd1');
    assert.equal(status.devices[0].panelAccess, false, 'the later revoke outlives the stale grant');
    assert.equal(fs.existsSync(leftover), false, 'the consumed fallback is removed');
    const onDisk = JSON.parse(fs.readFileSync(homeState, 'utf8'));
    assert.equal(onDisk.devices[0].panelAccess, false);
    assert.equal('admin' in onDisk.devices[0], false, 'the rewrite emits only the new key');
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('MERGE TEST STDERR:\n' + stderr);
    killCoreTree(child);
    await delay(200);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/**
 * Write a complete pre-base install into `home`: every document in the home
 * root under the names the previous release used, including one paired device
 * with panel access and one rolling backup of the config.
 */
function plantPreBaseInstall(home) {
  const now = new Date().toISOString();
  const configBytes = Buffer.from(JSON.stringify({
    version: 1,
    updatedAt: now,
    config: {
      enabled: true, port: 0, bind: ['127.0.0.1'], accessCodeEnabled: true, accessCode: '135790',
      pairTtlMinutes: 5, deviceMaxAgeDays: 30, logLevel: 'silent', publicBaseUrl: '', publicBaseUrls: [],
      publicLabels: {}, allowPublicAccessCode: false, tunnelScript: '', tunnelPwsh: '',
    },
  }, null, 2));
  const stateBytes = Buffer.from(JSON.stringify({
    version: 1, pairToken: '', pairExpiresAt: 0, revoked: {},
    devices: [{
      id: 'paired-phone', tokenHash: 'hash', name: 'phone', userAgent: '',
      createdAt: now, lastSeenAt: now, panelAccess: true, panelAccessUpdatedAt: Date.parse(now),
    }],
  }));
  const backupBytes = Buffer.from(JSON.stringify({ version: 1, config: { port: 18765 } }, null, 2));
  const old = {
    config: path.join(home, 'remote-control-config.json'),
    state: path.join(home, 'remote-control-state.json'),
    backup: path.join(home, 'remote-control-config.json.bak-20260101-120000'),
  };
  fs.writeFileSync(old.config, configBytes);
  fs.writeFileSync(old.state, stateBytes);
  fs.writeFileSync(old.backup, backupBytes);
  return { old, configBytes, stateBytes, backupBytes };
}

test('Rust core: a pre-base install moves into the base without re-pairing', { timeout: 60000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  // Every layer is redirected into the temp tree, so no case can reach a real
  // DSH home, the shared temp directory or a real per-user fallback.
  const root = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-layout-'));
  const home = path.join(root, 'home');
  const tmpRoot = path.join(root, 'tmp');
  const localAppDataRoot = path.join(root, 'localappdata');
  for (const dir of [home, tmpRoot, localAppDataRoot]) fs.mkdirSync(dir, { recursive: true });
  const planted = plantPreBaseInstall(home);
  const base = baseDir(home);
  const backups = path.join(base, 'backups');
  const secret = 'layout-test-admin';
  const env = {
    DSH_HOME: home,
    DSH_REMOTE_DATA_DIR: path.join(root, 'plugin-data'),
    DSH_REMOTE_ADMIN_SECRET: secret,
    TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot, LOCALAPPDATA: localAppDataRoot,
  };
  const readStatus = async (handle) => JSON.parse((await rawRequest((await handle.ready).adminPort, {
    path: '/status',
    headers: { 'x-dsh-core-secret': secret },
  })).body);
  const preLayout = () => fs.readdirSync(backups).filter((name) => name.startsWith('pre-layout-'));
  let core = null;
  try {
    core = startCore(bin, env);
    let status = await readStatus(core);
    assert.equal(status.statePath, path.join(base, 'state.json'), 'state is read and written inside the base');
    assert.equal(status.configPath, path.join(base, 'config.json'), 'and so is the config');
    assert.equal(status.devices.length, 1, 'the paired device is still there');
    assert.equal(status.devices[0].id, 'paired-phone');
    assert.equal(status.devices[0].panelAccess, true, 'panel access survives without pairing again');
    const config = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8'));
    assert.equal(config.config.accessCode, '135790', 'the migrated document is the one in effect');
    for (const [kind, oldPath] of Object.entries(planted.old)) {
      assert.equal(fs.existsSync(oldPath), false, `the old ${kind} file left the home root`);
    }
    const snapshots = preLayout();
    assert.equal(snapshots.length, 1, 'exactly one pre-layout snapshot is kept for a downgrade');
    const snapshotDir = path.join(backups, snapshots[0]);
    assert.deepEqual(fs.readFileSync(path.join(snapshotDir, 'remote-control-config.json')), planted.configBytes);
    assert.deepEqual(fs.readFileSync(path.join(snapshotDir, 'remote-control-state.json')), planted.stateBytes);
    assert.deepEqual(
      fs.readFileSync(path.join(backups, 'config-20260101-120000.json')),
      planted.backupBytes,
      'the old rolling backup keeps its stamp inside backups/',
    );

    // A second start finds nothing left to migrate and must not snapshot again.
    killCoreTree(core.child);
    await delay(300);
    core = startCore(bin, env);
    status = await readStatus(core);
    assert.equal(status.statePath, path.join(base, 'state.json'));
    assert.equal(status.devices.length, 1);
    assert.equal(status.devices[0].panelAccess, true);
    assert.equal(preLayout().length, 1, 'a restart does not migrate a second time');
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('LAYOUT TEST STDERR:\n' + (core ? core.stderr : ''));
    if (core) killCoreTree(core.child);
    await delay(200);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Rust core: a blocked migration keeps the old access code and writes nothing outside the base', { timeout: 60000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  // A regular file sits where `<home>/remote-control` belongs, so the migration
  // cannot run: the base is the writable data directory instead. The document in
  // the home root is still what the user has, and starting must not replace it
  // with a fresh access code.
  const root = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-blocked-'));
  const home = path.join(root, 'home');
  const tmpRoot = path.join(root, 'tmp');
  const localAppDataRoot = path.join(root, 'localappdata');
  for (const dir of [home, tmpRoot, localAppDataRoot]) fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const legacyConfig = path.join(home, 'remote-control-config.json');
  const legacyState = path.join(home, 'remote-control-state.json');
  const configBytes = Buffer.from(JSON.stringify({
    version: 1,
    updatedAt: now,
    config: {
      enabled: true, port: 0, bind: ['127.0.0.1'], accessCodeEnabled: true, accessCode: '424242',
      pairTtlMinutes: 5, deviceMaxAgeDays: 30, logLevel: 'silent', publicBaseUrl: '', publicBaseUrls: [],
      publicLabels: {}, allowPublicAccessCode: false, tunnelScript: '', tunnelPwsh: '',
    },
  }, null, 2));
  fs.writeFileSync(legacyConfig, configBytes);
  fs.writeFileSync(legacyState, JSON.stringify({
    version: 1, pairToken: '', pairExpiresAt: 0, revoked: {},
    devices: [{
      id: 'blocked-phone', tokenHash: 'hash', name: 'phone', userAgent: '',
      createdAt: now, lastSeenAt: now, panelAccess: true, panelAccessUpdatedAt: Date.parse(now),
    }],
  }));
  fs.writeFileSync(path.join(home, 'remote-control'), 'not a directory');
  const dataDir = path.join(root, 'plugin-data');
  const runtime = path.join(dataDir, '.runtime');
  const secret = 'blocked-layout-admin';
  const env = {
    DSH_HOME: home,
    DSH_REMOTE_DATA_DIR: dataDir,
    DSH_REMOTE_ADMIN_SECRET: secret,
    TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot, LOCALAPPDATA: localAppDataRoot,
  };
  let core = null;
  try {
    core = startCore(bin, env);
    const status = JSON.parse((await rawRequest((await core.ready).adminPort, {
      path: '/status',
      headers: { 'x-dsh-core-secret': secret },
    })).body);
    assert.equal(status.configPath, path.join(runtime, 'config.json'), 'the base in effect is the data directory');
    assert.equal(status.statePath, path.join(runtime, 'state.json'));
    assert.equal(status.accessCode, '424242', 'the old access code is still the one in effect');
    assert.equal(status.devices.length, 1, 'the paired device is still there');
    assert.equal(status.devices[0].id, 'blocked-phone');
    assert.equal(status.devices[0].panelAccess, true);
    assert.deepEqual(fs.readFileSync(legacyConfig), configBytes, 'the old document is left untouched');
    assert.equal(fs.existsSync(path.join(home, 'backups')), false, 'no directory is derived beside it');
    assert.equal(fs.existsSync(path.join(runtime, 'backups')), false, 'and nothing was copied that had no reason to be');
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('BLOCKED LAYOUT STDERR:\n' + (core ? core.stderr : ''));
    if (core) killCoreTree(core.child);
    await delay(200);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Rust core: tunnel supervisor starts as a child and dies with the core tree', { timeout: 45000 }, async (t) => {
  const bin = corePath();
  if (!bin) {
    t.skip(`bin/${binaryName} missing; run scripts/build.ps1 (Windows) or scripts/build.sh (Linux)`);
    return;
  }
  // Windows runs .ps1 supervisors through pwsh. Unix runs executable scripts
  // directly, so the dummy supervisor is a bash script when bash is available.
  const pwsh = process.platform === 'win32' ? findPwsh() : '';
  const bash = process.platform === 'win32' ? '' : (fs.existsSync('/bin/bash') ? '/bin/bash' : '');
  if (process.platform === 'win32' && !pwsh) {
    t.skip('PowerShell 7 not found for the tunnel test (set DSH_TEST_PWSH)');
    return;
  }
  if (process.platform !== 'win32' && !bash) {
    t.skip('bash not found for the tunnel test');
    return;
  }
  const home = fs.mkdtempSync(path.join(pluginDir, '.test-tmp-tunnel-'));
  const pidFile = path.join(home, 'dummy-tunnel.pid');
  const pidFile2 = path.join(home, 'dummy-tunnel2.pid');
  const dummy = path.join(home, process.platform === 'win32' ? 'dummy-tunnel.ps1' : 'dummy-tunnel.sh');
  const dummy2 = path.join(home, process.platform === 'win32' ? 'dummy-tunnel2.ps1' : 'dummy-tunnel2.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(dummy, [
      'param([int]$ParentPid = 0)',
      `Set-Content -LiteralPath '${pidFile.replace(/'/g, "''")}' -Value ("$PID|$ParentPid") -Encoding ascii`,
      'Start-Sleep -Seconds 120',
    ].join('\r\n'), 'utf8');
    fs.writeFileSync(dummy2, [
      'param([int]$ParentPid = 0)',
      `Set-Content -LiteralPath '${pidFile2.replace(/'/g, "''")}' -Value ("$PID|$ParentPid") -Encoding ascii`,
      'Start-Sleep -Seconds 120',
    ].join('\r\n'), 'utf8');
  } else {
    // $PPID is the Rust core; argv has "-ParentPid <core pid>".
    const script = (out) => [
      '#!/bin/bash',
      'parent=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in --ParentPid|-ParentPid) shift; parent="$1" ;; -ParentPid=*) parent="${1#*=}" ;; esac',
      '  shift',
      'done',
      `echo "$$|$parent" > '${out.replace(/'/g, "'\\''")}'`,
      'exec sleep 120',
    ].join('\n') + '\n';
    fs.writeFileSync(dummy, script(pidFile), { mode: 0o755 });
    fs.writeFileSync(dummy2, script(pidFile2), { mode: 0o755 });
    fs.chmodSync(dummy, 0o755);
    fs.chmodSync(dummy2, 0o755);
  }
  writeInBase(baseDir(home), 'config.json', {
    version: 1,
    config: {
      enabled: true,
      port: 0,
      bind: ['127.0.0.1'],
      accessCodeEnabled: false,
      pairTtlMinutes: 5,
      deviceMaxAgeDays: 30,
      logLevel: 'silent',
      publicBaseUrls: [],
      // Deliberately use the legacy hk-prefixed keys here: existing config
      // files from older versions must keep working. On Unix pwsh is empty so
      // the scripts run directly via their shebang/interpreter.
      hkTunnelScript: dummy,
      hkTunnelPwsh: pwsh,
      tunnels: [{ name: 'cloudflare', script: dummy2, pwsh }],
    },
  });
  const child = spawn(bin, [], {
    cwd: pluginDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_REMOTE_UPSTREAM: 'http://127.0.0.1:9',
      DSH_REMOTE_TICKET_URL: '',
      DSH_REMOTE_TICKET_SECRET: '',
      DSH_REMOTE_ADMIN_SECRET: 'tunnel-test-admin',
      DSH_REMOTE_PARENT_PID: String(process.pid),
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  let tunnelPid = 0;
  let tunnelPid2 = 0;
  let statusAdminPort = 0;
  try {
    const ready = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`core not ready:\n${stderr}`)), 15000);
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (out.includes('\n')) {
          clearTimeout(timer);
          try {
            const line = JSON.parse(out.slice(0, out.indexOf('\n')));
            if (!line.ready) reject(new Error('bad ready line'));
            else resolve(line);
          } catch (err) { reject(err); }
        }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`core exited ${code}:\n${stderr}`)); });
    });
    statusAdminPort = Number(ready.adminPort) || 0;
    assert.ok(statusAdminPort > 0, 'ready line should include adminPort');
    let raw = '';
    let raw2 = '';
    for (let i = 0; i < 100 && !(raw && raw2); i++) {
      await delay(100);
      if (!raw && fs.existsSync(pidFile)) raw = fs.readFileSync(pidFile, 'utf8').trim();
      if (!raw2 && fs.existsSync(pidFile2)) raw2 = fs.readFileSync(pidFile2, 'utf8').trim();
    }
    assert.ok(raw, `primary tunnel supervisor should be spawned. core stderr:\n${stderr}`);
    assert.ok(raw2, `additional tunnel supervisor should be spawned. core stderr:\n${stderr}`);
    const [pidPart, parentPart] = raw.split('|');
    tunnelPid = Number(pidPart);
    tunnelPid2 = Number(raw2.split('|')[0]);
    assert.ok(tunnelPid > 0);
    assert.ok(tunnelPid2 > 0);
    assert.equal(Number(parentPart), child.pid, 'tunnel supervisor must watch the Rust core process');
    assert.equal(Number(raw2.split('|')[1]), child.pid, 'additional tunnel supervisor must watch the Rust core process');
    assert.equal(child.exitCode, null);
    // Admin status exposes every tunnel channel with its name and pid.
    const statusRes = await rawRequest(statusAdminPort, {
      path: '/status',
      headers: { 'x-dsh-core-secret': 'tunnel-test-admin' },
    });
    assert.equal(statusRes.status, 200);
    const tunnelStatus = JSON.parse(statusRes.body);
    assert.equal(tunnelStatus.tunnels.length, 2);
    assert.deepEqual(tunnelStatus.tunnels.map((entry) => entry.name), ['primary', 'cloudflare']);
    assert.equal(tunnelStatus.tunnels[0].active, true);
    assert.equal(tunnelStatus.tunnels[1].active, true);
    assert.equal(tunnelStatus.tunnel.name, 'primary');
    // Killing the core tree must also remove every tunnel supervisor child.
    // Windows: taskkill /T walks the tree. Unix: the core gets SIGTERM, runs
    // its signal handler (kill_now on every tunnel group) and exits.
    killCoreTree(child);
    let alive = true;
    let alive2 = true;
    for (let i = 0; i < 80 && (alive || alive2); i++) {
      await delay(100);
      if (alive) { try { process.kill(tunnelPid, 0); alive = true; } catch { alive = false; } }
      if (alive2) { try { process.kill(tunnelPid2, 0); alive2 = true; } catch { alive2 = false; } }
    }
    assert.equal(alive, false, 'primary tunnel supervisor should die with the core tree');
    assert.equal(alive2, false, 'additional tunnel supervisor should die with the core tree');
  } finally {
    if (process.env.DSH_SMOKE_DEBUG) console.error('TUNNEL TEST STDERR:\n' + stderr);
    killCoreTree(child);
    for (const pid of [tunnelPid, tunnelPid2]) {
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else process.kill(pid, 'SIGKILL');
        } catch { /* ignore */ }
      }
    }
    await delay(150);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
