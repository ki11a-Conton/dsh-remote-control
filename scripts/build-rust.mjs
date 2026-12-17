#!/usr/bin/env node
/**
 * Cross-platform Rust build helper.
 *
 * Windows: delegates to scripts/build.ps1 (PowerShell 7.6.5 required there).
 * Linux/macOS: runs `cargo build` with the native stable toolchain and copies
 * the binary to bin/dsh-remote-core (and a platform-tagged copy that
 * relay.js resolves first).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const debug = process.argv.includes('--debug');
const isWin = process.platform === 'win32';

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (isWin) {
  const pwsh = process.env.DSH_PWSH || 'pwsh';
  const args = ['-NoProfile', '-File', path.join(root, 'scripts', 'build.ps1')];
  if (debug) args.push('-Debug');
  run(pwsh, args);
  process.exit(0);
}

const cargo = process.env.DSH_CARGO || 'cargo';
const coreDir = path.join(root, 'core');
run(cargo, ['build', ...(debug ? [] : ['--release'])], { cwd: coreDir });
const built = path.join(coreDir, 'target', debug ? 'debug' : 'release', 'dsh-remote-core');
if (!fs.existsSync(built)) {
  console.error(`built binary not found: ${built}`);
  process.exit(1);
}
const tag = `dsh-remote-core-${process.platform}-${process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch}`;
fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
fs.copyFileSync(built, path.join(root, 'bin', 'dsh-remote-core'));
fs.copyFileSync(built, path.join(root, 'bin', tag));
fs.chmodSync(path.join(root, 'bin', 'dsh-remote-core'), 0o755);
fs.chmodSync(path.join(root, 'bin', tag), 0o755);
console.log(`copied ${path.join(root, 'bin', tag)}`);
