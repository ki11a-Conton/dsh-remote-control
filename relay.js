/**
 * dsh-plugin-phone-remote — thin DSH host wrapper for the Rust core.
 *
 * The Rust core (bin/dsh-remote-core.exe) listens on the LAN/Tailscale port,
 * authenticates phones, proxies HTTP/WebSocket to DSH and manages the
 * optional tunnel supervisor. This file only bridges the two DSH-only pieces
 * the core cannot own:
 *   1. ticketProvider: an authenticated DSH entry URL, obtained through
 *      connection.authenticatedUrl(origin) on older DSH builds or through the
 *      webserver/entry-url event on newer ones. It is exposed to the core via
 *      a short-lived loopback HTTP callback protected by a secret.
 *   2. host routes registered on the DSH loopback web server: /status, /admin,
 *      /refresh, /revoke, /keep-awake. Status responses get QR SVGs added here
 *      (qrcode).
 *
 * Version tolerance: the plugin deliberately declares no engines.dsh range,
 * requires only the webServer service and looks up every other service
 * lazily. Host routes ask for anonymous admission; old DSH ignores the extra
 * field, new DSH otherwise defaults routes to authenticated-only.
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
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { adminPageHtml } from './lib/pages.js';
import { DirError, listDirectories } from './lib/dirs.js';

// Host routes meant for the phone's browser page. Kept outside NS because the
// Rust core owns /__remote_control__/* on the phone listener and answers
// unknown subpaths there with 404; anything else is proxied to DSH, where the
// host routes below live.
const PHONE_NS = '/__phone_remote__';

export const name = 'phone-remote-control';
// webServer is the only unavoidable dependency (every host feature is served
// through it). connection is resolved lazily: DSH 0.3 no longer exposes
// authenticatedUrl there, and a future release may remove or rename it.
export const inject = ['webServer'];
export const VERSION = '3.6.0';

const NS = '/__remote_control__';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 16 * 1024;
const QR_OPTIONS = { type: 'svg', margin: 1, width: 224, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } };

function resolveDshHome() {
  const fromEnv = String(process.env.DSH_HOME ?? '').trim();
  return fromEnv || path.join(os.homedir(), '.dsh');
}

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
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
// self-signed certificate would pass. The phone still validates normally.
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
        headers: { 'user-agent': 'dsh-phone-remote-doctor', accept: '*/*', connection: 'close' },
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

// A short, human answer to "why can't my phone connect": every check reports
// ok / warn / fail plus what to do next. Public entries are probed end to end,
// so a live supervisor process no longer looks like a working tunnel.
async function runDoctor(status) {
  const items = [];
  const add = (id, title, state, detail, hint) => items.push({ id, title, status: state, detail: detail || '', hint: hint || '' });

  const upstream = status.upstream || '';
  if (!upstream) {
    add('upstream', 'DSH 网页服务', 'fail', '没有可用的上游地址', '重启 DSH；如果仍为空，确认插件随 DSH 启动');
  } else {
    const up = await probeUrl(upstream, 4000);
    if (up.status > 0) add('upstream', 'DSH 网页服务', 'ok', 'HTTP ' + up.status + ' · ' + up.ms + ' ms');
    else add('upstream', 'DSH 网页服务', 'fail', '连不上 ' + upstream + '（' + up.error + '）', 'DSH 可能已退出或换了端口；重启 DSH 后重试');
  }

  const lan = (status.addresses || []).find((a) => a.kind === 'lan' && a.address);
  if (!lan) {
    add('lan', '局域网入口', 'warn', '没有发现手机可达的局域网地址', '检查电脑是否连着局域网，或把 bind 改成具体的网卡 IP');
  } else {
    const target = 'http://' + lan.address + ':' + status.port + '/';
    const probe = await probeUrl(target, 3000);
    if (probe.status === 200) add('lan', '局域网入口', 'ok', target + ' · ' + probe.ms + ' ms');
    else if (probe.status > 0) add('lan', '局域网入口', 'warn', target + ' 返回 HTTP ' + probe.status, '端口被其它程序占用？重启 DSH 让插件重新选端口');
    else add('lan', '局域网入口', 'fail', '连不上 ' + target + '（' + probe.error + '）', '检查 Windows 防火墙是否放行该端口的专用网络，或手机是否在同一局域网');
  }

  const devices = Array.isArray(status.devices) ? status.devices.length : 0;
  if (devices > 0) add('pairing', '配对状态', 'ok', '已配对 ' + devices + ' 台设备' + (status.accessCodeEnabled ? '，访问码已启用' : '，访问码已关闭'));
  else add('pairing', '配对状态', 'warn', '还没有手机完成配对', '用手机扫面板上的二维码，或在局域网入口输入访问码');

  const tunnels = Array.isArray(status.tunnels) ? status.tunnels : [];
  for (const tunnel of tunnels) {
    const name = tunnel.name || 'tunnel';
    if (tunnel.configured === false) continue;
    if (tunnel.active) add('tunnel-' + name, '隧道监督 · ' + name, 'ok', 'supervisor 运行中（pid ' + (tunnel.pid || '?') + '）');
    else add('tunnel-' + name, '隧道监督 · ' + name, 'warn', 'supervisor 未运行' + (tunnel.lastError ? '：' + tunnel.lastError : ''), '在面板刷新或重启 DSH；看脚本同目录的 logs/ 是否可写');
  }

  const publics = (status.addresses || []).filter((a) => a.kind === 'public' && a.address);
  if (publics.length === 0) {
    add('public', '公网入口', 'warn', '没有配置公网入口', '只在局域网用可以忽略；出门使用请配置 Tailscale Funnel / Cloudflare / 自建服务器');
  }
  await Promise.all(publics.map(async (entry) => {
    const host = entry.address;
    const label = entry.label || host;
    let origin;
    try { origin = new URL(entry.url || ('https://' + host + '/')).origin; } catch { origin = 'https://' + host; }
    const res = await probeUrl(origin + '/', 15000);
    if (res.status === 0) {
      const timeout = /timeout|ETIMEDOUT/i.test(res.error);
      if (timeout) {
        add('public-' + host, label, 'warn', origin + ' 探测超时（' + res.ms + ' ms）', '公网链路较慢或 IPv6 优先导致：用手机蜂窝网络再试一次；局域网正常时可先不管');
      } else {
        add('public-' + host, label, 'fail', origin + ' 不可达（' + res.error + '）', '公网入口没通：检查隧道进程、域名解析与证书；局域网正常时优先用局域网入口');
      }
    } else if (res.status >= 500) {
      add('public-' + host, label, 'warn', origin + ' 返回 HTTP ' + res.status + ' · ' + res.ms + ' ms', '隧道已通但没打到插件：确认隧道目标是本机 127.0.0.1 的插件端口');
    } else {
      add('public-' + host, label, 'ok', 'HTTP ' + res.status + ' · ' + res.ms + ' ms');
    }
  }));

  const awake = status.keepAwake;
  if (awake && awake.supported && awake.enabled && !awake.active) {
    add('keepawake', '保持电脑唤醒', 'warn', '开关已打开但没有持有电源请求', '在面板把开关关一下再打开；电池供电时系统可能撤销');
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
    process.env.DSH_PHONE_CORE,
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
    throw new Error('phone-remote-control: webServer service is unavailable');
  }
  let origin;
  try {
    origin = webServer.getOrigin();
  } catch (err) {
    const port = webServer.port;
    if (!port) throw new Error(`phone-remote-control: webServer origin unavailable: ${err?.message ?? err}`);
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

  let core = null;
  let coreInfo = null;
  let coreError = '';
  let adminPort = 0;
  let disposed = false;
  let ticketUrl = '';
  let eventTicketUrl = '';
  let disposeEntryUrl = null;
  let qrLib = null;
  const qrCache = new Map();
  const hostDisposers = [];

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

  function startCore() {
    const corePath = resolveCorePath();
    if (!corePath) {
      coreError = 'Rust 内核二进制不存在：请先在插件目录运行 scripts/build.ps1';
      return Promise.resolve(false);
    }
    if (!ticketUrl) {
      coreError = 'ticket callback URL 尚未就绪';
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      let child;
      try {
        child = spawn(corePath, [], {
          windowsHide: true,
          // Unix: own process group so dispose can signal the whole tree.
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
            DSH_PHONE_DATA_DIR: __dirname,
          },
        });
      } catch (err) {
        coreError = `Rust 内核启动失败：${err?.message ?? err}`;
        return resolve(false);
      }
      core = child;
      let outBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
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
                adminPort = Number(info.adminPort) || 0;
                coreInfo = info;
                settled = true;
                if (adminPort > 0) resolve(true);
                else { coreError = 'Rust 内核没有报告管理端口'; resolve(false); }
                return;
              }
            } catch { /* not the ready line */ }
          }
          logger.info?.(`rust-core: ${line}`);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (line.trim()) logger.debug?.(`rust-core: ${line.trim()}`);
        }
      });
      child.on('error', (err) => {
        coreError = `Rust 内核启动失败：${err?.message ?? err}`;
        if (!settled) { settled = true; resolve(false); }
      });
      child.on('exit', (code, signal) => {
        adminPort = 0;
        if (!settled) {
          settled = true;
          coreError = `Rust 内核提前退出 (code=${code}, signal=${signal})`;
          resolve(false);
        } else if (!disposed) {
          coreError = `Rust 内核已退出 (code=${code}, signal=${signal})`;
          logger.warn(coreError);
        }
      });
      setTimeout(() => {
        if (!settled) {
          settled = true;
          coreError = 'Rust 内核启动超时';
          resolve(false);
        }
      }, 15000);
    });
  }

  const boot = new Promise((resolve) => {
    ticketServer.once('error', (err) => {
      coreError = `ticket callback 启动失败：${err?.message ?? err}`;
      resolve(false);
    });
    ticketServer.listen(0, '127.0.0.1', async () => {
      const address = ticketServer.address();
      ticketUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/ticket`;
      try { resolve(await startCore()); } catch (err) { coreError = String(err?.message ?? err); resolve(false); }
    });
  });

  function coreRequest(method, requestPath, bodyText) {
    return new Promise((resolve, reject) => {
      if (!adminPort) {
        reject(new Error(coreError || 'Rust core is not running'));
        return;
      }
      const payload = bodyText ?? '';
      const req = http.request({
        host: '127.0.0.1',
        port: adminPort,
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
      req.setTimeout(10000, () => req.destroy(new Error('core admin timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function coreJson(method, requestPath, bodyText) {
    const res = await coreRequest(method, requestPath, bodyText);
    if (res.status < 200 || res.status >= 300) throw new Error(`core ${method} ${requestPath} -> ${res.status}`);
    return JSON.parse(res.body);
  }

  async function waitForCore() {
    const ok = await boot;
    if (!ok || !adminPort) throw new Error(coreError || 'Rust core is not available');
  }

  function guard(fn) {
    return async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        logger.warn(`admin route failed: ${err?.stack ?? err}`);
        if (!res.headersSent) sendJson(res, 503, { error: 'rust-core-unavailable', message: String(err?.message ?? err) });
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

  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/status`,
    // DSH 0.3+ defaults unnamed routes to authenticated-only and additionally
    // fences anonymous routes with its Host/Origin trust check. Older DSH
    // ignores this unknown field. Our own gate is the loopback/cookie/CSRF
    // checks below.
    auth: 'anonymous',
    handler: guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
        return;
      }
      await waitForCore();
      sendJson(res, 200, await withQr(await coreJson('GET', '/status')));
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
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/refresh`,
    auth: 'anonymous',
    handler: requirePost(async (req, res) => {
      await waitForCore();
      const status = await coreJson('POST', '/refresh', '{}');
      sendJson(res, 200, await withQr(status));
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
      await waitForCore();
      const status = await coreJson('POST', '/revoke', JSON.stringify({ id }));
      sendJson(res, 200, await withQr(status));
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
      await waitForCore();
      const r = await coreRequest('POST', '/keep-awake', JSON.stringify({ enabled: body.enabled }));
      let payload;
      try { payload = JSON.parse(r.body); } catch { sendJson(res, 502, { error: 'bad-core-response' }); return; }
      if (r.status >= 200 && r.status < 300) sendJson(res, r.status, await withQr(payload));
      else sendJson(res, r.status, payload);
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
      sendJson(res, 200, await runDoctor(await coreJson('GET', '/status')));
    }),
  }));

  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${PHONE_NS}/dirs`,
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
    for (const disposeRoute of hostDisposers) {
      try { disposeRoute(); } catch { /* ignore */ }
    }
    try { disposeEntryUrl?.(); } catch { /* ignore */ }
    try { ticketServer.close(); } catch { /* ignore */ }
    if (core && core.pid) {
      try {
        const pid = core.pid;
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
  }

  try {
    ctx.effect(() => dispose, 'phone-remote: lifecycle');
  } catch {
    /* the returned disposer below still works in minimal loader embeddings */
  }
  return dispose;
}

export default { name, inject, apply };
