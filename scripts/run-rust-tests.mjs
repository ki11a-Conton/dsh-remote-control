#!/usr/bin/env node
/**
 * Cross-platform Rust unit-test helper.
 * Windows delegates to scripts/test-rust.ps1; Linux/macOS run cargo test.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const debug = process.argv.includes('--debug');

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (process.platform === 'win32') {
  const pwsh = process.env.DSH_PWSH || 'pwsh';
  const args = ['-NoProfile', '-File', path.join(root, 'scripts', 'test-rust.ps1')];
  if (debug) args.push('-Debug');
  run(pwsh, args);
} else {
  const cargo = process.env.DSH_CARGO || 'cargo';
  run(cargo, ['test', ...(debug ? [] : ['--release'])], { cwd: path.join(root, 'core') });
}
