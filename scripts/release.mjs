// Cut a GitHub Release for this plugin with per-platform artefact notes.
//
//   node scripts/release.mjs 3.7.3            # tag + release
//   node scripts/release.mjs 3.7.3 --dry-run  # show what would happen
//   node scripts/release.mjs 3.7.3 --skip-fetch  # trust origin/main as-is (right after a push)
//
// What it guarantees, every time (so nobody has to remember):
//   - the version in the tag matches package.json and core/Cargo.toml
//   - both shipped cores exist and are the ones committed at HEAD
//   - the release body names the Windows x64 and Linux x64 binaries
//     separately, each with its sha256, size and the glibc requirement
//   - source archives (.zip and .tar.gz) are built from the tagged commit and
//     uploaded, so the release is a drop-in replacement for `git clone`
//   - no stale uncommitted changes are silently released
//
// Requires `gh` authenticated. Not run by CI; run it from the plugin root.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const version = args.find((a) => !a.startsWith('--'));
if (!version) { console.error('usage: node scripts/release.mjs <version> [--dry-run]'); process.exit(2); }
const tag = version.startsWith('v') ? version : `v${version}`;

// The DSH build this release was verified against. Keep it in one place: the
// release body states it so users can tell whether an update is for them.
const DSH_TESTED = 'DSH Desktop 0.4.0-rc.1（DSH 0.4 插件接口）';

// fileURLToPath, not `.pathname`: the checkout path may contain spaces or
// non-ASCII characters, and `pathname` is still percent-encoded.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
// Two ways to reach GitHub: through the proxy in the user's git config, or
// direct with the proxy cleared. Neither is reliably better -- on this
// network each one wins at different times -- so network calls alternate
// between them instead of betting on one.
const VIA_PROXY = [];
const DIRECT = ['-c', 'http.proxy=', '-c', 'https.proxy='];
const sh = (cmd, argv) => {
  const [file, ...rest] = argv ? [cmd, ...argv] : cmd.split(' ');
  try {
    return execFileSync(file, rest, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    fail(`${cmd} failed:\n${(e.stderr || e.stdout || '').toString().trim().slice(0, 400)}`);
  }
};
const fail = (m) => { console.error('ERROR: ' + m); process.exit(1); };
// Run a git network command, alternating proxy / direct, until one works.
// `mk` builds the argv given the route flags.
const netRetry = (mk, tries = 6) => {
  let last;
  for (let i = 1; i <= tries; i++) {
    const route = i % 2 ? DIRECT : VIA_PROXY;
    last = spawnSync('git', [...route, ...mk()], { encoding: 'utf8' });
    if (last.status === 0) return last;
    process.stderr.write(`  attempt ${i}/${tries} (${route.length ? 'direct' : 'via proxy'}) failed, retrying...\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  }
  return last;
};
// Plain retry for non-git commands (gh), which has its own transport.
const retry = (fn, tries = 6) => {
  let last;
  for (let i = 1; i <= tries; i++) {
    last = fn();
    if (last.status === 0) return last;
    process.stderr.write(`  attempt ${i}/${tries} failed, retrying...\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  }
  return last;
};
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// ---- 1. the tree is clean and the version is consistent -------------------
const status = sh('git', ['status', '--porcelain']);
if (status) fail('working tree has uncommitted changes:\n' + status);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const cargo = fs.readFileSync('core/Cargo.toml', 'utf8').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (pkg.version !== version || cargo !== version) {
  fail(`version mismatch: tag ${version}, package.json ${pkg.version}, core/Cargo.toml ${cargo}`);
}
const head = sh('git', ['rev-parse', 'HEAD']);
const branch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main') fail(`releases are cut from main, not "${branch}"`);
// "Is HEAD pushed?" -- refresh origin/main with a fetch and compare. A plain
// ls-remote needs a separate round-trip to GitHub and is flaky on this
// network; the tracking ref is equally authoritative right after a fetch.
// --skip-fetch trusts the existing origin/main (use right after a push, when
// GitHub is unreachable); the comparison itself still happens.
const skipFetch = args.includes('--skip-fetch');
// Optional hand-written highlight block: --notes <file> puts it above the
// compatibility block so users see what actually changed first.
const notesAt = args.indexOf('--notes');
const extraNotes = notesAt >= 0 && args[notesAt + 1] ? fs.readFileSync(args[notesAt + 1], 'utf8').trim() : '';
if (!skipFetch) {
  const fetched = netRetry(() => ['fetch', 'origin', 'main']);
  if (fetched.status !== 0) fail('fetch origin/main failed after retries (pass --skip-fetch if you just pushed): ' + fetched.stderr);
}
const remoteHead = sh('git', ['rev-parse', 'origin/main']);
if (remoteHead !== head) fail(`HEAD ${head.slice(0, 7)} is not pushed (origin/main is ${remoteHead.slice(0, 7)})`);

// ---- 2. both platform cores exist and are committed at HEAD ---------------
const cores = [
  { label: 'Windows x64', file: 'bin/dsh-remote-core.exe', req: 'Windows 10/11 x64；隧道监督脚本需要 PowerShell 7' },
  { label: 'Linux x64', file: 'bin/dsh-remote-core-linux-x64', req: 'Linux x86_64，glibc ≥ 2.34（Debian 12/Ubuntu 等；Alpine 等 musl 系需自行构建）' },
];
for (const c of cores) {
  if (!fs.existsSync(c.file)) fail(`missing ${c.file}`);
  const committed = sh('git', ['rev-parse', `HEAD:${c.file}`]).trim();
  if (!committed) fail(`${c.file} is not committed`);
  const wt = sh('git', ['hash-object', c.file]).trim();
  if (wt !== committed) fail(`${c.file} on disk differs from HEAD (rebuild or commit it first)`);
  c.hash = sha256(c.file);
  c.size = fs.statSync(c.file).size;
}
const magic = fs.readFileSync(cores[0].file).subarray(0, 2).toString('latin1');
if (magic !== 'MZ') fail(`${cores[0].file} is not a Windows PE file`);
if (fs.readFileSync(cores[1].file).subarray(0, 4).toString('latin1') !== '\x7fELF') fail(`${cores[1].file} is not an ELF binary`);

// ---- 3. build source archives from exactly this commit --------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rc-release-'));
const zip = path.join(tmp, `dsh-remote-control-${tag}.zip`);
const tgz = path.join(tmp, `dsh-remote-control-${tag}.tar.gz`);
if (!dryRun) {
  sh('git', ['archive', '--format=zip', '--prefix', `dsh-remote-control-${tag}/`, '-o', zip, head]);
  sh('git', ['archive', '--format=tar.gz', '--prefix', `dsh-remote-control-${tag}/`, '-o', tgz, head]);
}

// ---- 4. release body: one clearly labelled block per platform -------------
// Changelog range: everything since the previous tag, or the whole history
// for the first release (git describe fails when no tag exists yet).
const prevTag = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match=v*'], { encoding: 'utf8' }).stdout.trim();
const shortLog = prevTag
  ? sh('git', ['log', '--oneline', `${prevTag}..HEAD`])
  : sh('git', ['log', '--oneline']);
const fmt = (n) => (n / 1024 / 1024).toFixed(2) + ' MB';
const body = `${extraNotes ? `## 本版更新\n\n${extraNotes}\n\n` : ''}## 适配的 DSH 版本

- **插件接口**：DSH 0.2.x / 0.3.x / 0.4.x（不写 \`engines.dsh\`，也不绑定 \`@deepseek-ai/dsh*\` peer 依赖，DSH 升级不会把插件判为不兼容）
- **本次验证**：${DSH_TESTED}——手机入口、设置面板、配对、换票与隧道均已在该版本上实测
- 从更早的 DSH 升级上来时请同时更新本插件：旧内核在 DSH 升级后可能因登录 Cookie 失效而报错，本版会自动用新票据重新登录
- 低于 0.2 的 DSH 不在支持范围内；macOS 与 arm64 无预编译内核，需从源码构建

## 下载（按平台选择）

两个平台的预编译内核**都在同一个源码包里**，\`relay.js\` 会按运行平台自动选用。解压后按 [README → 安装](https://github.com/ki11a-Conton/dsh-remote-control/blob/${tag}/README.md#安装) 操作。

| 平台 | 源码包 | 内核文件 | 大小 | sha256 |
|---|---|---|---|---|
| **Windows x64** | \`${path.basename(zip)}\` | \`${cores[0].file}\` | ${fmt(cores[0].size)} | \`${cores[0].hash}\` |
| **Linux x64** | \`${path.basename(tgz)}\` | \`${cores[1].file}\` | ${fmt(cores[1].size)} | \`${cores[1].hash}\` |

### 要求
- **Windows x64**：${cores[0].req}
- **Linux x64**：${cores[1].req}

其它平台（macOS、arm64、musl）没有预编译内核，请[从源码构建](https://github.com/ki11a-Conton/dsh-remote-control/blob/${tag}/README.md#从源码构建)。

### 校验
\`\`\`
sha256sum dsh-remote-control-${tag}/bin/dsh-remote-core-linux-x64      # Linux
Get-FileHash dsh-remote-control-${tag}\\bin\\dsh-remote-core.exe        # Windows PowerShell
\`\`\`

## 变更

\`\`\`
${shortLog}\`\`\`

源码提交：\`${head.slice(0, 7)}\`
`;

if (dryRun) {
  console.log(`would tag ${head.slice(0, 7)} as ${tag} and publish:\n  ${path.basename(zip)}\n  ${path.basename(tgz)}\n\n--- body ---\n${body}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

// ---- 5. tag, create the release, upload -----------------------------------
if (sh('git', ['tag', '-l', tag])) fail(`tag ${tag} already exists`);
sh('git', ['tag', '-a', tag, '-m', `${tag}`]);
const r = netRetry(() => ['push', 'origin', tag]);
if (r.status !== 0) { sh('git', ['tag', '-d', tag]); fail('could not push tag: ' + r.stderr); }
const bodyFile = path.join(tmp, 'body.md');
fs.writeFileSync(bodyFile, body);
const created = retry(() => spawnSync('gh', ['release', 'create', tag, zip, tgz, '--title', `${tag}`, '--notes-file', bodyFile, '--verify-tag'], { encoding: 'utf8' }));
if (created.status !== 0) fail('release create failed (tag is pushed; re-run after fixing): ' + created.stderr);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(created.stdout.trim());
console.log(`\nreleased ${tag}: Windows x64 ${cores[0].hash.slice(0, 12)}… / Linux x64 ${cores[1].hash.slice(0, 12)}…`);
