/**
 * Config API wrapper test (host side, PR A).
 *
 * Uses a fake DSH host and an isolated temporary DSH_HOME like the existing
 * wrapper tests. New kernel admin endpoints are exercised against a small
 * mock core script written into the temp directory (DSH_REMOTE_CORE pointing
 * at a .mjs file); the old-kernel compatibility case uses the mock core's
 * legacy mode, not the shipped binary.
 * Platform-specific kernel behavior is asserted per platform instead of
 * skipped: keep-awake exists only on Windows (other platforms answer 501), and
 * rejected-copy file modes are checked on Unix only.
 * Core recovery is opt-in per harness: `recovery:true` switches the relay's
 * automatic rebuild on, and the mock core appends its pid to
 * mock-core-boots.log so a rebuild can be counted exactly.
 * No real DSH profile, config or state is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { apply } from '../relay.js';

const NS = '/__remote_control__';
const CONFIG_PATHS = [`${NS}/config`, `${NS}/config/apply`, `${NS}/access-code`];

const MOCK_CORE_SOURCE = String.raw`
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const home = process.env.DSH_HOME;
const secret = process.env.DSH_REMOTE_ADMIN_SECRET || '';
const base = path.join(home, 'remote-control');
const configPath = path.join(base, 'config.json');
const logPath = path.join(home, 'mock-admin.log');
const failPath = path.join(home, 'mock-core-fail.json');
const delayPath = path.join(home, 'mock-core-delay-ms');
const noCachePath = path.join(home, 'mock-core-no-cache');
const stderr = (s) => process.stderr.write(String(s) + '\n');
const sha = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
const log = (line) => { try { fs.appendFileSync(logPath, line + '\n'); } catch {} };
const parseJson = (text) => { try { return JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return null; } };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
let exitAfterReady = false;
try {
  if (fs.existsSync(failPath)) {
    const spec = JSON.parse(fs.readFileSync(failPath, 'utf8'));
    if (spec && Number(spec.count) > 0 && spec.mode === 'exit-after-ready') {
      spec.count = Number(spec.count) - 1;
      fs.writeFileSync(failPath, JSON.stringify(spec));
      exitAfterReady = true;
    } else if (spec && Number(spec.count) > 0) {
      spec.count = Number(spec.count) - 1;
      fs.writeFileSync(failPath, JSON.stringify(spec));
      if (spec.mode === 'timeout') {
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      }
      stderr('mock core injected startup failure');
      process.exit(7);
    }
  }
} catch (err) { stderr('fail-spec error ' + err); }

const defaults = { enabled: true, port: 0, bind: ['auto'], accessCodeEnabled: true, accessCode: '123456', allowPublicAccessCode: false, pairTtlMinutes: 30, deviceMaxAgeDays: 30, publicBaseUrls: [], publicLabels: {}, logLevel: 'silent', tunnelScript: '', tunnelPwsh: '', tunnels: [], upstream: '', keepAwake: false };

const toConfig = (doc) => {
  if (!isObj(doc)) return null;
  const raw = isObj(doc.config) ? doc.config : doc;
  return Object.assign({}, defaults, raw);
};

const readDisk = () => {
  let bytes;
  try { bytes = fs.readFileSync(configPath); }
  catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false, bytes: null, revision: 'missing', config: null, error: null };
    return { exists: true, bytes: null, revision: 'unreadable', config: null, error: 'line 1 column 1: unreadable' };
  }
  const doc = parseJson(bytes.toString('utf8'));
  const cfg = toConfig(doc);
  if (!cfg) return { exists: true, bytes: bytes, revision: sha(bytes), config: null, error: 'line 1 column 1: invalid json' };
  return { exists: true, bytes: bytes, revision: sha(bytes), config: cfg, error: null };
};

const lanAccessOf = (bind) => {
  const list = Array.isArray(bind) ? bind.map((x) => String(x).trim()).filter(Boolean) : [];
  if (list.length === 1 && list[0] === 'auto') return 'auto';
  if (list.length > 0 && list.every((x) => x === '127.0.0.1' || x === '::1' || x.startsWith('127.'))) return 'loopback';
  return 'custom';
};
const compareKeys = ['lanAccess', 'port', 'bind', 'accessCodeEnabled', 'allowPublicAccessCode', 'pairTtlMinutes', 'deviceMaxAgeDays', 'publicBaseUrls', 'publicLabels', 'upstream', 'tunnelScript', 'tunnelPwsh', 'tunnels', 'logLevel', 'enabled', 'keepAwake'];
const fieldVal = (cfg, key) => key === 'lanAccess' ? lanAccessOf(cfg.bind) : (cfg[key] === undefined ? null : cfg[key]);
const diffFields = (a, b) => compareKeys.filter((k) => JSON.stringify(fieldVal(a, k)) !== JSON.stringify(fieldVal(b, k)));
const restartDiff = (a, b) => {
  const out = [];
  if (JSON.stringify(a.bind || []) !== JSON.stringify(b.bind || [])) out.push('lanAccess');
  if (Number(a.port) !== Number(b.port)) out.push('port');
  if (!!a.enabled !== !!b.enabled) out.push('enabled');
  for (const k of ['upstream', 'tunnelScript', 'tunnelPwsh', 'tunnels']) {
    if (JSON.stringify(a[k] == null ? null : a[k]) !== JSON.stringify(b[k] == null ? null : b[k])) out.push(k);
  }
  return out;
};

let active;
{
  const disk = readDisk();
  if (disk.exists && disk.config) active = { bytes: disk.bytes, revision: disk.revision, config: Object.assign({}, disk.config) };
  else {
    const bytes = Buffer.from(JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), config: defaults }, null, 2) + '\n');
    active = { bytes: bytes, revision: sha(bytes), config: Object.assign({}, defaults) };
  }
}

const writeConfig = (cfg) => {
  const bytes = Buffer.from(JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), config: cfg }, null, 2) + '\n');
  fs.writeFileSync(configPath, bytes);
  return bytes;
};
const diskValues = (cfg) => ({
  lanAccess: lanAccessOf(cfg.bind), port: cfg.port, accessCodeEnabled: !!cfg.accessCodeEnabled,
  pairTtlMinutes: cfg.pairTtlMinutes, deviceMaxAgeDays: cfg.deviceMaxAgeDays,
  publicBaseUrls: Array.isArray(cfg.publicBaseUrls) ? cfg.publicBaseUrls : [],
  publicLabels: isObj(cfg.publicLabels) ? cfg.publicLabels : {},
});
const viewOf = (disk) => {
  const cfg = disk.config || active.config || Object.assign({}, defaults);
  const pending = disk.exists && disk.config ? diffFields(disk.config, active.config) : [];
  const state = !disk.exists ? 'missing' : (!disk.config ? 'invalid' : (pending.length ? 'external-change' : 'in-sync'));
  const rFields = disk.exists && disk.config ? restartDiff(disk.config, active.config) : [];
  const code = typeof cfg.accessCode === 'string' ? cfg.accessCode : '';
  const activeRevision = fs.existsSync(noCachePath) ? ('sha256:' + '0'.repeat(64)) : active.revision;
  return {
    ok: true, apiVersion: 1, pluginVersion: 'mock', configPath: configPath, writePath: configPath, backupPath: null,
    exists: disk.exists, writable: true, state: state, revision: disk.revision, activeRevision: activeRevision,
    mtimeMs: 0, size: disk.bytes ? disk.bytes.length : 0, parseError: disk.error || null,
    pendingFields: pending, restartRequired: rFields.length > 0, restartFields: rFields, warnings: [],
    values: diskValues(cfg),
    readOnly: {
      bind: Array.isArray(cfg.bind) ? cfg.bind : [], enabled: !!cfg.enabled,
      allowPublicAccessCode: !!cfg.allowPublicAccessCode,
      upstream: cfg.upstream || process.env.DSH_REMOTE_UPSTREAM || '', publicBaseUrl: '',
      logLevel: cfg.logLevel || '', tunnelScript: cfg.tunnelScript || '', tunnelPwsh: cfg.tunnelPwsh || '',
      tunnels: Array.isArray(cfg.tunnels) ? cfg.tunnels : [], keepAwake: !!cfg.keepAwake,
    },
    accessCode: { configured: code.length > 0, length: code.length, format: /^\d{6}$/.test(code.trim()) ? 'digits6' : 'custom' },
    preservedUnknownKeys: [],
    upstreamSource: cfg.upstream ? 'config' : (process.env.DSH_REMOTE_UPSTREAM ? 'env' : 'default'),
  };
};
const statusOf = (disk) => {
  const cfg = disk.config || active.config || Object.assign({}, defaults);
  const pending = disk.exists && disk.config ? diffFields(disk.config, active.config) : [];
  const state = !disk.exists ? 'missing' : (!disk.config ? 'invalid' : (pending.length ? 'external-change' : 'in-sync'));
  return {
    ok: true, running: true, pid: process.pid, mock: true, version: 'mock',
    upstream: process.env.DSH_REMOTE_UPSTREAM || '', port: 18765,
    addresses: [{ kind: 'lan', label: 'LAN', address: '192.168.1.5', url: 'http://192.168.1.5:18765/' }],
    devices: [], accessCodeEnabled: !!cfg.accessCodeEnabled,
    keepAwake: { supported: false, enabled: !!cfg.keepAwake, active: false },
    configPath: configPath, writePath: configPath,
    configState: { state: state, pendingFields: pending, revision: disk.revision, mtimeMs: 0, parseError: disk.error || null, writable: true },
    issues: [], accessCodeUsable: !!cfg.accessCodeEnabled, accessCodePublic: !!cfg.allowPublicAccessCode,
    allowPublicAccessCode: !!cfg.allowPublicAccessCode, requestedPort: Number(cfg.port) || 0, effectivePort: 18765, portFallback: false,
    upstreamSource: cfg.upstream ? 'config' : 'env', errors: [], warnings: [],
  };
};
const conflictPayload = (view) => ({ ok: false, error: { code: 'config-conflict', message: 'conflict', details: { revision: view.revision, state: view.state, pendingFields: view.pendingFields } }, config: view });
const bad = (code, extra) => ({ ok: false, error: Object.assign({ code: code, message: code }, extra || {}) });

const server = http.createServer((req, res) => {
  const chunks = [];
  let total = 0;
  let tooBig = false;
  req.on('data', (c) => { total += c.length; if (total > 32768) tooBig = true; else chunks.push(c); });
  req.on('end', () => {
    const send = (status, value) => {
      const text = JSON.stringify(value);
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (String(req.headers['x-dsh-core-secret'] || '') !== secret) { send(403, bad('forbidden')); return; }
    const pathname = new URL(req.url, 'http://mock.invalid').pathname;
    log(req.method + ' ' + pathname);
    if (tooBig) { send(413, bad('payload-too-large')); return; }
    let body = {};
    if (req.method === 'POST') {
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
      catch { send(400, bad('bad-json')); return; }
    }
    if (fs.existsSync(path.join(home, 'mock-core-legacy')) && (pathname === '/config' || pathname === '/config/apply' || pathname === '/access-code')) {
      send(404, bad('not-found'));
      return;
    }
    const disk = readDisk();
    if (req.method === 'GET' && pathname === '/status') { send(200, statusOf(disk)); return; }
    if (req.method === 'GET' && pathname === '/config') {
      const failConfigPath = path.join(home, 'mock-core-get-config-fail.json');
      try {
        if (fs.existsSync(failConfigPath)) {
          const spec = JSON.parse(fs.readFileSync(failConfigPath, 'utf8'));
          if (Number(spec.count) > 0) {
            spec.count = Number(spec.count) - 1;
            fs.writeFileSync(failConfigPath, JSON.stringify(spec));
            send(500, bad('write-failed'));
            return;
          }
        }
      } catch {}
      send(200, viewOf(disk));
      return;
    }
    if (req.method === 'POST' && pathname === '/refresh') { send(200, statusOf(disk)); return; }
    if (req.method === 'POST' && pathname === '/revoke') { send(200, statusOf(disk)); return; }
    if (req.method === 'POST' && pathname === '/keep-awake') {
      if (typeof body.enabled !== 'boolean') { send(400, bad('bad-request')); return; }
      const base = disk.exists && disk.config ? disk.config : active.config;
      const diskNext = Object.assign({}, base, { keepAwake: body.enabled });
      const snapshotNext = Object.assign({}, active.config, { keepAwake: body.enabled });
      const pendingOthers = diffFields(diskNext, snapshotNext).length > 0;
      const bytes = writeConfig(diskNext);
      // Runtime only changes keepAwake; with other pending disk fields the
      // kernel keeps activeRevision on the old snapshot and reports external-change.
      active = pendingOthers
        ? { bytes: active.bytes, revision: active.revision, config: snapshotNext }
        : { bytes: bytes, revision: sha(bytes), config: snapshotNext };
      send(200, Object.assign(statusOf(readDisk()), { keepAwake: { supported: false, enabled: body.enabled, active: false } }));
      return;
    }
    if (req.method === 'POST' && pathname === '/config') {
      const view = viewOf(disk);
      if (!disk.exists || !disk.config) { send(disk.exists ? 422 : 409, bad(disk.exists ? 'config-invalid' : 'config-missing')); return; }
      if (body.baseRevision !== disk.revision) { send(409, conflictPayload(view)); return; }
      const changes = body.changes;
      if (!isObj(changes) || !Object.keys(changes).length) { send(400, bad('bad-request')); return; }
      const editable = ['lanAccess', 'port', 'accessCodeEnabled', 'pairTtlMinutes', 'deviceMaxAgeDays', 'publicBaseUrls', 'publicLabels'];
      for (const k of Object.keys(changes)) {
        if (!editable.includes(k)) { send(400, bad('field-not-editable', { field: k })); return; }
      }
      const cur = disk.config;
      const next = Object.assign({}, cur);
      const changedKeys = [];
      if ('lanAccess' in changes) {
        if (lanAccessOf(cur.bind) === 'custom') { send(400, bad('validation-failed', { field: 'lanAccess', reason: 'not-allowed-value' })); return; }
        if (changes.lanAccess !== 'auto' && changes.lanAccess !== 'loopback') { send(400, bad('validation-failed', { field: 'lanAccess', reason: 'not-allowed-value' })); return; }
        const bind = changes.lanAccess === 'auto' ? ['auto'] : ['127.0.0.1'];
        if (JSON.stringify(bind) !== JSON.stringify(cur.bind)) { next.bind = bind; changedKeys.push('lanAccess'); }
      }
      if ('port' in changes) {
        const v = changes.port;
        if (!Number.isInteger(v) || v < 0 || v > 65535) { send(400, bad('validation-failed', { field: 'port', reason: 'range' })); return; }
        if (v !== cur.port) { next.port = v; changedKeys.push('port'); }
      }
      if ('accessCodeEnabled' in changes) {
        if (typeof changes.accessCodeEnabled !== 'boolean') { send(400, bad('validation-failed', { field: 'accessCodeEnabled', reason: 'type' })); return; }
        if (changes.accessCodeEnabled !== cur.accessCodeEnabled) { next.accessCodeEnabled = changes.accessCodeEnabled; changedKeys.push('accessCodeEnabled'); }
      }
      if ('pairTtlMinutes' in changes) {
        const v = changes.pairTtlMinutes;
        if (!Number.isInteger(v) || v < 1 || v > 10080) { send(400, bad('validation-failed', { field: 'pairTtlMinutes', reason: 'range' })); return; }
        if (v !== cur.pairTtlMinutes) { next.pairTtlMinutes = v; changedKeys.push('pairTtlMinutes'); }
      }
      if ('deviceMaxAgeDays' in changes) {
        const v = changes.deviceMaxAgeDays;
        if (!Number.isInteger(v) || v < 1 || v > 3650) { send(400, bad('validation-failed', { field: 'deviceMaxAgeDays', reason: 'range' })); return; }
        if (v !== cur.deviceMaxAgeDays) { next.deviceMaxAgeDays = v; changedKeys.push('deviceMaxAgeDays'); }
      }
      if ('publicBaseUrls' in changes) {
        const v = changes.publicBaseUrls;
        if (!Array.isArray(v) || v.length > 16) { send(400, bad('validation-failed', { field: 'publicBaseUrls', reason: 'type' })); return; }
        const out = [];
        for (const item of v) {
          let u;
          try { u = new URL(String(item)); } catch { send(400, bad('validation-failed', { field: 'publicBaseUrls', reason: 'format' })); return; }
          if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.host) { send(400, bad('validation-failed', { field: 'publicBaseUrls', reason: 'format' })); return; }
          if (!out.includes(u.origin)) out.push(u.origin);
        }
        if (JSON.stringify(out) !== JSON.stringify(cur.publicBaseUrls || [])) { next.publicBaseUrls = out; changedKeys.push('publicBaseUrls'); }
      }
      if ('publicLabels' in changes) {
        if (!isObj(changes.publicLabels)) { send(400, bad('validation-failed', { field: 'publicLabels', reason: 'type' })); return; }
        if (JSON.stringify(changes.publicLabels) !== JSON.stringify(cur.publicLabels || {})) { next.publicLabels = changes.publicLabels; changedKeys.push('publicLabels'); }
      }
      const need = changedKeys.filter((k) => {
        if (k === 'port' || k === 'lanAccess') return true;
        if (k === 'accessCodeEnabled') return cur.accessCodeEnabled === true && next.accessCodeEnabled === false;
        if (k === 'deviceMaxAgeDays') return next.deviceMaxAgeDays < cur.deviceMaxAgeDays;
        return false;
      });
      const confirm = Array.isArray(body.confirm) ? body.confirm : [];
      const missing = need.filter((k) => !confirm.includes(k));
      if (missing.length) { send(400, bad('confirmation-required', { details: { fields: missing } })); return; }
      if (!changedKeys.length) { send(200, { ok: true, changed: false, restartRequired: false, restartFields: [], liveApplied: [], view: view, config: view }); return; }
      const bytes = writeConfig(next);
      const newDisk = readDisk();
      const rFields = restartDiff(newDisk.config, active.config);
      const liveApplied = rFields.length ? [] : changedKeys.filter((k) => k !== 'port' && k !== 'lanAccess');
      if (!rFields.length) active = { bytes: bytes, revision: sha(bytes), config: Object.assign({}, newDisk.config) };
      const v = viewOf(newDisk);
      send(200, { ok: true, changed: true, restartRequired: rFields.length > 0, restartFields: rFields, liveApplied: liveApplied, view: v, config: v });
      return;
    }
    if (req.method === 'POST' && pathname === '/config/apply') {
      const view = viewOf(disk);
      if (!disk.exists) { send(409, bad('config-missing')); return; }
      if (!disk.config) { send(422, bad('config-invalid', { details: { parseError: disk.error } })); return; }
      if (body.baseRevision !== disk.revision) { send(409, conflictPayload(view)); return; }
      const diffs = diffFields(disk.config, active.config);
      if (!diffs.length) { send(200, { ok: true, changed: false, restartRequired: false, restartFields: [], liveApplied: [], view: view, config: view }); return; }
      const rFields = restartDiff(disk.config, active.config);
      const need = [];
      if (rFields.includes('port')) need.push('port');
      if (rFields.includes('lanAccess')) need.push('bind');
      if (rFields.includes('enabled')) need.push('enabled');
      if (disk.config.allowPublicAccessCode && !active.config.allowPublicAccessCode) need.push('allowPublicAccessCode');
      if (disk.config.deviceMaxAgeDays < active.config.deviceMaxAgeDays) need.push('deviceMaxAgeDays');
      if (!disk.config.accessCodeEnabled && active.config.accessCodeEnabled) need.push('accessCodeEnabled');
      const confirm = Array.isArray(body.confirm) ? body.confirm : [];
      const missing = need.filter((k) => !confirm.includes(k));
      if (missing.length) { send(400, bad('confirmation-required', { details: { fields: missing } })); return; }
      const liveApplied = [];
      if (!rFields.length) {
        active = { bytes: disk.bytes, revision: disk.revision, config: Object.assign({}, disk.config) };
        for (const k of diffs) if (!['bind', 'enabled', 'lanAccess', 'port', 'upstream', 'tunnelScript', 'tunnelPwsh', 'tunnels'].includes(k)) liveApplied.push(k);
      }
      const v = viewOf(readDisk());
      send(200, { ok: true, changed: true, restartRequired: rFields.length > 0, restartFields: rFields, liveApplied: liveApplied, view: v, config: v });
      return;
    }
    if (req.method === 'POST' && pathname === '/access-code') {
      const view = viewOf(disk);
      if (!disk.exists || !disk.config) { send(disk.exists ? 422 : 409, bad(disk.exists ? 'config-invalid' : 'config-missing')); return; }
      if (body.baseRevision !== disk.revision) { send(409, conflictPayload(view)); return; }
      const next = Object.assign({}, disk.config);
      if (body.action === 'regenerate') {
        next.accessCode = String(Math.floor(100000 + Math.random() * 900000));
      } else if (body.action === 'set') {
        if (typeof body.value !== 'string' || !/^\d{6}$/.test(body.value)) { send(400, bad('access-code-invalid')); return; }
        next.accessCode = body.value;
      } else { send(400, bad('bad-request')); return; }
      if (next.accessCode === disk.config.accessCode) { send(200, { ok: true, changed: false, restartRequired: false, restartFields: [], liveApplied: [], accessCode: view.accessCode, view: view, config: view }); return; }
      const bytes = writeConfig(next);
      active = { bytes: bytes, revision: sha(bytes), config: Object.assign({}, next) };
      const v = viewOf(readDisk());
      send(200, { ok: true, changed: true, restartRequired: false, restartFields: [], liveApplied: ['accessCode'], accessCode: v.accessCode, view: v, config: v });
      return;
    }
    send(404, bad('not-found'));
  });
});

let delayMs = 0;
try { delayMs = Number(fs.readFileSync(delayPath, 'utf8')) || 0; } catch {}
const boot = () => server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  try { fs.appendFileSync(path.join(process.env.DSH_HOME, 'mock-core-boots.log'), String(process.pid) + '\n'); } catch {}
  process.stdout.write(JSON.stringify({ ready: true, adminPort: addr.port, pid: process.pid, mock: true }) + '\n', () => {
    if (exitAfterReady) process.exit(9);
  });
});
if (delayMs > 0) setTimeout(boot, delayMs); else boot();
`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bootCount(home) {
  try {
    return fs.readFileSync(path.join(home, 'mock-core-boots.log'), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

function killProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

async function waitForStatus(h, wanted, tries = 80) {
  let stable = 0;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === wanted) {
        // A killed core can race an in-flight probe: the transport error also
        // surfaces as 503 before the wrapper has observed the child exit.
        // Require a second, slightly later 503 so callers (e.g. apply
        // recovery) only proceed once the core is known to be down.
        stable += 1;
        if (wanted !== 503 || stable >= 2) return res;
      } else {
        stable = 0;
      }
    } catch { stable = 0; /* keep polling */ }
    await delay(wanted === 503 ? 120 : 50);
  }
  throw new Error(`status did not become ${wanted}`);
}

function sha256(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

function request(port, { method = 'GET', path: requestPath = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(20000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const BASE_CONFIG = {
  enabled: true,
  port: 0,
  bind: ['127.0.0.1'],
  accessCodeEnabled: true,
  accessCode: '123456',
  pairTtlMinutes: 30,
  deviceMaxAgeDays: 30,
  logLevel: 'silent',
  publicBaseUrls: [],
  publicLabels: {},
  allowPublicAccessCode: false,
  tunnelScript: '',
  tunnelPwsh: '',
  keepAwake: false,
};

// A fail-injecting wrapper around the real core: fails the first N spawns
// before starting the real binary, for exercising relay rollback end to end.
function createFailWrapper(realCorePath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rc-core-wrapper-'));
  const scriptPath = path.join(dir, 'fail-wrapper.mjs');
  const source = [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `const REAL_CORE = ${JSON.stringify(realCorePath)};`,
    "const failPath = path.join(process.env.DSH_HOME, 'real-core-fail.json');",
    "try {",
    "  if (fs.existsSync(failPath)) {",
    "    const spec = JSON.parse(fs.readFileSync(failPath, 'utf8'));",
    "    if (spec && Number(spec.count) > 0) {",
    "      spec.count = Number(spec.count) - 1;",
    "      fs.writeFileSync(failPath, JSON.stringify(spec));",
    "      process.stderr.write('injected real-core startup failure\\n');",
    "      process.exit(9);",
    "    }",
    "  }",
    "} catch {}",
    "const child = spawn(REAL_CORE, [], { stdio: 'inherit', env: process.env, windowsHide: true });",
    "for (const sig of ['SIGTERM', 'SIGINT']) {",
    "  try { process.on(sig, () => { try { child.kill(sig); } catch {} }); } catch {}",
    "}",
    "child.on('exit', (code) => { process.exit(code == null ? 0 : code); });",
  ].join('\n');
  fs.writeFileSync(scriptPath, source);
  return {
    scriptPath,
    cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

async function startHarness({ corePath, config = BASE_CONFIG, legacy = false, noCache = false, rawConfig = null, recovery = false, recoveryBaseMs = null, recoveryStableMs = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rc-config-api-'));
  if (legacy) fs.writeFileSync(path.join(home, 'mock-core-legacy'), '1');
  if (noCache) fs.writeFileSync(path.join(home, 'mock-core-no-cache'), '1');
  // The base directory the current layout keeps every document in. The mock
  // core derives the same path from DSH_HOME, just like the real kernel.
  fs.mkdirSync(path.join(home, 'remote-control'), { recursive: true });
  const configPath = path.join(home, 'remote-control', 'config.json');
  if (rawConfig !== null) {
    fs.writeFileSync(configPath, rawConfig);
  } else if (config) {
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, updatedAt: '2026-01-01T00:00:00.000Z', config }, null, 2) + '\n');
  }
  let actualCorePath = corePath;
  if (!actualCorePath) {
    actualCorePath = path.join(home, 'mock-core.mjs');
    fs.writeFileSync(actualCorePath, MOCK_CORE_SOURCE);
  }
  // Core recovery is opt-in per harness: the older cases describe the
  // "stays down until apply" behaviour, while the recovery cases switch the
  // rebuild on and can shorten its backoff.
  const envOverrides = { DSH_REMOTE_CORE_RESTART_ATTEMPTS: recovery ? '5' : '0' };
  if (recovery && recoveryBaseMs !== null) envOverrides.DSH_REMOTE_CORE_RESTART_BASE_MS = String(recoveryBaseMs);
  if (recovery && recoveryStableMs !== null) envOverrides.DSH_REMOTE_CORE_RESTART_STABLE_MS = String(recoveryStableMs);
  const envKeys = ['DSH_HOME', 'DSH_REMOTE_CORE', ...Object.keys(envOverrides)];
  const savedEnv = {};
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.DSH_HOME = home;
  process.env.DSH_REMOTE_CORE = actualCorePath;
  Object.assign(process.env, envOverrides);

  const handlers = new Map();
  const routes = [];
  let hostPort = 0;
  let lifecycle = null;
  let dispose = null;
  const webServer = {
    get port() { return hostPort; },
    getOrigin: () => `http://127.0.0.1:${hostPort}`,
    register(route) {
      routes.push(route);
      handlers.set(route.path, route.handler);
      return () => handlers.delete(route.path);
    },
  };
  const ctx = {
    webServer,
    connection: { authenticatedUrl: (base) => `${base}/?token=mock-ticket` },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    effect: (fn) => { lifecycle = fn; },
  };
  const hostServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const handler = handlers.get(pathname);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('host route not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
  hostPort = hostServer.address().port;
  dispose = apply(ctx, {});

  let ready = null;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await request(hostPort, { path: `${NS}/status` });
      if (res.status === 200) { ready = JSON.parse(res.body); break; }
    } catch { /* core still starting */ }
    await delay(100);
  }
  if (!ready) {
    try { dispose(); } catch { /* ignore */ }
    throw new Error('mock core did not become ready');
  }
  const origin = `http://127.0.0.1:${hostPort}`;
  const gate = {
    'x-dsh-remote-control': '1',
    origin,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
  const cleanup = async () => {
    try { dispose?.(); } catch { /* ignore */ }
    try { lifecycle?.(); } catch { /* ignore */ }
    try { hostServer.close(); } catch { /* ignore */ }
    await delay(150);
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  return {
    home,
    configPath,
    hostPort,
    origin,
    routes,
    handlers,
    ready,
    gate,
    cleanup,
    dispose,
    postBody(baseRevision, changes, extra = {}) {
      return JSON.stringify({ baseRevision, changes, ...extra });
    },
  };
}

test('config API: route declarations, gates, GET passthrough and status fields', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    assert.equal(h.routes.length, 11);
    for (const routePath of CONFIG_PATHS) {
      const route = h.routes.find((r) => r.path === routePath);
      assert.ok(route, `${routePath} should be registered`);
      assert.equal(route.auth, 'required', `${routePath} must require DSH authentication`);
    }
    for (const route of h.routes) {
      if (CONFIG_PATHS.includes(route.path)) continue;
      assert.equal(route.auth, 'anonymous', `${route.path} keeps its legacy auth`);
      assert.ok(!route.path.startsWith('/__remote_ui__/') || route.path === '/__remote_ui__/dirs');
    }

    // Existing /status stays anonymous, waits for the core and passes new fields
    // through while adding QR SVGs + adminPath.
    let res = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(res.status, 200);
    const status = JSON.parse(res.body);
    for (const key of ['configState', 'issues', 'accessCodeUsable', 'accessCodePublic', 'allowPublicAccessCode', 'requestedPort', 'effectivePort', 'portFallback', 'upstreamSource']) {
      assert.ok(Object.hasOwn(status, key), `status should pass through ${key}`);
    }
    assert.equal(status.adminPath, `${NS}/admin`);
    assert.match(status.addresses[0].qrSvg || '', /^<svg/);
    assert.equal(status.configState.state, 'in-sync');
    assert.equal(status.pid, h.ready.pid);

    // GET /config requires the custom header (even for reads) and loopback Host.
    res = await request(h.hostPort, { path: `${NS}/config` });
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error.code, 'missing-csrf-header');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['access-control-allow-origin'], undefined);

    res = await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } });
    assert.equal(res.status, 200, res.body);
    const view = JSON.parse(res.body);
    assert.equal(view.ok, true);
    assert.equal(view.apiVersion, 1);
    assert.equal(view.state, 'in-sync');
    assert.equal(view.values.port, 0);
    assert.equal(view.values.pairTtlMinutes, 30);
    assert.equal(view.readOnly.bind[0], '127.0.0.1');
    assert.match(view.revision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(view.revision, view.activeRevision);
    assert.equal(view.revision, sha256(fs.readFileSync(h.configPath)));
    assert.equal(view.accessCode.configured, true);
    assert.equal(res.body.includes('123456'), false, 'GET /config must not reveal the access code');

    // localhost + matching Origin is an accepted loopback authority.
    res = await request(h.hostPort, {
      path: `${NS}/config`,
      headers: {
        host: `localhost:${h.hostPort}`,
        'x-dsh-remote-control': '1',
        origin: `http://localhost:${h.hostPort}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    assert.equal(res.status, 200, res.body);

    const validBody = h.postBody(view.revision, { pairTtlMinutes: 30 });
    const cases = [
      [{ headers: { ...h.gate, 'x-dsh-remote-control': undefined }, body: validBody }, 403, 'missing-csrf-header'],
      [{ headers: { ...h.gate, host: `evil.example:${h.hostPort}` }, body: validBody }, 403, 'forbidden-host'],
      [{ headers: { ...h.gate, host: `127.0.0.1:${h.hostPort + 1}` }, body: validBody }, 403, 'forbidden-host'],
      [{ headers: { ...h.gate, host: `192.168.1.20:${h.hostPort}` }, body: validBody }, 403, 'forbidden-host'],
      [{ headers: { ...h.gate, origin: 'http://evil.example' }, body: validBody }, 403, 'forbidden-origin'],
      [{ headers: { ...h.gate, origin: `http://127.0.0.1:${h.hostPort + 1}` }, body: validBody }, 403, 'forbidden-origin'],
      [{ headers: { ...h.gate, 'sec-fetch-site': 'cross-site' }, body: validBody }, 403, 'forbidden-origin'],
      [{ headers: { ...h.gate, 'sec-fetch-site': 'same-site' }, body: validBody }, 403, 'forbidden-origin'],
      // No Origin and no Sec-Fetch-Site on a write: rejected per §6.1.
      [{ headers: { ...h.gate, origin: undefined, 'sec-fetch-site': undefined }, body: validBody }, 403, 'forbidden-origin'],
      [{ headers: { ...h.gate, 'content-type': 'text/plain' }, body: validBody }, 415, 'unsupported-media-type'],
      [{ headers: { ...h.gate, 'content-type': 'application/json; charset=utf-8' }, body: validBody }, 200, null],
      [{ headers: h.gate, body: JSON.stringify({ baseRevision: view.revision, changes: { pairTtlMinutes: 30 }, extra: true }) }, 400, 'bad-request'],
      [{ headers: h.gate, body: '{"baseRevision":' }, 400, 'bad-json'],
      [{ headers: h.gate, body: '{"x":"' + 'a'.repeat(33000) + '"}' }, 413, 'payload-too-large'],
      [{ headers: h.gate, body: JSON.stringify({ baseRevision: 'sha256:xyz', changes: { port: 1 } }) }, 400, 'bad-request'],
      [{ headers: h.gate, body: JSON.stringify({ baseRevision: view.revision, changes: {} }) }, 400, 'bad-request'],
    ];
    for (const [opts, expectedStatus, expectedCode] of cases) {
      const headers = { ...opts.headers };
      for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
      const r = await request(h.hostPort, { method: 'POST', path: `${NS}/config`, headers, body: opts.body });
      assert.equal(r.status, expectedStatus, `case ${JSON.stringify(opts.headers)} -> ${r.body.slice(0, 160)}`);
      if (expectedCode) assert.equal(JSON.parse(r.body).error.code, expectedCode);
      if (expectedStatus === 403 || expectedStatus === 415 || expectedStatus === 413) {
        assert.equal(r.headers['access-control-allow-origin'], undefined);
      }
    }

    // Missing Origin is allowed on reads; writes need Sec-Fetch-Site: same-origin.
    const { origin: _omittedOrigin, ...noOriginGate } = h.gate;
    res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/config`,
      headers: { ...noOriginGate, 'sec-fetch-site': 'same-origin' },
      body: validBody,
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).changed, false);

    // Method guards and no CORS preflight.
    res = await request(h.hostPort, { path: `${NS}/config/apply` });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    res = await request(h.hostPort, { method: 'PUT', path: `${NS}/config`, headers: h.gate, body: '{}' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET, POST');
    res = await request(h.hostPort, { method: 'OPTIONS', path: `${NS}/config` });
    assert.equal(res.status, 405);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  } finally {
    await h.cleanup();
  }
});

test('config API: save/apply/access-code passthrough, conflicts, live writes and cache', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body, headers = h.gate) => request(h.hostPort, { method: 'POST', path: routePath, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const diskBytes = () => fs.readFileSync(h.configPath);
    const diskCfg = () => JSON.parse(diskBytes().toString('utf8')).config;
    const logPath = path.join(h.home, 'mock-admin.log');

    let view = await getView();
    const originalBytes = diskBytes();
    const originalPid = h.ready.pid;

    // Node-side optimistic lock precheck: stale baseRevision -> 409 with a fresh
    // view, without forwarding the write to the kernel.
    fs.writeFileSync(logPath, '');
    let res = await post(`${NS}/config`, { baseRevision: 'sha256:' + '0'.repeat(64), changes: { pairTtlMinutes: 60 } });
    assert.equal(res.status, 409);
    let body = JSON.parse(res.body);
    assert.equal(body.error.code, 'config-conflict');
    assert.equal(body.error.details.revision, view.revision);
    assert.equal(body.error.details.state, 'in-sync');
    assert.ok(Array.isArray(body.error.details.pendingFields));
    assert.ok(body.config && typeof body.config === 'object', '409 should carry a fresh ConfigView');
    assert.deepEqual(diskBytes(), originalBytes);
    assert.equal(fs.readFileSync(logPath, 'utf8').includes('POST /config'), false, 'stale save must not reach kernel write');

    // Kernel validation errors pass through unchanged.
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 70000 }, confirm: ['port'] });
    assert.equal(res.status, 400);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'validation-failed');
    assert.equal(body.error.field, 'port');
    assert.equal(body.error.reason, 'range');
    assert.deepEqual(diskBytes(), originalBytes);

    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { enabled: false } });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.code, 'field-not-editable');
    assert.equal(JSON.parse(res.body).error.field, 'enabled');

    for (const [changes, field] of [[{ keepAwake: true }, 'keepAwake'], [{ accessCode: '000000' }, 'accessCode']]) {
      res = await post(`${NS}/config`, { baseRevision: view.revision, changes });
      assert.equal(res.status, 400);
      body = JSON.parse(res.body);
      assert.equal(body.error.code, 'field-not-editable');
      assert.equal(body.error.field, field);
    }

    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18766 } });
    assert.equal(res.status, 400);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'confirmation-required');
    assert.deepEqual(body.error.details.fields, ['port']);
    assert.deepEqual(diskBytes(), originalBytes);

    res = await post(`${NS}/config`, { baseRevision: 'missing', changes: { pairTtlMinutes: 30 } });
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).error.code, 'config-conflict');

    // Live save: no restart, activeRevision follows the new file bytes.
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 60 } });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.changed, true);
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, false);
    assert.deepEqual(body.restartFields, []);
    assert.equal(body.config.values.pairTtlMinutes, 60);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.activeRevision, body.config.revision);
    assert.equal(diskCfg().pairTtlMinutes, 60);
    view = body.config;

    res = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(JSON.parse(res.body).pid, originalPid, 'live save must not restart the core');

    // Saving the same value again is a no-op.
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 60 } });
    assert.equal(res.status, 200);
    body = JSON.parse(res.body);
    assert.equal(body.changed, false);
    assert.equal(body.restarted, false);

    // Access code: set succeeds without echoing the value; invalid stays 400.
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321' });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.restarted, false);
    assert.deepEqual(body.accessCode, { configured: true, length: 6, format: 'digits6' });
    assert.equal(res.body.includes('654321'), false, 'access-code response must not echo the value');
    assert.equal(diskCfg().accessCode, '654321');
    view = await getView();
    assert.equal(JSON.stringify(view).includes('654321'), false, 'GET /config must not reveal the access code');

    // Optional confirm[] is accepted on /access-code (core validates pending impacts).
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321', confirm: ['bind', 'port'] });
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).changed, false);
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321', confirm: 'bind' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.code, 'bad-request');

    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '12345' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.code, 'access-code-invalid');
    assert.equal(res.body.includes('12345'), false);

    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'regenerate', value: '123456' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.code, 'bad-request');

    fs.writeFileSync(logPath, '');
    res = await post(`${NS}/access-code`, { baseRevision: 'sha256:' + 'f'.repeat(64), action: 'regenerate' });
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).error.code, 'config-conflict');
    assert.equal(fs.readFileSync(logPath, 'utf8').includes('POST /access-code'), false);

    // Apply with no external difference is a no-op.
    res = await post(`${NS}/config/apply`, { baseRevision: view.revision });
    assert.equal(res.status, 200);
    body = JSON.parse(res.body);
    assert.equal(body.changed, false);
    assert.equal(body.restarted, false);

    // External live hand-edit: detected via GET /config and applied live.
    const edited = JSON.parse(diskBytes().toString('utf8'));
    edited.config.pairTtlMinutes = 45;
    const editedBytes = Buffer.from(JSON.stringify(edited, null, 2) + '\n');
    fs.writeFileSync(h.configPath, editedBytes);
    view = await getView();
    assert.equal(view.state, 'external-change');
    assert.ok(view.pendingFields.includes('pairTtlMinutes'));
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(editedBytes) });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.changed, true);
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, false);
    assert.ok(body.liveApplied.includes('pairTtlMinutes'));
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.values.pairTtlMinutes, 45);

    // External restart-class hand-edit: apply needs confirm and restarts core.
    const portEdit = JSON.parse(diskBytes().toString('utf8'));
    portEdit.config.port = 18765;
    const portBytes = Buffer.from(JSON.stringify(portEdit, null, 2) + '\n');
    fs.writeFileSync(h.configPath, portBytes);
    view = await getView();
    assert.equal(view.state, 'external-change');
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(portBytes) });
    assert.equal(res.status, 400);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'confirmation-required');
    assert.ok(body.error.details.fields.includes('port'));
    assert.deepEqual(diskBytes(), portBytes, 'unconfirmed apply must not write');

    res = await post(`${NS}/config/apply`, { baseRevision: sha256(portBytes), confirm: ['port'] });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.changed, true);
    assert.equal(body.restartRequired, true);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.values.port, 18765);
    assert.equal(body.config.activeRevision, body.config.revision);
    const afterApplyStatus = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.notEqual(afterApplyStatus.pid, originalPid, 'apply with restart field must spawn a new core');

    // Kernel-side error forwarding: apply on a missing file -> 409 config-missing.
    const goodBytes = diskBytes();
    fs.rmSync(h.configPath);
    res = await post(`${NS}/config/apply`, { baseRevision: 'missing' });
    assert.equal(res.status, 409, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'config-missing');
    fs.writeFileSync(h.configPath, goodBytes);

    // Invalid JSON on disk: GET /config reports invalid; writes forward 422.
    const invalidBytes = Buffer.from('{ "version": 1, "config": { "port": ');
    fs.writeFileSync(h.configPath, invalidBytes);
    view = await getView();
    assert.equal(view.state, 'invalid');
    assert.ok(view.parseError);
    res = await post(`${NS}/config`, { baseRevision: sha256(invalidBytes), changes: { pairTtlMinutes: 31 } });
    assert.equal(res.status, 422, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'config-invalid');
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(invalidBytes) });
    assert.equal(res.status, 422, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'config-invalid');
    fs.writeFileSync(h.configPath, goodBytes);
  } finally {
    await h.cleanup();
  }
});

test('config API: restart rollback restores lastAppliedBytes, keeps rejected bytes and refreshes cache', { timeout: 90000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const getStatus = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    const post = (routePath, body, headers = h.gate) => request(h.hostPort, { method: 'POST', path: routePath, headers, body: JSON.stringify(body) });
    const diskBytes = () => fs.readFileSync(h.configPath);
    const diskCfg = () => JSON.parse(diskBytes().toString('utf8')).config;
    const failNext = () => fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 1 }));

    // Pre-rollback live changes: keepAwake (legacy route), access code and a
    // live config field must all be part of the cached lastAppliedBytes.
    let res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/keep-awake`,
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(diskCfg().keepAwake, true);

    let view = await getView();
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321' });
    assert.equal(res.status, 200, res.body);
    view = await getView();
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 45 } });
    assert.equal(res.status, 200, res.body);
    view = await getView();

    // First restart succeeds: new process, state in-sync, live values retained.
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18765 }, confirm: ['port'] });
    assert.equal(res.status, 200, res.body);
    let body = JSON.parse(res.body);
    assert.equal(body.restarted, true);
    assert.equal(body.restartRequired, true);
    assert.deepEqual(body.restartFields, ['port']);
    assert.equal(body.config.values.port, 18765);
    assert.equal(body.config.state, 'in-sync');
    let status = await getStatus();
    const pidAfterFirstRestart = status.pid;
    assert.notEqual(pidAfterFirstRestart, h.ready.pid);
    assert.equal(diskCfg().keepAwake, true);
    assert.equal(diskCfg().accessCode, '654321');
    assert.equal(diskCfg().pairTtlMinutes, 45);

    // Failed restart: rejected bytes saved, cached bytes restored atomically,
    // old config restarted and reported as 502 restart-failed rolledBack:true.
    view = await getView();
    const bytesBeforeFailure = diskBytes();
    failNext();
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18766 }, confirm: ['port'] });
    assert.equal(res.status, 502, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, true);
    assert.equal(body.error.details.reason, 'exit');
    assert.equal(body.error.details.configPath, h.configPath);
    assert.ok(body.error.details.rejectedPath, 'rejected copy path must be reported');
    const rejected1 = body.error.details.rejectedPath;
    assert.match(path.basename(rejected1), /^config\.rejected-\d{8}-\d{6}\.json$/);
    assert.equal(
      path.dirname(rejected1),
      path.join(path.dirname(h.configPath), 'backups'),
      'the rejected copy joins the core-owned snapshots in backups/',
    );
    assert.ok(fs.existsSync(rejected1));
    assert.deepEqual(diskBytes(), bytesBeforeFailure, 'rollback must restore cached bytes exactly');
    assert.deepEqual(JSON.parse(fs.readFileSync(rejected1, 'utf8')).config.port, 18766);
    assert.equal(diskCfg().port, 18765);
    assert.equal(diskCfg().keepAwake, true, 'rollback must keep the latest keepAwake');
    assert.equal(diskCfg().accessCode, '654321', 'rollback must keep the latest access code');
    assert.equal(diskCfg().pairTtlMinutes, 45);
    assert.ok(body.config, 'restart-failed should carry the rolled-back ConfigView');
    assert.equal(body.config.values.port, 18765);
    assert.equal(body.config.state, 'in-sync');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(rejected1).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(`${h.configPath}.pending-rollback`), false);
    status = await getStatus();
    assert.equal(status.running, true);
    assert.notEqual(status.pid, pidAfterFirstRestart);
    assert.equal(status.configState.state, 'in-sync');

    // Toggle keepAwake again; the cache refresh after /keep-awake must be
    // visible to the next rollback too.
    res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/keep-awake`,
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(diskCfg().keepAwake, false);
    view = await getView();
    const bytesBeforeSecond = diskBytes();
    failNext();
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18767 }, confirm: ['port'] });
    assert.equal(res.status, 502, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.error.details.rolledBack, true);
    assert.deepEqual(diskBytes(), bytesBeforeSecond);
    assert.equal(diskCfg().keepAwake, false);
    assert.equal(diskCfg().port, 18765);

    // Failed external apply: rejected file preserves the hand edit and the
    // restored config can be re-applied by copying the rejected copy back.
    view = await getView();
    const bytesBeforeApply = diskBytes();
    const handEdited = JSON.parse(bytesBeforeApply.toString('utf8'));
    handEdited.config.port = 18767;
    const handEditedBytes = Buffer.from(JSON.stringify(handEdited, null, 2) + '\n');
    fs.writeFileSync(h.configPath, handEditedBytes);
    failNext();
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(handEditedBytes), confirm: ['port'] });
    assert.equal(res.status, 502, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, true);
    assert.ok(body.error.details.rejectedPath);
    const rejected2 = body.error.details.rejectedPath;
    assert.deepEqual(diskBytes(), bytesBeforeApply, 'failed apply restores lastAppliedBytes');
    assert.deepEqual(fs.readFileSync(rejected2), handEditedBytes, 'rejected copy preserves the hand edit bytes');

    fs.copyFileSync(rejected2, h.configPath);
    const retryBytes = fs.readFileSync(h.configPath);
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(retryBytes), confirm: ['port'] });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.restarted, true);
    assert.equal(body.config.values.port, 18767);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(diskCfg().port, 18767);

    // During a restart, /status waits for the new generation instead of
    // returning a false 503.
    fs.writeFileSync(path.join(h.home, 'mock-core-delay-ms'), '400');
    view = await getView();
    const beforeSlowRestart = await getStatus();
    const pendingSave = post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18768 }, confirm: ['port'] });
    await delay(120);
    const started = Date.now();
    const statusDuring = await request(h.hostPort, { path: `${NS}/status` });
    const waited = Date.now() - started;
    assert.equal(statusDuring.status, 200, statusDuring.body.slice(0, 160));
    const waitedStatus = JSON.parse(statusDuring.body);
    assert.notEqual(waitedStatus.pid, beforeSlowRestart.pid);
    assert.ok(waited >= 100, `status should have waited for restart (waited ${waited}ms)`);
    res = await pendingSave;
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).restarted, true);
    fs.rmSync(path.join(h.home, 'mock-core-delay-ms'), { force: true });
  } finally {
    await h.cleanup();
  }
});

test('config API: without cached lastAppliedBytes a failed restart does not pretend to roll back', { timeout: 60000 }, async () => {
  const h = await startHarness({ noCache: true });
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const view = await getView();
    assert.equal(view.state, 'in-sync');
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 2 }));
    const res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/config`,
      headers: h.gate,
      body: JSON.stringify({ baseRevision: view.revision, changes: { port: 18766 }, confirm: ['port'] }),
    });
    assert.equal(res.status, 502, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'exit');
    assert.ok(body.error.details.rejectedPath);
    const rejected = JSON.parse(fs.readFileSync(body.error.details.rejectedPath, 'utf8'));
    assert.equal(rejected.config.port, 18766);
    assert.equal(JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config.port, 18766, 'no cache means the new bytes stay on disk');
    assert.equal(fs.existsSync(`${h.configPath}.pending-rollback`), false);
    const statusRes = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(statusRes.status, 503);
  } finally {
    await h.cleanup();
  }
});

test('config API: cache refresh failure blocks rollback of stale bytes (M2)', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    let view = await getView();
    let res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321' });
    assert.equal(res.status, 200, res.body);
    view = await getView();

    // The relay's post-keep-awake cache refresh hits failing GET /config calls
    // for the rest of this scenario (including the GET after keep-awake).
    fs.writeFileSync(path.join(h.home, 'mock-core-get-config-fail.json'), JSON.stringify({ count: 100 }));
    res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/keep-awake`,
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 200, res.body);
    const afterAwake = JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config;
    assert.equal(afterAwake.keepAwake, true);
    assert.equal(afterAwake.accessCode, '654321');
    const afterAwakeBytes = fs.readFileSync(h.configPath);

    // Restart failure after an unverified refresh: never restore the stale cache.
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 1 }));
    res = await post(`${NS}/config`, { baseRevision: sha256(afterAwakeBytes), changes: { port: 18766 }, confirm: ['port'] });
    assert.equal(res.status, 502, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'cache-unverified');
    assert.equal(body.error.details.configPath, h.configPath);
    assert.ok(body.error.details.rejectedPath);
    assert.ok(fs.existsSync(body.error.details.rejectedPath));
    const diskAfter = JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config;
    assert.equal(diskAfter.port, 18766);
    assert.equal(diskAfter.keepAwake, true, 'stale rollback must not drop the new keepAwake');
    assert.equal(diskAfter.accessCode, '654321', 'stale rollback must not revive an old access code');
    const rejected = JSON.parse(fs.readFileSync(body.error.details.rejectedPath, 'utf8')).config;
    assert.equal(rejected.port, 18766);
    assert.equal(rejected.keepAwake, true);
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 503);
  } finally {
    await h.cleanup();
  }
});

test('config API: keep-awake does not cache pending external edits (M5)', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    const doc = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    doc.config.bind = ['0.0.0.0'];
    fs.writeFileSync(h.configPath, Buffer.from(JSON.stringify(doc, null, 2) + '\n'));
    let view = await getView();
    assert.equal(view.state, 'external-change');
    assert.ok(view.pendingFields.includes('bind'));

    // Mock reproduces the new M5 shape: activeRevision stays on the old snapshot
    // while revision is the new disk bytes; caching must be invalidated so a
    // stale cache is never restored.
    const res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/keep-awake`,
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 200, res.body);
    view = await getView();
    assert.equal(view.state, 'external-change');
    assert.notEqual(view.activeRevision, view.revision);

    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 1 }));
    const save = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18766 }, confirm: ['port'] });
    assert.equal(save.status, 502, save.body);
    const body = JSON.parse(save.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'cache-unverified');
    assert.ok(body.error.details.rejectedPath);
    const cfg = JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config;
    assert.deepEqual(cfg.bind, ['0.0.0.0'], 'pending external bind must never be silently applied by a stale rollback');
    assert.equal(cfg.port, 18766);
    assert.equal(cfg.keepAwake, true);
    const rejected = JSON.parse(fs.readFileSync(body.error.details.rejectedPath, 'utf8')).config;
    assert.deepEqual(rejected.bind, ['0.0.0.0']);
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 503);
  } finally {
    await h.cleanup();
  }
});

test('config API: apply is the recovery entry for a stopped core; other routes stay 503', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    const view = await getView();
    const bytesBefore = fs.readFileSync(h.configPath);
    let statusRes = await request(h.hostPort, { path: `${NS}/status` });
    const oldStatus = JSON.parse(statusRes.body);
    killProcess(oldStatus.pid);
    await waitForStatus(h, 503);

    let res = await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } });
    assert.equal(res.status, 503, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'core-unavailable');
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 31 } });
    assert.equal(res.status, 503, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'core-unavailable');
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'regenerate' });
    assert.equal(res.status, 503, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'core-unavailable');
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 503, 'non-apply routes must not start the core');
    assert.deepEqual(fs.readFileSync(h.configPath), bytesBefore);

    // Recovery success ignores stale baseRevision and starts from current disk.
    res = await post(`${NS}/config/apply`, { baseRevision: 'missing' });
    assert.equal(res.status, 200, res.body);
    let body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.changed, false);
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.values.pairTtlMinutes, 30);
    assert.deepEqual(fs.readFileSync(h.configPath), bytesBefore, 'recovery must not rewrite config');
    statusRes = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(statusRes.status, 200, statusRes.body);
    const newStatus = JSON.parse(statusRes.body);
    assert.notEqual(newStatus.pid, oldStatus.pid);
    assert.equal(newStatus.running, true);

    // Recovery start failure -> structured recovery-failed; retry succeeds.
    const view2 = await getView();
    killProcess(newStatus.pid);
    await waitForStatus(h, 503);
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 1 }));
    res = await post(`${NS}/config/apply`, { baseRevision: view2.revision });
    assert.equal(res.status, 502, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'recovery-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'exit');
    assert.equal(body.error.details.configPath, h.configPath);
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 503);
    res = await post(`${NS}/config/apply`, { baseRevision: 'missing' });
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).restarted, true);
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 200);
  } finally {
    await h.cleanup();
  }
});

test('config API: apply recovery reports invalid disk as recovery-failed and restarts out of safe mode', { timeout: 60000 }, async () => {
  const h = await startHarness();
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    const goodBytes = fs.readFileSync(h.configPath);
    const status = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(status.pid);
    await waitForStatus(h, 503);

    const badBytes = Buffer.from('{ "version": 1, "config": { "port": ');
    fs.writeFileSync(h.configPath, badBytes);
    let res = await post(`${NS}/config/apply`, { baseRevision: sha256(badBytes) });
    assert.equal(res.status, 422, res.body);
    let body = JSON.parse(res.body);
    assert.equal(body.error.code, 'recovery-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'invalid');
    assert.equal(body.error.details.configPath, h.configPath);
    assert.ok(body.config);
    assert.equal(body.config.state, 'invalid');
    assert.ok(body.config.parseError);

    fs.writeFileSync(h.configPath, goodBytes);
    const view = await getView();
    assert.equal(view.state, 'external-change');
    res = await post(`${NS}/config/apply`, {
      baseRevision: sha256(goodBytes),
      confirm: ['port', 'bind', 'enabled', 'lanAccess', 'allowPublicAccessCode', 'accessCodeEnabled', 'deviceMaxAgeDays'],
    });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    const after = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.equal(after.running, true);
  } finally {
    await h.cleanup();
  }
});

test('config API: kernel without config routes maps 404/405 to 501 and old routes still work', { timeout: 60000 }, async () => {
  const h = await startHarness({ legacy: true });
  try {
    let res = await request(h.hostPort, {
      path: `${NS}/config`,
      headers: { 'x-dsh-remote-control': '1' },
    });
    assert.equal(res.status, 501, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'unsupported-config-api');

    const statusRes = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(statusRes.status, 200, statusRes.body.slice(0, 160));
    const status = JSON.parse(statusRes.body);
    assert.equal(status.running, true);
    const revision = 'sha256:' + 'a'.repeat(64);
    res = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/config`,
      headers: h.gate,
      body: JSON.stringify({ baseRevision: revision, changes: { pairTtlMinutes: 30 } }),
    });
    assert.equal(res.status, 501, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'unsupported-config-api');

    res = await request(h.hostPort, { path: `${NS}/doctor` });
    assert.equal(res.status, 200, res.body.slice(0, 160));
    const doctor = JSON.parse(res.body);
    // The mock DSH answers `/` with 404: a reachable server returning an HTTP
    // error is reported as upstream.http (fail), never as a healthy upstream.
    const upstreamItem = doctor.items.find((item) => item.id === 'upstream');
    assert.ok(upstreamItem, 'doctor reports the upstream check');
    assert.equal(upstreamItem.code, 'upstream.http');
    assert.equal(upstreamItem.status, 'fail');
    assert.equal(upstreamItem.params.status, 404);
    assert.equal(doctor.ok, false);
    // Empty devices/public entries are informational, not warnings/failures.
    const pairingItem = doctor.items.find((item) => item.id === 'pairing');
    const publicItem = doctor.items.find((item) => item.id === 'public');
    assert.equal(pairingItem.code, 'pairing.empty');
    assert.equal(pairingItem.status, 'info');
    assert.equal(publicItem.code, 'public.missing');
    assert.equal(publicItem.status, 'info');
    assert.equal(doctor.items.some((item) => item.status === 'warn'), false);
  } finally {
    await h.cleanup();
  }
});

test('config API: real rebuilt core end-to-end (optional via DSH_RC_REAL_CORE)', { timeout: 90000 }, async (t) => {
  const realCore = process.env.DSH_RC_REAL_CORE;
  if (!realCore || !fs.existsSync(realCore)) {
    t.skip('set DSH_RC_REAL_CORE to a rebuilt core binary to run the real-core check');
    return;
  }
  const h = await startHarness({ corePath: realCore });
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const getStatus = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });

    let view = await getView();
    assert.equal(view.apiVersion, 1);
    assert.equal(view.state, 'in-sync');
    assert.equal(view.revision, view.activeRevision);
    // The real core exposes its pid through the tunnel status parentPid (the
    // public /status schema has no top-level pid field).
    const corePid = async () => {
      const s = await getStatus();
      return s?.tunnel?.parentPid ?? s?.tunnels?.[0]?.parentPid;
    };
    const pid0 = await corePid();
    assert.ok(Number.isInteger(pid0) && pid0 > 0, 'real core should report its pid via tunnel.parentPid');

    // Live field: no restart, PID unchanged.
    let res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 55 } });
    assert.equal(res.status, 200, res.body);
    let body = JSON.parse(res.body);
    assert.equal(body.changed, true);
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, false);
    assert.equal(body.config.values.pairTtlMinutes, 55);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(await corePid(), pid0);

    // Restart field: new core process, activeRevision catches up.
    view = await getView();
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18765 }, confirm: ['port'] });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.restartRequired, true);
    assert.equal(body.restarted, true);
    assert.ok(body.restartFields.includes('port'));
    assert.equal(body.config.values.port, 18765);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.revision, body.config.activeRevision);
    assert.notEqual(await corePid(), pid0);

    // Access code write does not echo the value.
    view = await getView();
    res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321' });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.body.includes('654321'), false);
    body = JSON.parse(res.body);
    assert.deepEqual(body.accessCode, { configured: true, length: 6, format: 'digits6' });
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, false);

    // External live hand-edit is reported and applied without a restart.
    const doc = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    doc.config.pairTtlMinutes = 25;
    const bytes = Buffer.from(JSON.stringify(doc, null, 2) + '\n');
    fs.writeFileSync(h.configPath, bytes);
    view = await getView();
    assert.equal(view.state, 'external-change');
    assert.ok(view.pendingFields.includes('pairTtlMinutes'));
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(bytes) });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.changed, true);
    assert.equal(body.restartRequired, false);
    assert.equal(body.restarted, false);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.values.pairTtlMinutes, 25);

    // Invalid file at runtime: GET reports invalid and writes forward 422.
    const validBytes = fs.readFileSync(h.configPath);
    fs.writeFileSync(h.configPath, Buffer.from('{ "version": 1, "config": { "port": '));
    const badBytes = fs.readFileSync(h.configPath);
    view = await getView();
    assert.equal(view.state, 'invalid');
    assert.ok(view.parseError);
    res = await post(`${NS}/config`, { baseRevision: sha256(badBytes), changes: { pairTtlMinutes: 26 } });
    assert.equal(res.status, 422, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'config-invalid');
    fs.writeFileSync(h.configPath, validBytes);
  } finally {
    await h.cleanup();
  }

  // Startup in admin-only safe mode (invalid file at boot): fixing the file
  // and applying must restart the core out of safe mode.
  const safe = await startHarness({ corePath: realCore, rawConfig: '{ "version": 1, "config": { "port": ' });
  try {
    const getViewSafe = async () => JSON.parse((await request(safe.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const postSafe = (routePath, body) => request(safe.hostPort, { method: 'POST', path: routePath, headers: safe.gate, body: JSON.stringify(body) });
    let sview = await getViewSafe();
    assert.equal(sview.state, 'invalid');
    assert.ok(sview.parseError);
    const fixedBytes = Buffer.from(JSON.stringify({
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      config: { ...BASE_CONFIG },
    }, null, 2) + '\n');
    fs.writeFileSync(safe.configPath, fixedBytes);
    sview = await getViewSafe();
    assert.equal(sview.state, 'external-change');
    const res = await postSafe(`${NS}/config/apply`, {
      baseRevision: sha256(fixedBytes),
      confirm: ['port', 'bind', 'enabled', 'allowPublicAccessCode', 'accessCodeEnabled', 'deviceMaxAgeDays', 'lanAccess'],
    });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    const status = JSON.parse((await request(safe.hostPort, { path: `${NS}/status` })).body);
    assert.equal(status.running, true);
  } finally {
    await safe.cleanup();
  }
});

test('config API: real rebuilt core failed-restart rollback (optional via DSH_RC_REAL_CORE)', { timeout: 90000 }, async (t) => {
  const realCore = process.env.DSH_RC_REAL_CORE;
  if (!realCore || !fs.existsSync(realCore)) {
    t.skip('set DSH_RC_REAL_CORE to a rebuilt core binary to run the real-core rollback check');
    return;
  }
  const wrapper = createFailWrapper(realCore);
  const h = await startHarness({ corePath: wrapper.scriptPath });
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const getStatus = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });

    // Prepare live changes (access code + pair TTL) that must survive rollback.
    let view = await getView();
    let res = await post(`${NS}/access-code`, { baseRevision: view.revision, action: 'set', value: '654321' });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.body.includes('654321'), false);
    view = await getView();
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { pairTtlMinutes: 45 } });
    assert.equal(res.status, 200, res.body);
    view = await getView();

    const bytesBefore = fs.readFileSync(h.configPath);
    fs.writeFileSync(path.join(h.home, 'real-core-fail.json'), JSON.stringify({ count: 1 }));
    res = await post(`${NS}/config`, { baseRevision: view.revision, changes: { port: 18766 }, confirm: ['port'] });
    assert.equal(res.status, 502, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, true);
    assert.equal(body.error.details.reason, 'exit');
    assert.ok(body.error.details.rejectedPath);
    assert.deepEqual(fs.readFileSync(h.configPath), bytesBefore, 'real core rollback restores cached bytes');
    const rejected = JSON.parse(fs.readFileSync(body.error.details.rejectedPath, 'utf8'));
    assert.equal(rejected.config.port, 18766);
    assert.equal(JSON.parse(bytesBefore.toString('utf8')).config.port, 0);
    const restored = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    assert.equal(restored.config.accessCode, '654321');
    assert.equal(restored.config.pairTtlMinutes, 45);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.values.pairTtlMinutes, 45);
    const status = await getStatus();
    assert.equal(status.running, true);
    assert.equal(status.configState.state, 'in-sync');
    assert.equal(fs.existsSync(`${h.configPath}.pending-rollback`), false);
  } finally {
    await h.cleanup();
    wrapper.cleanup();
  }
});

test('config API: real rebuilt core apply recovery (optional via DSH_RC_REAL_CORE)', { timeout: 90000 }, async (t) => {
  const realCore = process.env.DSH_RC_REAL_CORE;
  if (!realCore || !fs.existsSync(realCore)) {
    t.skip('set DSH_RC_REAL_CORE to a rebuilt core binary to run the real-core recovery check');
    return;
  }
  const h = await startHarness({ corePath: realCore });
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const getStatus = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    const corePid = async () => {
      const s = await getStatus();
      return s?.tunnel?.parentPid ?? s?.tunnels?.[0]?.parentPid;
    };
    const goodBytes = fs.readFileSync(h.configPath);
    const oldPid = await corePid();
    assert.ok(Number.isInteger(oldPid) && oldPid > 0);
    killProcess(oldPid);
    await waitForStatus(h, 503);

    // Non-apply routes stay 503 and do not start the core.
    let res = await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } });
    assert.equal(res.status, 503, res.body);
    assert.equal(JSON.parse(res.body).error.code, 'core-unavailable');
    res = await post(`${NS}/config`, {
      baseRevision: sha256(goodBytes),
      changes: { pairTtlMinutes: 31 },
    });
    assert.equal(res.status, 503, res.body);
    assert.equal((await request(h.hostPort, { path: `${NS}/status` })).status, 503);

    // Recovery starts the real core from the current disk config.
    res = await post(`${NS}/config/apply`, { baseRevision: 'missing' });
    assert.equal(res.status, 200, res.body);
    let body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.changed, false);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    const newPid = await corePid();
    assert.notEqual(newPid, oldPid);
    assert.equal((await getStatus()).running, true);

    // Invalid disk: core starts in admin-only safe mode; recovery reports it.
    killProcess(newPid);
    await waitForStatus(h, 503);
    const badBytes = Buffer.from('{ "version": 1, "config": { "port": ');
    fs.writeFileSync(h.configPath, badBytes);
    res = await post(`${NS}/config/apply`, { baseRevision: sha256(badBytes) });
    assert.equal(res.status, 422, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.error.code, 'recovery-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'invalid');
    assert.ok(body.config);
    assert.equal(body.config.state, 'invalid');
    assert.ok(body.config.parseError);
    assert.equal(body.config.safeMode, true);

    // Fixing the file and applying restarts out of safe mode.
    fs.writeFileSync(h.configPath, goodBytes);
    const view = await getView();
    assert.equal(view.state, 'external-change');
    res = await post(`${NS}/config/apply`, {
      baseRevision: sha256(goodBytes),
      confirm: ['port', 'bind', 'enabled', 'lanAccess', 'allowPublicAccessCode', 'accessCodeEnabled', 'deviceMaxAgeDays'],
    });
    assert.equal(res.status, 200, res.body);
    body = JSON.parse(res.body);
    assert.equal(body.restarted, true);
    assert.equal(body.config.state, 'in-sync');
    assert.equal(body.config.safeMode, false);
    assert.equal((await getStatus()).running, true);
  } finally {
    await h.cleanup();
  }
});

test('config API: real rebuilt core keep-awake with pending bind blocks stale rollback (M5)', { timeout: 90000 }, async (t) => {
  const realCore = process.env.DSH_RC_REAL_CORE;
  if (!realCore || !fs.existsSync(realCore)) {
    t.skip('set DSH_RC_REAL_CORE to a rebuilt core binary to run the real-core M5 check');
    return;
  }
  const wrapper = createFailWrapper(realCore);
  const h = await startHarness({ corePath: wrapper.scriptPath });
  try {
    const getView = async () => JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    const post = (routePath, body) => request(h.hostPort, { method: 'POST', path: routePath, headers: h.gate, body: JSON.stringify(body) });
    const doc = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    doc.config.bind = ['0.0.0.0'];
    fs.writeFileSync(h.configPath, Buffer.from(JSON.stringify(doc, null, 2) + '\n'));
    let view = await getView();
    assert.equal(view.state, 'external-change');

    const bytesBeforeAwake = fs.readFileSync(h.configPath);
    const awake = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/keep-awake`,
      headers: { 'content-type': 'application/json', 'x-dsh-remote-control': '1' },
      body: JSON.stringify({ enabled: true }),
    });

    // Keep-awake is a Windows-only Power Request. Where it is unsupported the
    // kernel must refuse the toggle and leave the pending external edit alone;
    // no keep-awake write can happen, so there is no cache hazard to guard.
    if (process.platform !== 'win32') {
      assert.equal(awake.status, 501, awake.body);
      const refused = JSON.parse(awake.body);
      assert.equal(refused.error, 'keep-awake-unsupported');
      assert.equal(refused.detail, 'unsupported-platform');
      assert.equal(refused.ok, undefined, 'a refused toggle must not report success');
      assert.equal(refused.keepAwake.supported, false);
      assert.equal(refused.keepAwake.enabled, false, 'a refused toggle must not claim the toggle is on');
      assert.equal(refused.keepAwake.active, false, 'a refused toggle must not claim a live power request');
      assert.deepEqual(fs.readFileSync(h.configPath), bytesBeforeAwake, 'a refused toggle must not write the config file');
      const refusedDisk = JSON.parse(bytesBeforeAwake.toString('utf8')).config;
      assert.equal(refusedDisk.keepAwake, false);
      assert.deepEqual(refusedDisk.bind, ['0.0.0.0']);
      view = await getView();
      assert.equal(view.state, 'external-change');
      assert.ok(view.pendingFields.includes('bind') || view.pendingFields.includes('lanAccess'));
      assert.notEqual(view.activeRevision, view.revision, 'the pending external bind stays unapplied');
      return;
    }

    assert.equal(awake.status, 200, awake.body);
    const awakeBody = JSON.parse(awake.body);
    assert.equal(awakeBody.keepAwake.supported, true);
    assert.equal(awakeBody.keepAwake.enabled, true);
    assert.equal(awakeBody.keepAwake.active, true);
    assert.equal(JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config.keepAwake, true);
    view = await getView();
    assert.equal(view.state, 'external-change');
    assert.ok(view.pendingFields.includes('bind') || view.pendingFields.includes('lanAccess'));

    const diskBytes = fs.readFileSync(h.configPath);
    fs.writeFileSync(path.join(h.home, 'real-core-fail.json'), JSON.stringify({ count: 1 }));
    const res = await post(`${NS}/config`, {
      baseRevision: sha256(diskBytes),
      changes: { port: 18766 },
      confirm: ['port', 'bind', 'lanAccess', 'enabled', 'allowPublicAccessCode', 'accessCodeEnabled', 'deviceMaxAgeDays'],
    });
    assert.equal(res.status, 502, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.error.code, 'restart-failed');
    assert.equal(body.error.details.rolledBack, false);
    assert.equal(body.error.details.reason, 'cache-unverified');
    assert.ok(body.error.details.rejectedPath);
    const cfgAfter = JSON.parse(fs.readFileSync(h.configPath, 'utf8')).config;
    assert.deepEqual(cfgAfter.bind, ['0.0.0.0'], 'pending external bind must not be reverted/applied by a stale cache');
    assert.equal(cfgAfter.keepAwake, true);
    assert.equal(cfgAfter.port, 18766);
  } finally {
    await h.cleanup();
    wrapper.cleanup();
  }
});

test('config API: an unexpected core exit is rebuilt without operator action', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true });
  try {
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    let after = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === 200) {
        const body = JSON.parse(res.body);
        if (body.pid !== before.pid) { after = body; break; }
      }
      await delay(150);
    }
    assert.ok(after, 'the relay must rebuild the core on its own');
    assert.equal(after.running, true);
    assert.ok(after.coreSupervisor.restarts >= 1, JSON.stringify(after.coreSupervisor));
    assert.equal(after.coreSupervisor.recovering, false);
    assert.equal(after.coreSupervisor.exhausted, false);
    assert.ok(after.coreSupervisor.lastExit, 'the exit must stay recorded');
    assert.equal(typeof after.coreSupervisor.lastExit.at, 'string');
  } finally {
    await h.cleanup();
  }
});

test('config API: core recovery gives up after its attempt budget and reports it', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20 });
  try {
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 99 }));
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    const res = await waitForStatus(h, 503);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'rust-core-unavailable');
    assert.ok(body.coreSupervisor, 'supervisor state must stay observable while the core is down');
    assert.equal(body.coreSupervisor.exhausted, true);
    assert.equal(body.coreSupervisor.attempts, 5);
    assert.equal(body.coreSupervisor.recovering, false);
  } finally {
    await h.cleanup();
  }
});

test('config API: a status request during a rebuild waits for the new core instead of failing', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 1500 });
  try {
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    // The backoff window must be bridged by the wait, not answered with 503:
    // a phone that reloads right after a rebuild starts should still land.
    await delay(400);
    const res = await request(h.hostPort, { path: `${NS}/status` });
    assert.equal(res.status, 200, res.body);
    const after = JSON.parse(res.body);
    assert.notEqual(after.pid, before.pid, 'the waited-on incarnation must be the rebuilt one');
    assert.equal(after.running, true);
    assert.equal(after.coreSupervisor.recovering, false);
    assert.ok(after.coreSupervisor.restarts >= 1, JSON.stringify(after.coreSupervisor));
  } finally {
    await h.cleanup();
  }
});

test('config API: a dispose during a queued rebuild must not resurrect the core', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 1500 });
  try {
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    await delay(400);
    assert.equal(bootCount(h.home), 1, 'only the initial core may have booted yet');
    h.dispose();
    await delay(2400);
    assert.equal(bootCount(h.home), 1, 'dispose must cancel the queued rebuild');
  } finally {
    await h.cleanup();
  }
});

test('config API: a manual apply during a queued rebuild boots exactly one core', { timeout: 60000 }, async () => {
  // The backoff must outlast RESTART_WAIT_TIMEOUT_MS, otherwise a stale pending
  // barrier still resolves in time and a missing cancel goes unnoticed.
  const h = await startHarness({ recovery: true, recoveryBaseMs: 12000 });
  try {
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    await delay(400);
    // Retry until the recovery entry takes over, so the wait is deterministic
    // whether or not the exit has already been observed.
    let applied = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !applied) {
      const res = await request(h.hostPort, {
        method: 'POST',
        path: `${NS}/config/apply`,
        headers: h.gate,
        body: JSON.stringify({ baseRevision: 'missing' }),
      });
      if (res.status === 200) {
        const body = JSON.parse(res.body);
        if (body.restarted) applied = body;
      }
      if (!applied) await delay(50);
    }
    assert.ok(applied, 'the manual recovery entry must restart the core');
    const immediate = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.equal(immediate.coreSupervisor.recovering, false, 'the manual restart must release the queued rebuild');
    assert.equal(immediate.running, true);
    await delay(3000);
    assert.equal(bootCount(h.home), 2, 'the queued rebuild must not boot a second core');
  } finally {
    await h.cleanup();
  }
});

test('config API: a core that dies right after ready keeps retrying until the budget is spent', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20 });
  try {
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit-after-ready', count: 99 }));
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    let exhausted = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === 503) {
        const body = JSON.parse(res.body);
        if (body.coreSupervisor && body.coreSupervisor.exhausted) { exhausted = body.coreSupervisor; break; }
      }
      await delay(100);
    }
    assert.ok(exhausted, 'a core that dies after ready must not end the retry chain');
    assert.equal(exhausted.attempts, 5);
    assert.equal(exhausted.lastExit.code, 9);
    assert.equal(bootCount(h.home), 6, 'the initial boot plus five rebuild attempts');
  } finally {
    await h.cleanup();
  }
});

test('config API: a manual recovery clears an exhausted rebuild budget', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20 });
  try {
    const failPath = path.join(h.home, 'mock-core-fail.json');
    fs.writeFileSync(failPath, JSON.stringify({ mode: 'exit', count: 99 }));
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    const down = await waitForStatus(h, 503);
    assert.equal(JSON.parse(down.body).coreSupervisor.exhausted, true);
    fs.rmSync(failPath);
    const apply = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/config/apply`,
      headers: h.gate,
      body: JSON.stringify({ baseRevision: 'missing' }),
    });
    assert.equal(apply.status, 200, apply.body);
    const after = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.equal(after.running, true);
    assert.equal(after.coreSupervisor.exhausted, false, 'an operator recovery must reset the budget');
    assert.equal(after.coreSupervisor.attempts, 0);
  } finally {
    await h.cleanup();
  }
});

test('config API: a rebuild deferred by a config transaction is not dropped', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20 });
  try {
    const view = JSON.parse((await request(h.hostPort, { path: `${NS}/config`, headers: { 'x-dsh-remote-control': '1' } })).body);
    // The transaction needs two failed starts (its own restart plus the
    // rollback attempt), which leaves the core dead while it is still running.
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 2 }));
    const save = await request(h.hostPort, {
      method: 'POST',
      path: `${NS}/config`,
      headers: h.gate,
      body: JSON.stringify({ baseRevision: view.revision, changes: { port: 18766 }, confirm: ['port'] }),
    });
    assert.ok(save.status >= 500, save.body);
    let recovered = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === 200) { recovered = JSON.parse(res.body); break; }
      await delay(100);
    }
    assert.ok(recovered, 'the rebuild deferred by the transaction must still run');
    assert.equal(recovered.running, true);
    assert.equal(recovered.coreSupervisor.recovering, false);
    assert.equal(recovered.coreSupervisor.exhausted, false);
    assert.equal(bootCount(h.home), 2, 'the initial boot plus the single deferred rebuild');
  } finally {
    await h.cleanup();
  }
});

test('config API: a request that spans several failed rebuilds gives up at the documented limit', { timeout: 90000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 2500 });
  try {
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit', count: 99 }));
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    await delay(300);
    // One retry chain must not hand every barrier a fresh timeout: the request
    // keeps a single budget of RESTART_WAIT_TIMEOUT_MS (10s) plus slack.
    const started = Date.now();
    const res = await request(h.hostPort, { path: `${NS}/status` });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 503, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'core-restarting', res.body);
    assert.ok(body.coreSupervisor, 'the restarting reply must carry the supervisor state');
    assert.ok(elapsed <= 12000, `waited ${elapsed}ms, beyond the documented 10s limit`);
  } finally {
    await h.cleanup();
  }
});

test('config API: the rebuild counters reset once the core stays up for the stability window', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20, recoveryStableMs: 300 });
  try {
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    let recovered = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === 200) {
        const body = JSON.parse(res.body);
        if (body.pid !== before.pid) { recovered = body; break; }
      }
      await delay(100);
    }
    assert.ok(recovered, 'the rebuild must bring the core back');
    assert.ok(recovered.coreSupervisor.attempts >= 1, JSON.stringify(recovered.coreSupervisor));
    await delay(700);
    const settled = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.equal(settled.coreSupervisor.attempts, 0, 'the stability window must clear the attempt counter');
    assert.equal(settled.coreSupervisor.exhausted, false);
  } finally {
    await h.cleanup();
  }
});

test('config API: an exhausted budget survives while the core stays down', { timeout: 60000 }, async () => {
  const h = await startHarness({ recovery: true, recoveryBaseMs: 20, recoveryStableMs: 300 });
  try {
    // Every attempt reaches ready and then dies, so without clearing the stable
    // timer on exit the window would fire during the backoff and the budget
    // would never exhaust.
    fs.writeFileSync(path.join(h.home, 'mock-core-fail.json'), JSON.stringify({ mode: 'exit-after-ready', count: 99 }));
    const before = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    killProcess(before.pid);
    let exhausted = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const res = await request(h.hostPort, { path: `${NS}/status` });
      if (res.status === 503) {
        const body = JSON.parse(res.body);
        if (body.coreSupervisor && body.coreSupervisor.exhausted) { exhausted = body.coreSupervisor; break; }
      }
      await delay(100);
    }
    assert.ok(exhausted, 'the budget must exhaust when the core keeps dying inside the window');
    assert.equal(exhausted.attempts, 5);
    await delay(600);
    const later = JSON.parse((await request(h.hostPort, { path: `${NS}/status` })).body);
    assert.equal(later.coreSupervisor.attempts, 5, 'a dead core must not look recovered');
    assert.equal(later.coreSupervisor.exhausted, true);
  } finally {
    await h.cleanup();
  }
});
