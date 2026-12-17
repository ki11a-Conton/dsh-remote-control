// dlltool shim for a workspace path containing non-ASCII characters.
// rustc invokes dlltool to create import libraries under the target dir. The
// MinGW dlltool cannot open files whose path contains the Chinese workspace
// characters, so this shim runs the real dlltool with its working directory set
// to the (Unicode) output directory and passes only ASCII basenames. This also
// keeps every write inside the workspace, so the DSH sandbox stays happy.
// rustc is pointed at dlltool.cmd via -C dlltool=...
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);

function findFlag(flags) {
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i]) && i + 1 < args.length) return { index: i, value: args[i + 1] };
  }
  return null;
}

const defArg = findFlag(['-d', '--input-def']);
const outArg = findFlag(['-l', '--output-lib']);
const newArgs = args.slice();
let tempDef = '';
let outDir = '';
try {
  if (outArg) {
    outDir = path.dirname(outArg.value);
    newArgs[outArg.index + 1] = path.basename(outArg.value);
  } else if (defArg) {
    outDir = path.dirname(defArg.value);
  }
  if (defArg) {
    if (outDir && path.dirname(defArg.value) === outDir) {
      newArgs[defArg.index + 1] = path.basename(defArg.value);
    } else if (outDir) {
      tempDef = path.join(outDir, `.dlltool-${process.pid}-${Date.now()}.def`);
      fs.copyFileSync(defArg.value, tempDef);
      newArgs[defArg.index + 1] = path.basename(tempDef);
    } else {
      newArgs[defArg.index + 1] = path.basename(defArg.value);
    }
  }
  let real = process.env.DSH_REAL_DLLTOOL || '';
  if (!real) {
    const where = spawnSync('where.exe', ['dlltool.exe'], { encoding: 'utf8' });
    real = String(where.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  }
  if (!real) {
    console.error('dlltool-shim: real dlltool not found (set DSH_REAL_DLLTOOL)');
    process.exit(1);
  }
  const result = spawnSync(real, newArgs, {
    cwd: outDir || undefined,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  if (result.error) {
    console.error(`dlltool-shim: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
} finally {
  try { if (tempDef) fs.unlinkSync(tempDef); } catch { /* ignore */ }
}
