// Verify relative markdown links, anchors and code-fence pairs across the whole
// documentation network. Zero dependencies, read-only. Run from the repo root:
//   node scripts/check-doc-links.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_NAMES = new Set(['.git', 'node_modules', 'tmp', 'bin', '.runtime']);
const SKIP_PATHS = ['core/target', 'examples/logs'];
const keyOf = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function isExcluded(rel, name) {
  if (SKIP_NAMES.has(name) || name.startsWith('.test-tmp')) return true;
  return SKIP_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`));
}

function listMarkdown(dir, rel = '', out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const childRel = rel ? `${rel}/${ent.name}` : ent.name;
    if (isExcluded(childRel, ent.name)) continue;
    if (ent.isDirectory()) listMarkdown(path.join(dir, ent.name), childRel, out);
    else if (ent.isFile() && /\.md$/i.test(ent.name)) out.push(childRel);
  }
  return out;
}

function fenceOpen(line) {
  const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null;
  return { ch: m[1][0], len: m[1].length };
}

function fenceCloses(line, fence) {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m) && m[1][0] === fence.ch && m[1].length >= fence.len;
}

// Replace inline code spans (any backtick run closed by an equal run) with spaces.
function stripInlineCode(line) {
  let out = '';
  for (let i = 0; i < line.length; ) {
    if (line[i] !== '`') { out += line[i++]; continue; }
    let n = 0;
    while (line[i + n] === '`') n++;
    let j = i + n, close = -1;
    while (j < line.length) {
      if (line[j] !== '`') { j++; continue; }
      let k = 0;
      while (line[j + k] === '`') k++;
      if (k === n) { close = j; break; }
      j += k;
    }
    if (close === -1) { out += line.slice(i, i + n); i += n; }
    else { out += ' '; i = close + n; }
  }
  return out;
}

// GitHub-like heading slug: rendered text only, lowercase, punctuation dropped, spaces -> -.
function slugify(heading) {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`+/g, '')
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/[*~]/g, '')
    .trim()
    .toLowerCase();
  return text.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

// Call onLink(target) for each `[text](target "title")` / `![alt](target)` on one line.
function eachInlineLink(line, onLink) {
  const re = /\]\(/g;
  let m;
  while ((m = re.exec(line))) {
    let i = m.index + 2;
    while (line[i] === ' ' || line[i] === '\t') i++;
    let target;
    if (line[i] === '<') {
      const end = line.indexOf('>', i + 1);
      if (end === -1) continue;
      target = line.slice(i + 1, end);
      i = end + 1;
    } else {
      let j = i, depth = 0;
      while (j < line.length) {
        const c = line[j];
        if (c === '\\' && j + 1 < line.length) { j += 2; continue; }
        if (c === '(') depth++;
        else if (c === ')') { if (depth === 0) break; depth--; }
        else if ((c === ' ' || c === '\t') && depth === 0) break;
        j++;
      }
      target = line.slice(i, j);
      i = j;
    }
    const close = line.indexOf(')', i);
    if (close === -1) continue;
    re.lastIndex = close + 1;
    if (target) onLink(target);
  }
}

function analyze(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const anchors = new Set();
  const seen = new Map();
  const links = [];
  let fence = null, openLine = 0;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (fence) { if (fenceCloses(line, fence)) fence = null; continue; }
    const open = fenceOpen(line);
    if (open) { fence = open; openLine = n + 1; continue; }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading) {
      const base = slugify(heading[2]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const m of line.matchAll(/<a\s+[^>]*(?:id|name)=["']([^"']+)["']/gi)) anchors.add(m[1]);
    const ref = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>]+)>|(\S+))/.exec(line);
    if (ref && !ref[1].startsWith('^')) links.push(ref[2] ?? ref[3]);
    const stripped = stripInlineCode(line);
    if (stripped.includes('](')) eachInlineLink(stripped, (t) => links.push(t));
  }
  return { anchors, links, unbalancedLine: fence ? openLine : 0 };
}

const isExternal = (t) => !t || t.startsWith('//') || t.startsWith('?') || /^[a-z][a-z0-9+.-]*:/i.test(t);
const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

function resolveProblem(doc, target, anchorMap) {
  const hash = target.indexOf('#');
  const relPath = decode(hash === -1 ? target : target.slice(0, hash));
  const anchor = decode(hash === -1 ? '' : target.slice(hash + 1));
  const rooted = relPath.startsWith('/');
  const base = rooted ? ROOT : path.dirname(doc.abs);
  const abs = relPath ? path.resolve(base, rooted ? `.${relPath}` : relPath) : doc.abs;
  const inside = path.relative(ROOT, abs);
  if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return 'OUTSIDE REPO';
  if (!fs.existsSync(abs)) return 'MISSING FILE';
  if (anchor && /\.md$/i.test(abs)) {
    const anchors = anchorMap.get(keyOf(abs));
    if (anchors && !anchors.has(anchor)) return 'BROKEN ANCHOR';
  }
  return null;
}

const docs = listMarkdown(ROOT).map((rel) => {
  const abs = path.join(ROOT, rel);
  return { rel, abs, ...analyze(fs.readFileSync(abs, 'utf8')) };
});
const anchorMap = new Map(docs.map((d) => [keyOf(d.abs), d.anchors]));
let checked = 0, problems = 0;
for (const doc of docs) {
  if (doc.unbalancedLine) { console.log(`${'UNBALANCED FENCE'.padEnd(14)} ${doc.rel}: opened at line ${doc.unbalancedLine}`); problems++; }
  for (const target of doc.links) {
    if (isExternal(target)) continue;
    checked++;
    const kind = resolveProblem(doc, target, anchorMap);
    if (kind) { console.log(`${kind.padEnd(14)} ${doc.rel}: ${target}`); problems++; }
  }
}
console.log(`checked ${checked} local links across ${docs.length} files`);
if (problems) { console.log(`PROBLEMS=${problems}`); process.exit(1); }
console.log('ALL LINKS/ANCHORS OK');
