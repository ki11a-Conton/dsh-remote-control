/**
 * dsh-plugin-phone-remote — thin DSH host wrapper for the Rust core.
 *
 * The Rust core (bin/dsh-remote-core.exe) listens on the LAN/Tailscale port,
 * authenticates phones, proxies HTTP/WebSocket to DSH and manages the
 * optional tunnel supervisor. This file only bridges the two DSH-only pieces
 * the core cannot own:
 *   1. ticketProvider: connection.authenticatedUrl(origin) — exposed to the
 *      core through a short-lived loopback HTTP callback protected by a secret.
 *   2. host routes registered on the DSH loopback web server: /status, /admin,
 *      /refresh, /revoke. Status responses get QR SVGs added here (qrcode).
 *
 * Lifecycle: the core is a child of the DSH process. On plugin dispose it is
 * killed together with its process tree (tunnel supervisor + ssh); the core
 * also watches this process id and closes the tunnel if DSH dies abruptly.
 */

import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { adminPageHtml } from './lib/pages.js';

export const name = 'phone-remote-control';
export const inject = ['connection', 'webServer'];
export const VERSION = '2.0.1';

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

function resolveCorePath() {
  const candidates = [
    process.env.DSH_PHONE_CORE,
    path.join(__dirname, 'bin', 'dsh-remote-core.exe'),
    path.join(__dirname, 'core', 'target', 'release', 'dsh-remote-core.exe'),
    path.join(__dirname, 'core', 'target', 'debug', 'dsh-remote-core.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return '';
}

/**
 * Cordis host plugin entry.
 */
export function apply(ctx, rawConfig) {
  const webServer = ctx.webServer || ctx.get?.('webServer');
  const connection = ctx.connection || ctx.get?.('connection');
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
  let qrLib = null;
  const qrCache = new Map();
  const hostDisposers = [];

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
    try {
      const authenticated = connection && typeof connection.authenticatedUrl === 'function'
        ? connection.authenticatedUrl(origin)
        : '';
      if (!authenticated) throw new Error('connection.authenticatedUrl returned no URL');
      const payload = JSON.stringify({ url: authenticated });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    } catch (err) {
      logger.warn(`ticket provider failed: ${err?.message ?? err}`);
      const payload = JSON.stringify({ error: String(err?.message ?? err) });
      res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    }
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
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_REMOTE_UPSTREAM: origin,
            DSH_REMOTE_TICKET_URL: ticketUrl,
            DSH_REMOTE_TICKET_SECRET: ticketSecret,
            DSH_REMOTE_ADMIN_SECRET: adminSecret,
            DSH_REMOTE_PARENT_PID: String(process.pid),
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
    handler: requirePost(async (req, res) => {
      await waitForCore();
      const status = await coreJson('POST', '/refresh', '{}');
      sendJson(res, 200, await withQr(status));
    }),
  }));
  hostDisposers.push(webServer.register({
    kind: 'exact',
    path: `${NS}/revoke`,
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

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const disposeRoute of hostDisposers) {
      try { disposeRoute(); } catch { /* ignore */ }
    }
    try { ticketServer.close(); } catch { /* ignore */ }
    if (core && core.pid) {
      try {
        const pid = core.pid;
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        if (result.error || result.status !== 0) {
          logger.warn(`taskkill rust-core pid=${pid} failed: ${result.error?.message ?? `exit ${result.status}`}`);
        } else {
          logger.info?.(`stopped rust-core pid=${pid} (tree)`);
        }
      } catch (err) {
        logger.warn(`taskkill rust-core failed: ${err?.message ?? err}`);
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
