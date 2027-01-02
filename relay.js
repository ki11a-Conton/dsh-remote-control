/**
 * dsh-remote-control — thin DSH host wrapper for the Rust core.
 *
 * The Rust core (bin/dsh-remote-core.exe) listens on the LAN/Tailscale port,
 * authenticates remote devices, proxies HTTP/WebSocket to DSH and manages the
 * optional tunnel supervisor. This file only bridges the two DSH-only pieces
 * the core cannot own:
 *   1. ticketProvider: an authenticated DSH entry URL, obtained through
 *      connection.authenticatedUrl(origin) on older DSH builds or through the
 *      webserver/entry-url event on newer ones. It is exposed to the core via
 *      a short-lived loopback HTTP callback protected by a secret.
 *   2. host routes registered on the DSH loopback web server: /status, /admin,
 *      /refresh, /revoke, /device-panel, /keep-awake, /doctor,
 *      /__remote_ui__/dirs and the authenticated config routes (/config,
 *      /config/apply, /access-code). Status responses get QR SVGs added here
 *      (qrcode).
 *   3. core process controller: start/stop/restart the core serially with
 *      generation guards, and roll back opaque config bytes if a restart with
 *      newly written settings fails.
 *
 * Version tolerance: the plugin deliberately declares no engines.dsh range,
 * requires only the webServer service and looks up every other service
 * lazily. Legacy host routes ask for anonymous admission; old DSH ignores the
 * extra field, new DSH otherwise defaults routes to authenticated-only. Config
 * routes declare auth 'required' and repeat origin/Host/CSRF checks in the
 * handler so older DSH builds without route admission still stay protected.
 *
 * Lifecycle: the core is a child of the DSH process. On plugin dispose it is
 * killed together with its process tree (tunnel supervisor + ssh); the core
 * also watches this process id and closes the tunnel if DSH dies abruptly.
 */

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { adminPageHtml } from './lib/pages.js';
import { DirError, listDirectories } from './lib/dirs.js';

// Host routes meant for remote browsers. Kept outside NS because the
// Rust core owns /__remote_control__/* on its listener and answers
// unknown subpaths there with 404; anything else is proxied to DSH, where the
// host routes below live.
const REMOTE_UI_NS = '/__remote_ui__';

export const name = 'remote-control';
// webServer is the only unavoidable dependency (every host feature is served
// through it). connection is resolved lazily: DSH 0.3 no longer exposes
// authenticatedUrl there, and a future release may remove or rename it.
export const inject = ['webServer'];
export const VERSION = '3.7.8';

const NS = '/__remote_control__';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 16 * 1024;
const CONFIG_MAX_BODY_BYTES = 32 * 1024;
const QR_OPTIONS = { type: 'svg', margin: 1, width: 224, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } };
const CORE_READY_TIMEOUT_MS = 15000;
const RESTART_WAIT_TIMEOUT_MS = 10000;
// Core supervision: an unexpected exit is rebuilt with exponential backoff and
// a hard attempt budget, so a broken install cannot spin forever.
const CORE_RESTART_BASE_MS = 1000;
const CORE_RESTART_MAX_MS = 30000;
const CORE_RESTART_MAX_ATTEMPTS = 5;
// A core that stayed up this long counts as healthy again and resets the budget,
// so unrelated crashes never accumulate toward the limit.
const CORE_RESTART_STABLE_MS = 60000;
const CORE_STDERR_TAIL_LINES = 20;
const CORE_STDERR_REPORT_LINES = 5;
const TIMEOUT = Symbol('timeout');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Rebuild policy override. Kept out of the config file because it is a host
// detail: tests set it to make a recovery deterministic, and 0 disables it.
function envNumber(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

function sha256Revision(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// UTC, matching the core's stamps so every file in one `backups/` directory
// sorts and reads consistently whatever the host timezone is.
function formatStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function waitWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(TIMEOUT), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(finish, () => finish(false));
  });
}

function resolveDshHome() {
  const fromEnv = String(process.env.DSH_HOME ?? '').trim();
  return fromEnv || path.join(os.homedir(), '.dsh');
}

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(html);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('body-too-large'), { code: 'body-too-large' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}


// One reachability probe for the diagnostics route. TLS verification is off on
// purpose: the question is whether the tunnel reaches this DSH, not whether a
// self-signed certificate would pass. The remote browser still validates normally.
function probeUrl(target, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (value) => resolve({ ms: Date.now() - started, ...value });
    let parsed;
    try { parsed = new URL(target); } catch { finish({ status: 0, error: 'bad-url' }); return; }
    const secure = parsed.protocol === 'https:';
    const mod = secure ? https : http;
    let req;
    try {
      req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (secure ? 443 : 80),
        path: parsed.pathname || '/',
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        // Some public entries resolve to IPv6 first; race both families so a
        // broken IPv6 path does not look like a dead tunnel.
        autoSelectFamily: true,
        headers: { 'user-agent': 'dsh-remote-control-doctor', accept: '*/*', connection: 'close' },
      }, (res) => { res.resume(); finish({ status: res.statusCode || 0, error: '' }); });
    } catch (err) {
      finish({ status: 0, error: String(err?.code || err?.message || err) });
      return;
    }
    req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch { /* ignore */ } });
    req.on('error', (err) => finish({ status: 0, error: String(err?.code || err?.message || err) }));
    req.end();
  });
}

// A short, human answer to "why can't my device connect": every check reports
// ok / warn / fail / info plus what to do next. Public entries are probed end
// to end, so a live supervisor process no longer looks like a working tunnel.
// When the core reports running === false, only `remote.stopped` is emitted:
// every other probe would be meaningless (and misleading) while it is down.
//
// Language-neutral on purpose: each item carries a stable `code` and the
// probe's own params (numbers, addresses, error codes). The browser turns
// that into zh/en text through its single dictionary, so the two clients and
// every future locale share one source of truth and no Chinese leaks into an
// English UI.
async function runDoctor(status) {
  const items = [];
  const add = (id, code, state, params) => items.push({ id, code, status: state, params: params || {} });

  // `running === false` is the only stopped signal: an older core may omit the
  // field, in which case keep running the remaining checks.
  if (status.running === false) {
    add('remote', 'remote.stopped', 'fail');
    return {
      ok: false,
      checkedAt: new Date().toISOString(),
      version: status.version || '',
      items,
    };
  }

  const upstream = status.upstream || '';
  if (!upstream) {
    add('upstream', 'upstream.missing', 'fail');
  } else {
    const up = await probeUrl(upstream, 4000);
    if (up.status > 0 && up.status < 500 && up.status !== 404) add('upstream', 'upstream.ok', 'ok', { status: up.status, ms: up.ms });
    else if (up.status > 0) add('upstream', 'upstream.http', 'fail', { status: up.status, ms: up.ms });
    else add('upstream', 'upstream.fail', 'fail', { target: upstream, error: up.error });
  }

  const lan = (status.addresses || []).find((a) => a.kind === 'lan' && a.address);
  if (!lan) {
    add('lan', 'lan.missing', 'warn');
  } else {
    const target = 'http://' + lan.address + ':' + status.port + '/';
    const probe = await probeUrl(target, 3000);
    if (probe.status === 200) add('lan', 'lan.ok', 'ok', { target, ms: probe.ms });
    else if (probe.status > 0) add('lan', 'lan.http', 'warn', { target, status: probe.status });
    else add('lan', 'lan.fail', 'fail', { target, error: probe.error });
  }

  const devices = Array.isArray(status.devices) ? status.devices.length : 0;
  if (devices > 0) {
    add('pairing', 'pairing.ok', 'ok', {
      count: devices,
      accessCode: !!status.accessCodeEnabled,
      // Older cores don't report usability; fall back to the on/off flag so an
      // outdated kernel doesn't turn a healthy pairing into a false alarm.
      accessCodeUsable: status.accessCodeUsable !== undefined ? !!status.accessCodeUsable : !!status.accessCodeEnabled,
    });
  } else add('pairing', 'pairing.empty', 'info');

  const tunnels = Array.isArray(status.tunnels) ? status.tunnels : [];
  for (const tunnel of tunnels) {
    const name = tunnel.name || 'tunnel';
    if (tunnel.configured === false) continue;
    if (tunnel.active) add('tunnel-' + name, 'tunnel.ok', 'ok', { name });
    else add('tunnel-' + name, 'tunnel.stopped', 'warn', { name, error: tunnel.lastError || '' });
  }

  const publics = (status.addresses || []).filter((a) => a.kind === 'public' && a.address);
  if (publics.length === 0) {
    add('public', 'public.missing', 'info');
  }
  await Promise.all(publics.map(async (entry) => {
    const host = entry.address;
    const label = entry.label || host;
    let origin;
    try { origin = new URL(entry.url || ('https://' + host + '/')).origin; } catch { origin = 'https://' + host; }
    const res = await probeUrl(origin + '/', 15000);
    if (res.status === 0) {
      const timeout = /timeout|ETIMEDOUT/i.test(res.error);
      if (timeout) add('public-' + host, 'public.timeout', 'warn', { label, address: host, target: origin, ms: res.ms });
      else add('public-' + host, 'public.fail', 'fail', { label, address: host, target: origin, error: res.error });
    } else if ((res.status >= 200 && res.status < 400) || res.status === 401 || res.status === 403) {
      add('public-' + host, 'public.ok', 'ok', { label, address: host, status: res.status, ms: res.ms });
    } else {
      add('public-' + host, 'public.http', 'warn', { label, address: host, target: origin, status: res.status, ms: res.ms });
    }
  }));

  const awake = status.keepAwake;
  if (awake && awake.supported && awake.enabled && !awake.active) {
    add('keepawake', 'awake.inactive', 'warn');
  }

  return {
    ok: items.every((item) => item.status !== 'fail'),
    checkedAt: new Date().toISOString(),
    version: status.version || '',
    items,
  };
}

function resolveCorePath() {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
  const candidates = [
    process.env.DSH_REMOTE_CORE,
    ...(process.platform === 'win32'
      ? [path.join(__dirname, 'bin', 'dsh-remote-core.exe'),
         path.join(__dirname, 'core', 'target', 'release', 'dsh-remote-core.exe'),
         path.join(__dirname, 'core', 'target', 'debug', 'dsh-remote-core.exe')]
      : [path.join(__dirname, 'bin', `dsh-remote-core-${process.platform}-${arch}`),
         path.join(__dirname, 'bin', 'dsh-remote-core'),
         path.join(__dirname, 'core', 'target', 'release', 'dsh-remote-core'),
         path.join(__dirname, 'core', 'target', 'debug', 'dsh-remote-core')]),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return '';
}

function parseTokenFromUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return new URL(value, 'http://dsh.invalid').searchParams.get('token') || '';
  } catch {
    return '';
  }
}

/**
 * Cordis host plugin entry.
 *
 * Only `webServer` is injected: every other service is looked up defensively
 * because names and shapes change between DSH releases. A missing optional
 * service must never prevent the plugin (and DSH) from starting.
 */
export function apply(ctx, rawConfig) {
  function readService(serviceName) {
    try {
      const direct = ctx[serviceName];
      if (direct) return direct;
    } catch {
      /* reading a non-injected service throws on newer Cordis */
    }
    try {
      return typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
    } catch {
      return undefined;
    }
  }

  const webServer = (() => {
    try { return ctx.webServer; } catch { /* fall through */ }
    return readService('webServer');
  })();
  if (!webServer || typeof webServer.getOrigin !== 'function') {
    throw new Error('remote-control: webServer service is unavailable');
  }
  let origin;
  try {
    origin = webServer.getOrigin();
  } catch (err) {
    const port = webServer.port;
    if (!port) throw new Error(`remote-control: webServer origin unavailable: ${err?.message ?? err}`);
    origin = `${webServer.protocol || 'http:'}//127.0.0.1:${port}`;
  }

  const logger = {};
  for (const level of ['error', 'warn', 'info', 'debug']) {
    logger[level] = (...args) => {
      try { ctx.logger?.[level]?.(...args); } catch { /* ignore */ }
    };
  }
  const dshHome = resolveDshHome();
  const ticketSecret = randomBytes(32).toString('hex');
  const adminSecret = randomBytes(32).toString('hex');
  const restartMaxAttempts = envNumber('DSH_REMOTE_CORE_RESTART_ATTEMPTS', CORE_RESTART_MAX_ATTEMPTS, 0);
  const restartBaseMs = envNumber('DSH_REMOTE_CORE_RESTART_BASE_MS', CORE_RESTART_BASE_MS, 20);
  const restartStableMs = envNumber('DSH_REMOTE_CORE_RESTART_STABLE_MS', CORE_RESTART_STABLE_MS, 20);

  let expectedProto = 'http:';
  let expectedDshPort = 80;
  try {
    const parsedOrigin = new URL(origin);
    expectedProto = parsedOrigin.protocol === 'https:' ? 'https:' : 'http:';
    const defaultPort = expectedProto === 'https:' ? 443 : 80;
    expectedDshPort = Number(webServer.port || parsedOrigin.port || defaultPort);
  } catch { /* origin fallback above is already a well-formed origin */ }

  let core = null;
  let coreInfo = null;
  let coreError = '';
  let adminPort = 0;
  let disposed = false;
  let coreFailed = false;
  let generation = 0;
  let ready = null;
  let restarting = false;
  let restartWait = null;
  let configRecovering = false;
  let recoveryWait = null;
  let recoveryDone = null;
  let lifecycleQueue = Promise.resolve();
  let cancelPendingStart = null;
  let lastFailureReason = '';
  let ticketUrl = '';
  let eventTicketUrl = '';
  let disposeEntryUrl = null;
  let qrLib = null;
  const qrCache = new Map();
  const hostDisposers = [];
  let ticketReadyResolve = null;
  // Core supervision state. `coreRestartPending` spans the whole rebuild (the
  // backoff wait plus the start attempt) so handlers see a restart instead of a
  // dead core.
  let coreRestartAttempts = 0;
  let coreRestartTimer = null;
  let coreStableTimer = null;
  let coreRestartAt = 0;
  let coreRestartPending = false;
  let coreRestartWait = null;
  let coreRestartDone = null;
  let coreRestartExhausted = false;
  let coreRestartDeferred = false;
  let coreRestarts = 0;
  let coreReadyAt = 0;
  let lastCoreExit = null;
  const coreStderrTail = [];

  // Config API state. Node only holds opaque bytes here for rollback; it never
  // parses, merges or constructs configuration JSON.
  let configFilePath = '';
  let configDisplayPath = '';
  // The base's `backups/`, as the core reported it: derived copies belong there
  // even when the config in effect is still the old home file.
  let backupsDir = '';
  let lastAppliedBytes = null;
  let lastAppliedRevision = '';
  let observedActiveRevision = '';
  let cacheEstablished = false;
  let configOpActive = false;
  let refreshChain = Promise.resolve();
  let writeLockHeld = false;
  const writeLockWaiters = [];

  // DSH 0.3+ publishes authenticated entry URLs through this event; older
  // builds never emit it and keep using connection.authenticatedUrl below.
  try {
    if (typeof ctx.on === 'function') {
      disposeEntryUrl = ctx.on('webserver/entry-url', (baseUrl, entries) => {
        const scan = () => {
          let found = '';
          if (Array.isArray(entries)) {
            for (const entry of entries) {
              const url = typeof entry === 'string' ? entry : entry?.url;
              if (parseTokenFromUrl(url)) { found = url; break; }
            }
          }
          if (!found && parseTokenFromUrl(baseUrl)) found = baseUrl;
          if (found) eventTicketUrl = found;
        };
        try { scan(); } catch { /* ignore malformed payloads */ }
        if (!eventTicketUrl) {
          // Auth-token's own listener may be registered after ours; observe the
          // final entries array once every listener has run.
          const timer = setTimeout(() => { try { scan(); } catch { /* ignore */ } }, 0);
          if (typeof timer.unref === 'function') timer.unref();
        }
      }, { global: true });
    }
  } catch (err) {
    logger.debug?.(`webserver/entry-url listener unavailable: ${err?.message ?? err}`);
  }

  /** Resolve the authenticated entry URL supported by the running DSH build. */
  function resolveTicketUrlNow() {
    const conn = readService('connection');
    if (conn && typeof conn.authenticatedUrl === 'function') {
      try {
        const url = conn.authenticatedUrl(origin);
        if (parseTokenFromUrl(url)) return url;
      } catch (err) {
        logger.debug?.(`connection.authenticatedUrl failed: ${err?.message ?? err}`);
      }
    }
    return eventTicketUrl;
  }

  async function resolveTicketUrl() {
    // Stay below the core's 3 s ticket-callback read timeout so a slow first
    // navigation still gets a clean JSON answer instead of a dead socket.
    const deadline = Date.now() + 1800;
    for (;;) {
      const url = resolveTicketUrlNow();
      if (url) return url;
      if (disposed || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const conn = readService('connection');
    if (conn && typeof conn.authenticatedUrl === 'function') {
      throw new Error('connection.authenticatedUrl returned no token');
    }
    throw new Error('this DSH build exposes neither connection.authenticatedUrl nor a webserver/entry-url ticket');
  }

  const ticketServer = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/ticket') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not-found"}');
      return;
    }
    if (String(req.headers['x-dsh-core-secret'] ?? '') !== ticketSecret) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end('{"error":"forbidden"}');
      return;
    }
    (async () => {
      let status = 200;
      let payload;
      try {
        const authenticated = await resolveTicketUrl();
        payload = JSON.stringify({ url: authenticated });
      } catch (err) {
        logger.warn(`ticket provider failed: ${err?.message ?? err}`);
        status = 500;
        payload = JSON.stringify({ error: String(err?.message ?? err) });
      }
      if (res.writableEnded || res.destroyed) return;
      try {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
        res.end(payload);
      } catch { /* caller already closed the loopback socket */ }
    })();
  });

  async function loadQr() {
    if (qrLib) return qrLib;
    const require = createRequire(import.meta.url);
    qrLib = require('qrcode');
    return qrLib;
  }

  async function withQr(status) {
    if (!status || typeof status !== 'object') return status;
    let qr = null;
    try { qr = await loadQr(); } catch (err) { status.qrDiagnostic = `二维码模块不可用：${err?.message ?? err}`; }
    const addresses = Array.isArray(status.addresses) ? status.addresses : [];
    status.addresses = await Promise.all(addresses.map(async (a) => {
      let svg = a.qrSvg ?? null;
      if (!svg && qr && a.url) {
        svg = qrCache.get(a.url) ?? null;
        if (!svg) {
          try {
            svg = await qr.toString(a.url, QR_OPTIONS);
            if (qrCache.size > 32) qrCache.clear();
            qrCache.set(a.url, svg);
          } catch (err) {
            logger.warn(`QR generation failed: ${err?.message ?? err}`);
            status.qrDiagnostic = `二维码生成失败：${err?.message ?? err}`;
            svg = null;
          }
        }
      }
      return { ...a, qrSvg: svg };
    }));
    status.adminPath = `${NS}/admin`;
    return status;
  }

  // ---------------------------------------------------------------------------
  // Core process controller
  // ---------------------------------------------------------------------------

  function coreFailure(code, message, extra) {
    const err = new Error(message);
    err.code = code;
    if (extra) Object.assign(err, extra);
    return err;
  }

  function coreUnavailableError() {
    return coreFailure('core-unavailable', coreError || 'Rust core is not available');
  }

  function coreRestartingError(retryAfterMs = 1000) {
    return coreFailure('core-restarting', '远程服务正在重启以应用配置', { retryAfterMs });
  }

  // A JS file in DSH_REMOTE_CORE is an integration-test mock core; run it with
  // the current Node executable. Shipped cores are native binaries.
  function coreSpawnSpec(corePath) {
    return /\.(?:c|m)?js$/i.test(corePath)
      ? { command: process.execPath, args: [corePath] }
      : { command: corePath, args: [] };
  }

  function waitForChildExit(child, ms) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), ms);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', () => finish(true));
    });
  }

  function killChildTree(child, graceMs = 5000) {
    if (!child || !child.pid) return Promise.resolve();
    const pid = child.pid;
    if (process.platform === 'win32') {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, graceMs);
        if (typeof timer.unref === 'function') timer.unref();
        let killer;
        try {
          killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          waitForChildExit(child, 500).then(finish);
          return;
        }
        killer.once('error', () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
        killer.once('close', () => { waitForChildExit(child, 300).then(finish); });
      });
    }
    // Unix: signal the process group first, then the process itself.
    try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    return waitForChildExit(child, Math.min(2000, graceMs)).then((exited) => {
      if (exited) return;
      try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      return waitForChildExit(child, Math.max(0, graceMs - 2000));
    });
  }

  function spawnCoreChild(corePath, gen) {
    return new Promise((resolve) => {
      let settled = false;
      let readySeen = false;
      let timer = null;
      let child;
      let outBuf = '';
      const settle = (ok) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cancelPendingStart = null;
        resolve(ok);
      };
      // A copied plugin loses the executable bit surprisingly often (unzip,
      // Windows tooling); the bundled Linux core is spawned directly.
      if (process.platform !== 'win32') {
        try { fs.chmodSync(corePath, 0o755); } catch { /* best effort */ }
      }
      try {
        const spec = coreSpawnSpec(corePath);
        child = spawn(spec.command, spec.args, {
          windowsHide: true,
          // Unix: own process group so stopCore can signal the whole tree.
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_REMOTE_UPSTREAM: origin,
            DSH_REMOTE_TICKET_URL: ticketUrl,
            DSH_REMOTE_TICKET_SECRET: ticketSecret,
            DSH_REMOTE_ADMIN_SECRET: adminSecret,
            DSH_REMOTE_PARENT_PID: String(process.pid),
            // Writable fallback for state when the DSH home is read-only for
            // the core process (sandboxed launches); core appends .runtime.
            DSH_REMOTE_DATA_DIR: __dirname,
          },
        });
      } catch (err) {
        coreError = `Rust 内核启动失败：${err?.message ?? err}`;
        lastFailureReason = 'spawn';
        coreFailed = true;
        settle(false);
        return;
      }
      core = child;
      cancelPendingStart = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        cancelPendingStart = null;
        resolve(false);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (gen !== generation) return;
        outBuf += chunk;
        let index;
        while ((index = outBuf.indexOf('\n')) >= 0) {
          const line = outBuf.slice(0, index).trim();
          outBuf = outBuf.slice(index + 1);
          if (!line) continue;
          if (!settled) {
            try {
              const info = JSON.parse(line);
              if (info && info.ready) {
                const port = Number(info.adminPort) || 0;
                if (port > 0) {
                  adminPort = port;
                  coreInfo = info;
                  coreError = '';
                  lastFailureReason = '';
                  readySeen = true;
                  coreFailed = false;
                  settle(true);
                } else {
                  coreError = 'Rust 内核没有报告管理端口';
                  lastFailureReason = 'exit';
                  coreFailed = true;
                  settle(false);
                }
                return;
              }
            } catch { /* not the ready line */ }
          }
          logger.info?.(`rust-core: ${line}`);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (gen !== generation) return;
        for (const line of String(chunk).split(/\r?\n/)) {
          if (!line.trim()) continue;
          rememberCoreStderr(line.trim());
          logger.debug?.(`rust-core: ${line.trim()}`);
        }
      });
      child.on('error', (err) => {
        if (gen !== generation) return;
        coreError = `Rust 内核启动失败：${err?.message ?? err}`;
        lastFailureReason = 'spawn';
        coreFailed = true;
        if (!settled) settle(false);
        else if (core === child) { core = null; adminPort = 0; }
        disarmCoreStableReset();
        if (readySeen && !disposed) scheduleCoreRestart('error', coreUptimeMs());
      });
      child.on('exit', (code, signal) => {
        if (gen !== generation) return;
        if (core === child) { core = null; adminPort = 0; coreInfo = null; }
        disarmCoreStableReset();
        // Measure the stability window before clearing it: the rebuild decision
        // must not depend on state this handler just reset.
        const uptimeMs = coreUptimeMs();
        coreReadyAt = 0;
        qrCache.clear();
        if (!readySeen) {
          if (!settled) {
            coreError = `Rust 内核提前退出 (code=${code}, signal=${signal})`;
            lastFailureReason = 'exit';
            coreFailed = true;
            settle(false);
          }
          if (!disposed) {
            // A core that dies before ready has no ready line, but its exit is
            // still the last thing we know about it.
            rememberCoreExit(code, signal);
          }
          return;
        }
        if (!disposed) {
          // Snapshot the tail with the exit: the next generation clears the
          // buffer, and the reason is what /status must be able to answer.
          rememberCoreExit(code, signal);
          coreError = `Rust 内核已退出 (code=${code}, signal=${signal})`;
          lastFailureReason = 'exit';
          coreFailed = true;
          logger.warn(`${coreError}${coreStderrTailText()}`);
          scheduleCoreRestart('exit', uptimeMs);
        }
      });
      timer = setTimeout(() => {
        if (settled || gen !== generation) return;
        settled = true;
        cancelPendingStart = null;
        coreError = 'Rust 内核启动超时';
        lastFailureReason = 'timeout';
        coreFailed = true;
        // Kill the timed-out child before resolving so a rollback start never
        // races an orphaned process for the configured port.
        killChildTree(child).then(() => resolve(false));
      }, CORE_READY_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  // Remember a bounded slice of core stderr so a crash keeps its reason even
  // when verbose logging is off; the tail is flushed at warn level on an exit.
  function rememberCoreStderr(line) {
    // The tail is served through /status and the exit log, so strip anything a
    // core message might echo from a startup ticket URL.
    coreStderrTail.push(line.replace(/(token=)[^\s&"']+/gi, '$1<redacted>'));
    while (coreStderrTail.length > CORE_STDERR_TAIL_LINES) coreStderrTail.shift();
  }

  function coreStderrTailText() {
    return coreStderrTail.length ? `\n${coreStderrTail.join('\n')}` : '';
  }

  function coreUptimeMs() {
    return coreReadyAt > 0 ? Date.now() - coreReadyAt : 0;
  }

  // A core that stays up for the stability window earns a fresh budget, and the
  // counters are reset when that happens rather than at the next crash, so
  // /status never reports a recovery that is already over.
  function armCoreStableReset() {
    disarmCoreStableReset();
    coreStableTimer = setTimeout(() => {
      coreStableTimer = null;
      coreRestartAttempts = 0;
      coreRestartExhausted = false;
    }, restartStableMs);
    if (typeof coreStableTimer.unref === 'function') coreStableTimer.unref();
  }

  function disarmCoreStableReset() {
    if (!coreStableTimer) return;
    clearTimeout(coreStableTimer);
    coreStableTimer = null;
  }

  function rememberCoreExit(code, signal) {
    lastCoreExit = {
      code: code ?? null,
      signal: signal ?? null,
      at: new Date().toISOString(),
      stderr: coreStderrTail.slice(-CORE_STDERR_REPORT_LINES),
    };
  }

  function coreRestartInFlight() {
    return restarting || configRecovering || coreRestartPending;
  }

  function coreRestartBarrier() {
    if (restarting) return restartWait;
    return coreRestartPending ? coreRestartWait : recoveryWait;
  }

  function finishCoreRestart(ok) {
    coreRestartPending = false;
    coreRestartAt = 0;
    coreRestartWait = null;
    const done = coreRestartDone;
    coreRestartDone = null;
    if (done) {
      try { done(ok); } catch { /* ignore */ }
    }
  }

  function coreRestartDelay() {
    return Math.min(restartBaseMs * 2 ** coreRestartAttempts, CORE_RESTART_MAX_MS);
  }

  function coreSupervisorView() {
    return {
      restarts: coreRestarts,
      attempts: coreRestartAttempts,
      recovering: coreRestartPending,
      nextRestartInMs: coreRestartAt ? Math.max(0, coreRestartAt - Date.now()) : 0,
      exhausted: coreRestartExhausted,
      lastExit: lastCoreExit,
      lastStderr: coreStderrTail.slice(-CORE_STDERR_REPORT_LINES),
    };
  }

  // Re-evaluate a deferred rebuild once a config transaction finishes.
  function maybeScheduleCoreRestart() {
    if (!coreRestartDeferred) return;
    if (disposed || coreRestartPending || restarting || configRecovering || configOpActive) return;
    coreRestartDeferred = false;
    if (core !== null && core.exitCode === null && adminPort > 0) return;
    scheduleCoreRestart(lastFailureReason || 'exit');
  }

  function runScheduledRestart(scheduledGen) {
    return enqueueLifecycle(() => {
      if (disposed || scheduledGen !== generation) return Promise.resolve({ ok: false, cancelled: true });
      // doStartCore bumps the generation itself, so the attempt has to report
      // its own outcome instead of re-comparing the generation it was queued
      // with; otherwise a single failed attempt would end the retry chain.
      return doStartCore().then((ok) => ({ ok, cancelled: disposed }), () => ({ ok: false, cancelled: disposed }));
    });
  }

  // Schedule exactly one rebuild. The captured generation cancels it as soon as
  // an intentional lifecycle (dispose, config restart, manual stop) moves on, so
  // recovery never fights a deliberate stop and needs no extra flag.
  function scheduleCoreRestart(reason, uptimeMs = 0) {
    if (disposed || coreRestartTimer || coreRestartPending) return;
    // 0 disables automatic recovery; a disabled policy must not look exhausted.
    if (restartMaxAttempts === 0) return;
    // A config transaction owns its own retry and rollback semantics; racing it
    // would rebuild from a configuration the transaction is still rejecting. The
    // request is only deferred, never dropped, so the transaction cannot swallow
    // the rebuild and leave the core dead.
    if (configRecovering || configOpActive) {
      coreRestartDeferred = true;
      return;
    }
    // Backstop only: the stability timer normally clears the counters first, and
    // it stays inert when a dead core keeps the budget spent.
    if (uptimeMs >= restartStableMs) {
      coreRestartAttempts = 0;
      coreRestartExhausted = false;
    }
    if (coreRestartAttempts >= restartMaxAttempts) {
      coreRestartExhausted = true;
      logger.warn(`rust-core restart budget exhausted after ${coreRestartAttempts} attempts (${reason})`);
      return;
    }
    const delayMs = coreRestartDelay();
    coreRestartAttempts += 1;
    coreRestartPending = true;
    coreRestartWait = new Promise((resolve) => { coreRestartDone = resolve; });
    coreRestartAt = Date.now() + delayMs;
    const scheduledGen = generation;
    logger.warn(`rust-core restart ${coreRestartAttempts}/${restartMaxAttempts} in ${delayMs}ms (${reason})`);
    coreRestartTimer = setTimeout(() => {
      coreRestartTimer = null;
      const genAtStart = generation;
      runScheduledRestart(scheduledGen).then((result) => {
        // The generation only advances when the attempt really spawned; the
        // idempotent early return must not count as a rebuild.
        if (result.ok && generation !== genAtStart) {
          coreRestarts += 1;
          coreRestartExhausted = false;
        }
        finishCoreRestart(!!result.ok);
        // A core can reach ready and die again while the barrier is still up, so
        // the completion path judges the outcome by the live process, not by the
        // start result, and otherwise the retry chain would end silently.
        const alive = core !== null && core.exitCode === null && adminPort > 0;
        if (!alive && !result.cancelled && !disposed) scheduleCoreRestart(lastFailureReason || 'exit');
      }, () => finishCoreRestart(false));
    }, delayMs);
    if (typeof coreRestartTimer.unref === 'function') coreRestartTimer.unref();
  }

  function doStartCore() {
    if (disposed) return Promise.resolve(false);
    // Idempotent: a recovery attempt must never duplicate a live core.
    if (core && core.exitCode === null && adminPort > 0) return Promise.resolve(true);
    const gen = ++generation;
    coreError = '';
    coreInfo = null;
    adminPort = 0;
    lastFailureReason = '';
    coreFailed = false;
    qrCache.clear();
    // Each generation keeps its own stderr tail so an exit report never mixes
    // lines from a previous incarnation.
    coreStderrTail.length = 0;
    const started = startCoreAttempt(gen).then((ok) => {
      if (ok) {
        coreReadyAt = Date.now();
        armCoreStableReset();
        return true;
      }
      if (!disposed && !coreRestartPending && gen === generation) scheduleCoreRestart(lastFailureReason || 'start');
      return false;
    });
    // waitForCore must not pass before the rollback cache has been refreshed.
    ready = started;
    return started;
  }

  async function startCoreAttempt(gen) {
    if (!ticketUrl) await ticketReady;
    if (disposed || gen !== generation) return false;
    if (!ticketUrl) {
      coreFailed = true;
      if (!coreError) coreError = 'ticket callback URL 尚未就绪';
      return false;
    }
    const corePath = resolveCorePath();
    if (!corePath) {
      coreError = 'Rust 内核二进制不存在：请先在插件目录运行 scripts/build.ps1';
      lastFailureReason = 'spawn';
      coreFailed = true;
      return false;
    }
    const ok = await spawnCoreChild(corePath, gen);
    if (!ok || disposed || gen !== generation) return false;
    // The core emits ready after its startup transactions, so the bytes on
    // disk now match activeRevision and can be cached for rollback.
    qrCache.clear();
    await refreshLastApplied();
    if (disposed || gen !== generation) return false;
    if (adminPort <= 0) {
      coreFailed = true;
      return false;
    }
    return true;
  }

  async function doStopCore() {
    generation++;
    // An intentional stop cancels a queued rebuild right away: otherwise the
    // pending barrier keeps answering 503 core-restarting for up to the backoff
    // cap even though a healthy core is already serving.
    if (coreRestartTimer) {
      clearTimeout(coreRestartTimer);
      coreRestartTimer = null;
    }
    disarmCoreStableReset();
    finishCoreRestart(false);
    const child = core;
    core = null;
    adminPort = 0;
    coreInfo = null;
    ready = null;
    qrCache.clear();
    lastFailureReason = '';
    coreFailed = false;
    if (cancelPendingStart) {
      const cancel = cancelPendingStart;
      cancelPendingStart = null;
      try { cancel(); } catch { /* ignore */ }
    }
    if (!child) return;
    await killChildTree(child);
  }

  function enqueueLifecycle(task) {
    const p = lifecycleQueue.then(task, task);
    lifecycleQueue = p.then(() => undefined, () => undefined);
    return p;
  }

  function startCore() {
    return enqueueLifecycle(() => doStartCore());
  }

  function stopCore() {
    return enqueueLifecycle(() => doStopCore());
  }

  function restartCore() {
    return enqueueLifecycle(async () => {
      if (disposed) return false;
      restarting = true;
      let release = null;
      restartWait = new Promise((resolve) => { release = resolve; });
      let ok = false;
      try {
        await doStopCore();
        if (!disposed) ok = await doStartCore();
      } finally {
        restarting = false;
        restartWait = null;
        release(!!ok && adminPort > 0);
      }
      // An operator-driven restart clears the automatic budget: it is a fresh,
      // verified start rather than another crash-loop iteration.
      if (ok && adminPort > 0) {
        coreRestartAttempts = 0;
        coreRestartExhausted = false;
      }
      maybeScheduleCoreRestart();
      return !!ok && adminPort > 0;
    });
  }

  const ticketReady = new Promise((resolve) => {
    ticketReadyResolve = resolve;
    ticketServer.once('error', (err) => {
      coreError = `ticket callback 启动失败：${err?.message ?? err}`;
      resolve(false);
    });
    ticketServer.listen(0, '127.0.0.1', () => {
      const address = ticketServer.address();
      ticketUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/ticket`;
      resolve(true);
    });
  });
  void startCore();

  function coreRequest(method, requestPath, bodyText) {
    return new Promise((resolve, reject) => {
      const port = adminPort;
      if (!port) {
        reject(coreRestartInFlight() ? coreRestartingError() : coreUnavailableError());
        return;
      }
      const payload = bodyText ?? '';
      let req;
      try {
        req = http.request({
          host: '127.0.0.1',
          port,
          method,
          path: requestPath,
          headers: {
            'x-dsh-core-secret': adminSecret,
            ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode || 502, body: Buffer.concat(chunks).toString('utf8') }));
        });
      } catch {
        reject(coreRestartInFlight() ? coreRestartingError() : coreUnavailableError());
        return;
      }
      req.setTimeout(10000, () => req.destroy(coreFailure('core-unavailable', 'core admin timeout')));
      req.on('error', () => {
        reject(coreRestartInFlight() ? coreRestartingError() : coreUnavailableError());
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function coreJson(method, requestPath, bodyText) {
    const res = await coreRequest(method, requestPath, bodyText);
    if (res.status < 200 || res.status >= 300) {
      throw coreFailure('core-unavailable', `core ${method} ${requestPath} -> ${res.status}`);
    }
    return JSON.parse(res.body);
  }

  async function waitForCore(waitMs = RESTART_WAIT_TIMEOUT_MS) {
    // One absolute budget for the whole wait: a retry chain would otherwise hand
    // every barrier a fresh timeout and turn a 10s limit into tens of seconds.
    const deadline = Date.now() + waitMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    for (;;) {
      if (disposed) throw coreUnavailableError();
      if (coreRestartInFlight()) {
        const left = remaining();
        if (left <= 0) throw coreRestartingError();
        const wait = coreRestartBarrier();
        if (wait) {
          const outcome = await waitWithTimeout(wait, left);
          if (outcome === TIMEOUT) throw coreRestartingError();
        } else {
          await delay(Math.min(20, left));
        }
        continue;
      }
      const pending = ready;
      if (!pending) throw coreUnavailableError();
      let ok = false;
      try { ok = await pending; } catch { ok = false; }
      if (disposed) throw coreUnavailableError();
      if (coreRestartInFlight()) continue;
      if (!ok || !adminPort) throw coreUnavailableError();
      return;
    }
  }

  function guard(fn) {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err?.code === 'core-restarting') {
          if (!res.headersSent) {
            sendJson(res, 503, { error: 'core-restarting', message: '远程服务正在重启以应用配置', retryAfterMs: err.retryAfterMs || 1000, coreSupervisor: coreSupervisorView() }, { 'retry-after': '1' });
          } else {
            try { res.destroy(); } catch { /* ignore */ }
          }
          return;
        }
        logger.warn(`admin route failed: ${err?.stack ?? err}`);
        if (!res.headersSent) sendJson(res, 503, { error: 'rust-core-unavailable', message: String(err?.message ?? err), coreSupervisor: coreSupervisorView() });
        else { try { res.destroy(); } catch { /* ignore */ } }
      }
    };
  }

  function requirePost(fn) {
    return guard(async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method-not-allowed' }, { allow: 'POST' });
        return;
      }
      if (req.headers['x-dsh-remote-control'] !== '1') {
        sendJson(res, 403, { error: 'forbidden' });
        return;
      }
      await fn(req, res);
    });
  }

  // ---------------------------------------------------------------------------
  // Config API gate, opaque-byte cache and rollback
  // ---------------------------------------------------------------------------

  function httpError(status, code, message) {
    const err = new Error(message || code);
    err.status = status;
    err.code = code;
    return err;
  }

  function sendStructuredError(res, status, code, message, extra = {}, headers = {}) {
    const error = { code, message: message || code };
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) error[key] = value;
    }
    sendJson(res, status, { ok: false, error }, headers);
  }

  function loopbackPeer(req) {
    const addr = String(req.socket?.remoteAddress || '');
    if (!addr) return true;
    return addr === '::1' || /^127\./.test(addr) || /^::ffff:127\./.test(addr);
  }

  function checkHostHeader(req) {
    const raw = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    if (!raw) return null;
    let parsed;
    try { parsed = new URL(expectedProto + '//' + raw); } catch { return null; }
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = hostname === 'localhost'
      || hostname === '[::1]'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
    if (!isLoopback) return null;
    const defaultPort = expectedProto === 'https:' ? 443 : 80;
    const port = Number(parsed.port || defaultPort);
    if (!Number.isInteger(port) || port !== expectedDshPort) return null;
    return { authority: parsed.host.toLowerCase(), protocol: expectedProto };
  }

  function sameOriginHeader(originHeader, hostInfo) {
    if (typeof originHeader !== 'string' || !originHeader) return false;
    let parsed;
    try { parsed = new URL(originHeader); } catch { return false; }
    if (parsed.protocol !== hostInfo.protocol) return false;
    if (parsed.host.toLowerCase() !== hostInfo.authority) return false;
    return originHeader.toLowerCase() === (parsed.protocol + '//' + hostInfo.authority);
  }

  function runConfigGate(req, res, mode, allowHeader) {
    const expectedMethod = mode === 'read' ? 'GET' : 'POST';
    if (req.method !== expectedMethod) {
      sendStructuredError(res, 405, 'method-not-allowed', '方法不允许', {}, { allow: allowHeader });
      return false;
    }
    if (req.headers['x-dsh-remote-control'] !== '1') {
      sendStructuredError(res, 403, 'missing-csrf-header', '缺少必需请求头');
      return false;
    }
    if (!loopbackPeer(req)) {
      sendStructuredError(res, 403, 'forbidden-host', '仅允许从本机 DSH 页面修改配置');
      return false;
    }
    const hostInfo = checkHostHeader(req);
    if (!hostInfo) {
      sendStructuredError(res, 403, 'forbidden-host', '仅允许从本机 DSH 页面修改配置');
      return false;
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site && site !== 'same-origin') {
      sendStructuredError(res, 403, 'forbidden-origin', '跨站请求被拒绝');
      return false;
    }
    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      if (!sameOriginHeader(String(originHeader), hostInfo)) {
        sendStructuredError(res, 403, 'forbidden-origin', '跨站请求被拒绝');
        return false;
      }
    } else if (mode === 'write' && site !== 'same-origin') {
      // Same-origin browser POSTs carry Origin; non-browser same-origin tools
      // must at least declare Sec-Fetch-Site: same-origin.
      sendStructuredError(res, 403, 'forbidden-origin', '跨站请求被拒绝');
      return false;
    }
    if (mode === 'write') {
      const contentType = String(req.headers['content-type'] || '').trim();
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        sendStructuredError(res, 415, 'unsupported-media-type', '需要 application/json');
        return false;
      }
    }
    return true;
  }

  async function readJsonBody(req, limit) {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > limit) {
      try { req.resume(); } catch { /* ignore */ }
      throw httpError(413, 'payload-too-large', '请求体超过 32 KiB');
    }
    let buffer;
    try {
      buffer = await readBody(req, limit);
    } catch (err) {
      if (err?.code === 'body-too-large') throw httpError(413, 'payload-too-large', '请求体超过 32 KiB');
      throw httpError(400, 'bad-json', '请求体读取失败');
    }
    if (!buffer.length) throw httpError(400, 'bad-json', '请求体不是合法 JSON');
    try {
      return JSON.parse(buffer.toString('utf8'));
    } catch {
      throw httpError(400, 'bad-json', '请求体不是合法 JSON');
    }
  }

  const CONFIG_ROUTE_SPECS = {
    save: { adminPath: '/config', keys: ['baseRevision', 'changes', 'confirm'] },
    apply: { adminPath: '/config/apply', keys: ['baseRevision', 'confirm'] },
    accessCode: { adminPath: '/access-code', keys: ['baseRevision', 'action', 'value', 'confirm'] },
  };
  const SHA_REVISION_RE = /^sha256:[0-9a-f]{64}$/;
  const REVISION_RE = /^(?:sha256:[0-9a-f]{64}|missing)$/;

  function validateConfigPayload(kind, body) {
    if (!isPlainObject(body)) return 'bad-request';
    const spec = CONFIG_ROUTE_SPECS[kind];
    for (const key of Object.keys(body)) {
      if (!spec.keys.includes(key)) return 'bad-request';
    }
    if (typeof body.baseRevision !== 'string' || !REVISION_RE.test(body.baseRevision)) return 'bad-request';
    if (kind === 'save') {
      if (!isPlainObject(body.changes) || Object.keys(body.changes).length === 0) return 'bad-request';
    }
    if (body.confirm !== undefined) {
      if (!Array.isArray(body.confirm) || body.confirm.some((item) => typeof item !== 'string')) return 'bad-request';
    }
    if (kind === 'accessCode') {
      if (body.action === 'regenerate') {
        if (body.value !== undefined) return 'bad-request';
      } else if (body.action === 'set') {
        if (typeof body.value !== 'string') return 'bad-request';
      } else {
        return 'bad-request';
      }
    }
    return '';
  }

  function kernelErrorCodeForStatus(status) {
    switch (status) {
      case 400: return 'bad-request';
      case 409: return 'config-conflict';
      case 413: return 'payload-too-large';
      case 415: return 'unsupported-media-type';
      case 422: return 'config-invalid';
      case 429: return 'core-restarting';
      case 500: return 'write-failed';
      case 501: return 'unsupported-config-api';
      case 503: return 'core-unavailable';
      default: return status >= 500 ? 'write-failed' : 'bad-request';
    }
  }

  function sendKernelError(res, r) {
    if (r.status === 404 || r.status === 405) {
      sendStructuredError(res, 501, 'unsupported-config-api', '当前内核版本不支持配置接口');
      return;
    }
    const parsed = parseJsonObject(r.body);
    if (parsed) {
      if (isPlainObject(parsed.error)) {
        const payload = parsed.ok === false ? parsed : { ok: false, error: parsed.error };
        if (parsed.config !== undefined && payload.config === undefined) payload.config = parsed.config;
        sendJson(res, r.status, payload);
        return;
      }
      if (typeof parsed.error === 'string') {
        const payload = {
          ok: false,
          error: { code: parsed.error, message: typeof parsed.message === 'string' ? parsed.message : parsed.error },
        };
        if (parsed.detail !== undefined) payload.error.details = parsed.detail;
        if (parsed.config !== undefined) payload.config = parsed.config;
        sendJson(res, r.status, payload);
        return;
      }
    }
    sendStructuredError(res, r.status, kernelErrorCodeForStatus(r.status), '内核请求失败');
  }

  function guardStructured(fn) {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (res.headersSent) {
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
        if (err?.code === 'core-restarting') {
          sendStructuredError(res, 503, 'core-restarting', '远程服务正在重启以应用配置', { details: { retryAfterMs: err.retryAfterMs || 1000 } }, { 'retry-after': '1' });
          return;
        }
        if (err?.code === 'core-unavailable') {
          sendStructuredError(res, 503, 'core-unavailable', 'Rust 内核未运行');
          return;
        }
        if (err?.status && err?.code) {
          sendStructuredError(res, err.status, err.code, err.message || err.code);
          return;
        }
        logger.warn(`config route failed: ${err?.message ?? err}`);
        sendStructuredError(res, 503, 'core-unavailable', 'Rust 内核未运行');
      }
    };
  }

  function acquireWriteLock(timeoutMs) {
    if (!writeLockHeld) {
      writeLockHeld = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = writeLockWaiters.indexOf(waiter);
          if (index >= 0) {
            writeLockWaiters.splice(index, 1);
            resolve(false);
          }
        }, timeoutMs);
        if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      }
      writeLockWaiters.push(waiter);
    });
  }

  function releaseWriteLock() {
    const next = writeLockWaiters.shift();
    if (next) {
      if (next.timer) clearTimeout(next.timer);
      next.resolve(true);
    } else {
      writeLockHeld = false;
    }
  }

  async function withWriteLock(fn, timeoutMs = 0) {
    const acquired = await acquireWriteLock(timeoutMs);
    if (!acquired) throw coreRestartingError();
    try {
      return await fn();
    } finally {
      releaseWriteLock();
    }
  }

  function adoptConfigView(view) {
    if (!isPlainObject(view)) return;
    const ioPath = typeof view.writePath === 'string' && view.writePath
      ? view.writePath
      : (typeof view.configPath === 'string' && view.configPath ? view.configPath : '');
    if (ioPath) configFilePath = ioPath;
    if (typeof view.configPath === 'string' && view.configPath) configDisplayPath = view.configPath;
    else if (ioPath) configDisplayPath = ioPath;
    if (typeof view.backupsPath === 'string' && view.backupsPath) backupsDir = view.backupsPath;
    if (typeof view.activeRevision === 'string' && SHA_REVISION_RE.test(view.activeRevision)) {
      observedActiveRevision = view.activeRevision;
    } else if (Object.hasOwn(view, 'activeRevision')) {
      observedActiveRevision = '';
    }
  }

  async function requestConfigView() {
    const r = await coreRequest('GET', '/config');
    const view = r.status >= 200 && r.status < 300 ? parseJsonObject(r.body) : null;
    if (view) adoptConfigView(view);
    return { status: r.status, view };
  }

  function invalidateAppliedCache() {
    lastAppliedBytes = null;
    lastAppliedRevision = '';
  }

  async function doRefreshLastApplied(opts = {}) {
    if (disposed || !adminPort) return { view: null, cached: false };
    let res;
    try {
      res = await requestConfigView();
    } catch {
      invalidateAppliedCache();
      return { view: null, cached: false };
    }
    if (res.status === 404 || res.status === 405) {
      invalidateAppliedCache();
      return { view: null, cached: false, unsupported: true };
    }
    if (res.status < 200 || res.status >= 300 || !res.view) {
      invalidateAppliedCache();
      return { view: null, cached: false };
    }
    const view = res.view;
    const activeRevision = typeof view.activeRevision === 'string' ? view.activeRevision : '';
    if (!configFilePath || !SHA_REVISION_RE.test(activeRevision)) {
      invalidateAppliedCache();
      return { view, cached: false };
    }
    // Only verified in-sync bytes are a safe rollback target. In-sync claims
    // are checked against disk bytes; pending views invalidate the cache unless
    // the caller is the expected pre-restart read (allowPending), where the
    // cached bytes still describe the running snapshot.
    const inSync = view.state === 'in-sync' && view.revision === activeRevision;
    if (!inSync) {
      if (!opts.allowPending) invalidateAppliedCache();
      return { view, cached: false };
    }
    try {
      const bytes = await fs.promises.readFile(configFilePath);
      if (sha256Revision(bytes) !== activeRevision) {
        if (!opts.quietMismatch) logger.warn('config cache refresh skipped: bytes do not match activeRevision');
        invalidateAppliedCache();
        return { view, cached: false };
      }
      lastAppliedBytes = bytes;
      lastAppliedRevision = activeRevision;
      cacheEstablished = true;
      return { view, cached: true };
    } catch (err) {
      if (err?.code !== 'ENOENT') logger.warn(`config cache refresh failed: ${err?.code || 'read-error'}`);
      invalidateAppliedCache();
      return { view, cached: false };
    }
  }

  function refreshLastApplied(opts) {
    const run = () => doRefreshLastApplied(opts);
    const p = refreshChain.then(run, run);
    refreshChain = p.then(() => undefined, () => undefined);
    return p;
  }

  async function fetchConfigViewQuiet() {
    try { return (await requestConfigView()).view; } catch { return null; }
  }

  async function refreshAndGetView(opts) {
    const refreshed = await refreshLastApplied(opts);
    return refreshed.view || await fetchConfigViewQuiet();
  }

  async function readDiskState() {
    if (!configFilePath) return null;
    try {
      const bytes = await fs.promises.readFile(configFilePath);
      return { exists: true, revision: sha256Revision(bytes) };
    } catch (err) {
      if (err?.code === 'ENOENT') return { exists: false, revision: 'missing' };
      logger.warn(`config precheck read failed: ${err?.code || 'read-error'}`);
      return null;
    }
  }

  async function buildConflictPayload(disk) {
    const view = await fetchConfigViewQuiet();
    const revision = (view && typeof view.revision === 'string' ? view.revision : '') || (disk ? disk.revision : '');
    const state = (view && typeof view.state === 'string' ? view.state : '') || (disk && !disk.exists ? 'missing' : 'external-change');
    const pendingFields = view && Array.isArray(view.pendingFields) ? view.pendingFields : [];
    const payload = {
      ok: false,
      error: {
        code: 'config-conflict',
        message: '配置文件已在外部修改，请重新载入后再保存',
        details: { revision, state, pendingFields },
      },
    };
    if (view) payload.config = view;
    return payload;
  }

  // On Unix the cache temp/rejected files are 0600; on Windows they inherit
  // the user profile directory ACL and we never rewrite the DACL.
  async function writePrivateFile(target, bytes) {
    let handle = null;
    try {
      handle = await fs.promises.open(target, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      if (process.platform !== 'win32') {
        try { await handle.chmod(0o600); } catch { /* best effort */ }
      }
      await handle.close();
      handle = null;
    } finally {
      if (handle) { try { await handle.close(); } catch { /* ignore */ } }
    }
  }

  // The rejected copy belongs beside the core's own snapshots, not in the
  // config directory itself: one `backups/` directory holds everything a
  // failed apply can be inspected from.
  async function saveRejectedCopy(configPath) {
    if (!configPath) return undefined;
    try {
      const bytes = await fs.promises.readFile(configPath);
      // Older cores report no `backupsPath`; fall back to the config's own
      // directory, which is the base whenever the migration ran.
      const dir = backupsDir || path.join(path.dirname(configPath), 'backups');
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const stamp = formatStamp();
      for (let n = 1; n <= 20; n++) {
        const name = n === 1
          ? `config.rejected-${stamp}.json`
          : `config.rejected-${stamp}-${n}.json`;
        const target = path.join(dir, name);
        try {
          await writePrivateFile(target, bytes);
          return target;
        } catch (err) {
          if (err?.code === 'EEXIST') continue;
          throw err;
        }
      }
      throw new Error('rejected-copy-collision');
    } catch (err) {
      logger.warn(`saving rejected config copy failed: ${err?.code || 'write-error'}`);
      return undefined;
    }
  }

  async function atomicRestoreBytes(target, bytes) {
    const dir = path.dirname(target);
    const tmp = path.join(dir, `.${path.basename(target)}.restore-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
    try {
      await writePrivateFile(tmp, bytes);
      let lastErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await fs.promises.rename(tmp, target);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 3) await delay(50 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
      if (process.platform !== 'win32') {
        try {
          const dirHandle = await fs.promises.open(dir, 'r');
          try { await dirHandle.sync(); } finally { await dirHandle.close(); }
        } catch { /* best effort */ }
      }
    } finally {
      try { await fs.promises.unlink(tmp); } catch { /* already renamed or absent */ }
    }
  }

  function maybeRefreshFromStatus(status) {
    const state = isPlainObject(status?.configState) ? status.configState : null;
    if (state && state.state === 'in-sync' && typeof state.revision === 'string' && state.revision !== lastAppliedRevision) {
      void refreshLastApplied({ quietMismatch: true }).catch(() => {});
    }
  }

  async function withRecoveryTracking(fn) {
    configRecovering = true;
    recoveryWait = new Promise((resolve) => { recoveryDone = resolve; });
    try {
      return await fn();
    } finally {
      configRecovering = false;
      const done = recoveryDone;
      recoveryDone = null;
      recoveryWait = null;
      if (done) done(true);
    }
  }

  function disposedOutcome() {
    return { type: 'error', status: 503, code: 'core-unavailable', message: 'Rust 内核未运行' };
  }

  async function attemptApplyRecovery() {
    // POST /config/apply is the only route that doubles as a recovery entry:
    // when the core is down (rolledBack=false), the UI's retry button calls it
    // to start a fresh generation from the current disk config.
    if (disposed) return disposedOutcome();
    const configPath = configDisplayPath || configFilePath;
    const ok = await restartCore();
    if (disposed) return disposedOutcome();
    if (!ok) {
      return { type: 'recovery-failed', status: 502, reason: lastFailureReason || 'exit', configPath };
    }
    const view = await fetchConfigViewQuiet();
    if (!view) return { type: 'recovery-failed', status: 502, reason: 'unreachable', configPath };
    if (view.state === 'invalid') {
      return { type: 'recovery-failed', status: 422, reason: 'invalid', configPath: view.configPath || configPath, view };
    }
    return { type: 'recovered', view };
  }

  async function executeConfigOperation(kind, body) {
    if (kind === 'apply') {
      if (coreFailed) return attemptApplyRecovery();
      try {
        await waitForCore();
      } catch (err) {
        if (err?.code === 'core-unavailable') return attemptApplyRecovery();
        throw err;
      }
    } else {
      await waitForCore();
    }
    if (!configFilePath) {
      let probe = null;
      try { probe = await coreRequest('GET', '/config'); } catch { probe = null; }
      if (probe && (probe.status === 404 || probe.status === 405)) {
        return { type: 'error', status: 501, code: 'unsupported-config-api', message: '当前内核版本不支持配置接口' };
      }
      if (!probe || probe.status < 200 || probe.status >= 300) {
        return { type: 'error', status: 503, code: 'core-unavailable', message: 'Rust 内核未运行' };
      }
      const view = parseJsonObject(probe.body);
      if (!view) return { type: 'error', status: 502, code: 'core-unavailable', message: '内核响应无效' };
      adoptConfigView(view);
    }
    const disk = await readDiskState();
    if (disk && body.baseRevision !== disk.revision) {
      return { type: 'conflict', payload: await buildConflictPayload(disk) };
    }
    let r;
    try {
      r = await coreRequest('POST', CONFIG_ROUTE_SPECS[kind].adminPath, JSON.stringify(body));
    } catch (err) {
      if (err?.code === 'core-restarting') {
        return { type: 'error', status: 503, code: 'core-restarting', message: err.message, retryAfterMs: err.retryAfterMs || 1000 };
      }
      return { type: 'error', status: 503, code: 'core-unavailable', message: 'Rust 内核未运行' };
    }
    if (r.status === 404 || r.status === 405) {
      return { type: 'error', status: 501, code: 'unsupported-config-api', message: '当前内核版本不支持配置接口' };
    }
    if (r.status < 200 || r.status >= 300) return { type: 'kernel', res: r };
    const payload = parseJsonObject(r.body);
    if (!payload) return { type: 'error', status: 502, code: 'core-unavailable', message: '内核响应无效' };
    adoptConfigView(payload.view || payload.config);
    if (typeof payload.configPath === 'string' && payload.configPath) {
      configFilePath = payload.configPath;
      configDisplayPath = payload.configPath;
    }
    const changed = payload.changed === true;
    const restartRequired = payload.restartRequired === true;
    const restartFields = Array.isArray(payload.restartFields) ? payload.restartFields : [];
    const liveApplied = Array.isArray(payload.liveApplied) ? payload.liveApplied : [];
    const accessCode = isPlainObject(payload.accessCode) ? payload.accessCode : undefined;
    if (!restartRequired) {
      const refreshed = await refreshLastApplied();
      const view = refreshed.view
        || (isPlainObject(payload.view) ? payload.view : null)
        || (isPlainObject(payload.config) ? payload.config : null)
        || await fetchConfigViewQuiet();
      return { type: 'success', changed, restartRequired: false, restarted: false, restartFields, liveApplied, accessCode, view };
    }
    // Capture the revision of the running snapshot before restarting. It is
    // the only cache revision that may be restored if the new core fails.
    const preRestart = await refreshLastApplied({ quietMismatch: true, allowPending: true });
    const expectedAppliedRevision = [
      preRestart.view?.activeRevision,
      payload.view?.activeRevision,
      payload.config?.activeRevision,
    ].find((rev) => typeof rev === 'string' && SHA_REVISION_RE.test(rev)) || '';
    return withRecoveryTracking(async () => {
      const restarted = await restartCore();
      if (disposed) return disposedOutcome();
      if (restarted) {
        const view = await refreshAndGetView();
        return { type: 'success', changed, restartRequired: true, restarted: true, restartFields, liveApplied, accessCode, view };
      }
      const reason = lastFailureReason || 'exit';
      const configPath = configDisplayPath || configFilePath;
      if ((!lastAppliedBytes && !cacheEstablished) || !configFilePath) {
        // No trusted cache at all: retry once, then report honestly.
        let retryOk = false;
        try { retryOk = await startCore(); } catch { retryOk = false; }
        if (disposed) return disposedOutcome();
        if (retryOk) {
          const view = await refreshAndGetView();
          return { type: 'success', changed, restartRequired: true, restarted: true, restartFields, liveApplied, accessCode, view };
        }
        const rejectedPath = await saveRejectedCopy(configFilePath);
        return {
          type: 'failure',
          failure: { code: 'restart-failed', rolledBack: false, reason, rejectedPath, configPath, view: await fetchConfigViewQuiet() },
        };
      }
      // M2: only restore cached bytes when their revision matches the last
      // observed activeRevision and the cache is intact. A stale/unverified
      // cache must never overwrite disk (it could drop a newer keepAwake or
      // access code, or revive pre-change bytes).
      const cacheVerified = !!lastAppliedBytes
        && !!expectedAppliedRevision
        && lastAppliedRevision === expectedAppliedRevision
        && sha256Revision(lastAppliedBytes) === lastAppliedRevision;
      const rejectedPath = await saveRejectedCopy(configFilePath);
      if (!cacheVerified) {
        return {
          type: 'failure',
          failure: { code: 'restart-failed', rolledBack: false, reason: 'cache-unverified', rejectedPath, configPath, view: await fetchConfigViewQuiet() },
        };
      }
      let restored = false;
      try {
        await atomicRestoreBytes(configFilePath, lastAppliedBytes);
        restored = true;
      } catch (err) {
        logger.warn(`config rollback write failed: ${err?.code || 'write-error'}`);
      }
      if (!restored) {
        return {
          type: 'failure',
          failure: { code: 'rollback-failed', rolledBack: false, reason, rejectedPath, configPath, view: null },
        };
      }
      const rollbackRestarted = await restartCore();
      if (disposed) return disposedOutcome();
      if (rollbackRestarted) {
        const view = await refreshAndGetView();
        return {
          type: 'failure',
          failure: { code: 'restart-failed', rolledBack: true, reason, rejectedPath, configPath, view },
        };
      }
      return {
        type: 'failure',
        failure: {
          code: 'rollback-failed',
          rolledBack: false,
          reason,
          rollbackReason: lastFailureReason || 'exit',
          rejectedPath,
          configPath,
          view: await fetchConfigViewQuiet(),
        },
      };
    });
  }

  function sendConfigSuccess(res, kind, outcome) {
    const payload = {
      ok: true,
      changed: outcome.changed === true,
      restartRequired: outcome.restartRequired === true,
      restarted: outcome.restarted === true,
      restartFields: outcome.restartFields || [],
      liveApplied: outcome.liveApplied || [],
    };
    let accessCode = outcome.accessCode;
    if (kind === 'accessCode' && accessCode === undefined && isPlainObject(outcome.view?.accessCode)) {
      accessCode = outcome.view.accessCode;
    }
    if (accessCode !== undefined) payload.accessCode = accessCode;
    if (outcome.view !== undefined) payload.config = outcome.view;
    sendJson(res, 200, payload);
  }

  function sendConfigFailure(res, failure) {
    const details = { rolledBack: failure.rolledBack === true, reason: failure.reason || 'exit' };
    if (failure.rejectedPath) details.rejectedPath = failure.rejectedPath;
    if (failure.configPath) details.configPath = failure.configPath;
    if (failure.rollbackReason) details.rollbackReason = failure.rollbackReason;
    const code = failure.code === 'rollback-failed' ? 'rollback-failed' : 'restart-failed';
    const message = details.rolledBack
      ? '新配置未能应用，已恢复原配置并继续运行'
      : '新配置未能应用且自动恢复未完成';
    const payload = { ok: false, error: { code, message, details } };
    if (failure.view) payload.config = failure.view;
    sendJson(res, code === 'restart-failed' ? 502 : 500, payload);
  }

  function sendRecoveryFailure(res, outcome) {
    const details = { rolledBack: false, reason: outcome.reason || 'exit' };
    if (outcome.configPath) details.configPath = outcome.configPath;
    const payload = {
      ok: false,
      error: {
        code: 'recovery-failed',
        message: outcome.reason === 'invalid' ? '配置文件仍然无效，无法恢复远程服务' : '恢复远程服务失败',
        details,
      },
    };
    if (outcome.view) payload.config = outcome.view;
    sendJson(res, outcome.status || 502, payload);
  }

  async function handleConfigGet(req, res) {
    if (!runConfigGate(req, res, 'read', 'GET')) return;
    await waitForCore();
    const r = await coreRequest('GET', '/config');
    if (r.status === 404 || r.status === 405) {
      sendStructuredError(res, 501, 'unsupported-config-api', '当前内核版本不支持配置接口');
      return;
    }
    if (r.status < 200 || r.status >= 300) {
      sendKernelError(res, r);
      return;
    }
    const view = parseJsonObject(r.body);
    if (!view) {
      sendStructuredError(res, 502, 'core-unavailable', '内核响应无效');
      return;
    }
    adoptConfigView(view);
    if (view.state === 'in-sync' && typeof view.activeRevision === 'string' && SHA_REVISION_RE.test(view.activeRevision) && view.activeRevision !== lastAppliedRevision) {
      void refreshLastApplied({ quietMismatch: true }).catch(() => {});
    }
    sendJson(res, 200, view);
  }

  function handleConfigWrite(kind, allowHeader) {
    return guardStructured(async (req, res) => {
      if (!runConfigGate(req, res, 'write', allowHeader)) return;
      if (disposed) {
        sendStructuredError(res, 503, 'core-unavailable', 'Rust 内核未运行');
        return;
      }
      if (restarting || configOpActive) {
        sendStructuredError(res, 503, 'core-restarting', '远程服务正在重启以应用配置', { details: { retryAfterMs: 1000 } }, { 'retry-after': '1' });
        return;
      }
      configOpActive = true;
      try {
        const body = await readJsonBody(req, CONFIG_MAX_BODY_BYTES);
        const invalid = validateConfigPayload(kind, body);
        if (invalid) {
          sendStructuredError(res, 400, invalid, invalid === 'bad-json' ? '请求体不是合法 JSON' : '请求结构不合法');
          return;
        }
        if (restarting) {
          sendStructuredError(res, 503, 'core-restarting', '远程服务正在重启以应用配置', { details: { retryAfterMs: 1000 } }, { 'retry-after': '1' });
          return;
        }
        const outcome = await withWriteLock(() => executeConfigOperation(kind, body), RESTART_WAIT_TIMEOUT_MS);
        if (outcome.type === 'error') {
          if (outcome.code === 'core-restarting') {
            sendStructuredError(res, 503, outcome.code, outcome.message, { details: { retryAfterMs: outcome.retryAfterMs || 1000 } }, { 'retry-after': '1' });
          } else {
            sendStructuredError(res, outcome.status, outcome.code, outcome.message);
          }
          return;
        }
        if (outcome.type === 'kernel') {
          sendKernelError(res, outcome.res);
          return;
        }
        if (outcome.type === 'conflict') {
          sendJson(res, 409, outcome.payload);
          return;
        }
        if (outcome.type === 'failure') {
          sendConfigFailure(res, outcome.failure);
          return;
        }
        if (outcome.type === 'recovery-failed') {
          sendRecoveryFailure(res, outcome);
          return;
        }
        if (outcome.type === 'recovered') {
          sendJson(res, 200, {
            ok: true,
            changed: false,
            restartRequired: false,
            restarted: true,
            restartFields: [],
            liveApplied: [],
            config: outcome.view,
          });
          return;
        }
        sendConfigSuccess(res, kind, outcome);
      } finally {
        configOpActive = false;
        maybeScheduleCoreRestart();
      }
    });
  }

  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/status`,
    // DSH 0.3+ defaults unnamed routes to authenticated-only and fences
    // anonymous routes with its Host/Origin trust check; older DSH ignores the
    // field. Remote access is decided by the core's admin-path gate, not here.
    auth: 'anonymous',
    handler: guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
        return;
      }
      await waitForCore();
      const status = await coreJson('GET', '/status');
      maybeRefreshFromStatus(status);
      sendJson(res, 200, await withQr({ ...status, coreSupervisor: coreSupervisorView() }));
    }),
  }));
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/admin`,
    auth: 'anonymous',
    handler: guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method Not Allowed\n', { allow: 'GET, HEAD' });
        return;
      }
      sendHtml(res, 200, adminPageHtml(), {
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      });
    }),
  }));
  // These write routes only stop cross-site form posts. Whether a remote device
  // may reach them at all is decided by the core's admin-path gate.
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/refresh`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      await withWriteLock(async () => {
        await waitForCore();
        const status = await coreJson('POST', '/refresh', '{}');
        sendJson(res, 200, await withQr(status));
      }, RESTART_WAIT_TIMEOUT_MS);
    }),
  }));
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/revoke`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      let body;
      try { body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString('utf8') || '{}'); }
      catch { sendJson(res, 400, { error: 'bad-json' }); return; }
      const id = typeof body?.id === 'string' ? body.id : '';
      if (!id) { sendJson(res, 400, { error: 'missing-id' }); return; }
      await withWriteLock(async () => {
        await waitForCore();
        const status = await coreJson('POST', '/revoke', JSON.stringify({ id }));
        sendJson(res, 200, await withQr(status));
      }, RESTART_WAIT_TIMEOUT_MS);
    }),
  }));

  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/device-panel`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      let body;
      try { body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString('utf8') || '{}'); }
      catch { sendJson(res, 400, { error: 'bad-json' }); return; }
      const id = typeof body?.id === 'string' ? body.id : '';
      if (!id) { sendJson(res, 400, { error: 'missing-id' }); return; }
      if (typeof body?.panelAccess !== 'boolean') { sendJson(res, 400, { error: 'missing-panel-access' }); return; }
      await withWriteLock(async () => {
        await waitForCore();
        // coreRequest keeps the core's 400/404/503 so the panel can explain a
        // refusal instead of reporting the whole core as unavailable.
        const r = await coreRequest('POST', '/device-panel', JSON.stringify({ id, panelAccess: body.panelAccess }));
        let payload;
        try { payload = JSON.parse(r.body); } catch { sendJson(res, 502, { error: 'bad-core-response' }); return; }
        if (r.status >= 200 && r.status < 300) sendJson(res, r.status, await withQr(payload));
        else sendJson(res, r.status, payload);
      }, RESTART_WAIT_TIMEOUT_MS);
    }),
  }));

  // Toggle "keep this computer awake". The power request lives in the core;
  // this route only forwards the intent. Unlike coreJson, coreRequest keeps
  // the core's status and error body so the panel can explain a failure.
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/keep-awake`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      let body;
      try { body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString('utf8') || '{}'); }
      catch { sendJson(res, 400, { error: 'bad-json' }); return; }
      if (typeof body?.enabled !== 'boolean') { sendJson(res, 400, { error: 'missing-enabled' }); return; }
      await withWriteLock(async () => {
        await waitForCore();
        const r = await coreRequest('POST', '/keep-awake', JSON.stringify({ enabled: body.enabled }));
        let payload;
        try { payload = JSON.parse(r.body); } catch { sendJson(res, 502, { error: 'bad-core-response' }); return; }
        if (r.status >= 200 && r.status < 300) {
          // Persisting keepAwake advances activeRevision; refresh so a later
          // failed restart rollback keeps the new value. refreshLastApplied
          // only caches verified in-sync bytes, never pending external edits.
          await refreshLastApplied();
          sendJson(res, r.status, await withQr(payload));
        } else {
          sendJson(res, r.status, payload);
        }
      }, RESTART_WAIT_TIMEOUT_MS);
    }),
  }));


  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/doctor`,
    auth: 'anonymous',
    handler: guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
        return;
      }
      await waitForCore();
      const status = await coreJson('GET', '/status');
      maybeRefreshFromStatus(status);
      sendJson(res, 200, await runDoctor(status));
    }),
  }));

  // Config routes live only under /__remote_control__/. A paired remote device
  // with panel access reaches them through the core, which is the authority on
  // who may; the gate below repeats method/CSRF/Host/Origin checks that DSH 0.4
  // also owns.
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/config`,
    auth: 'required',
    handler: (req, res) => {
      if (req.method === 'GET') {
        guardStructured(handleConfigGet)(req, res);
      } else if (req.method === 'POST') {
        handleConfigWrite('save', 'POST')(req, res);
      } else {
        sendStructuredError(res, 405, 'method-not-allowed', '方法不允许', {}, { allow: 'GET, POST' });
      }
    },
  }));
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/config/apply`,
    auth: 'required',
    handler: handleConfigWrite('apply', 'POST'),
  }));
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/access-code`,
    auth: 'required',
    handler: handleConfigWrite('accessCode', 'POST'),
  }));

  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${REMOTE_UI_NS}/dirs`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      let body;
      try { body = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString('utf8') || '{}'); }
      catch { sendJson(res, 400, { error: 'bad-json' }); return; }
      try {
        sendJson(res, 200, await listDirectories(typeof body?.path === 'string' ? body.path : ''));
      } catch (err) {
        if (err instanceof DirError) {
          const status = err.code === 'not-found' ? 404 : err.code === 'not-directory' ? 400 : 403;
          sendJson(res, status, { error: err.code, message: err.message });
          return;
        }
        throw err;
      }
    }),
  }));

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation++;
    restarting = false;
    configRecovering = false;
    if (coreRestartTimer) {
      clearTimeout(coreRestartTimer);
      coreRestartTimer = null;
    }
    disarmCoreStableReset();
    finishCoreRestart(false);
    try { ticketReadyResolve?.(false); } catch { /* ignore */ }
    for (const disposeRoute of hostDisposers) {
      try { disposeRoute(); } catch { /* ignore */ }
    }
    try { disposeEntryUrl?.(); } catch { /* ignore */ }
    try { ticketServer.close(); } catch { /* ignore */ }
    // Let in-flight handlers finish: queued lock waiters and a pending spawn
    // observe cancellation instead of hanging until their timeouts.
    while (writeLockWaiters.length) {
      const waiter = writeLockWaiters.shift();
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    writeLockHeld = false;
    if (cancelPendingStart) {
      const cancel = cancelPendingStart;
      cancelPendingStart = null;
      try { cancel(); } catch { /* ignore */ }
    }
    if (recoveryDone) {
      const done = recoveryDone;
      recoveryDone = null;
      recoveryWait = null;
      try { done(false); } catch { /* ignore */ }
    }
    lastAppliedBytes = null;
    lastAppliedRevision = '';
    observedActiveRevision = '';
    cacheEstablished = false;
    configFilePath = '';
    configDisplayPath = '';
    coreFailed = false;
    const child = core;
    if (child && child.pid) {
      try {
        const pid = child.pid;
        if (process.platform === 'win32') {
          const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          if (result.error || result.status !== 0) {
            logger.warn(`stopping rust-core pid=${pid} failed: ${result.error?.message ?? `exit ${result.status}`}`);
          } else {
            logger.info?.(`stopped rust-core pid=${pid}`);
          }
        } else {
          // The core runs in its own process group (detached spawn). Signal
          // the group first, then the process itself as a fallback.
          let stopped = false;
          try {
            process.kill(-pid, 'SIGTERM');
            stopped = true;
          } catch { /* group may already be gone */ }
          try {
            process.kill(pid, 'SIGTERM');
            stopped = true;
          } catch { /* already exited */ }
          if (stopped) logger.info?.(`stopped rust-core pid=${pid}`);
          else logger.warn(`stopping rust-core pid=${pid} failed: process already gone`);
        }
      } catch (err) {
        logger.warn(`stopping rust-core failed: ${err?.message ?? err}`);
      }
    }
    core = null;
    adminPort = 0;
    coreInfo = null;
    ready = null;
    qrCache.clear();
  }

  try {
    ctx.effect(() => dispose, 'remote-control: lifecycle');
  } catch {
    /* the returned disposer below still works in minimal loader embeddings */
  }
  return dispose;
}

export default { name, inject, apply };
