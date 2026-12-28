// Verify every relative markdown link and anchor in the docs, using GitHub's
// slug rule (lowercase; strip everything except letters, digits, space, -, _;
// spaces -> -). Line-ending agnostic. Run from the plugin root.
import fs from 'node:fs';
import path from 'node:path';

const files = ['README.md', 'CONTRIBUTING.md', 'docs/README.md', 'docs/01-lan-wifi.md', 'docs/02-tailscale-funnel.md', 'docs/03-vps-ssh-nginx.md', 'docs/04-cloudflare-tunnel.md',
  'docs/UPGRADING.md'];
const slug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
const headings = {};
for (const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  headings[f] = new Set([...t.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => slug(m[1])));
}
let problems = 0, checked = 0;
for (const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  for (const m of t.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:)/.test(target)) continue;
    checked++;
    const [p0, anchor] = target.split('#');
    const resolved = p0 ? path.normalize(path.join(path.dirname(f), decodeURIComponent(p0))) : f;
    if (!fs.existsSync(resolved)) { console.log(`MISSING FILE  ${f}: ${target}`); problems++; continue; }
    if (anchor && resolved.endsWith('.md')) {
      const key = Object.keys(headings).find((k) => path.normalize(k) === resolved);
      if (key && !headings[key].has(decodeURIComponent(anchor))) { console.log(`BROKEN ANCHOR ${f}: ${target}`); problems++; }
    }
  }
  const fences = (t.match(/^```/gm) || []).length;
  if (fences % 2) { console.log(`UNBALANCED FENCE ${f}: ${fences}`); problems++; }
}
console.log(`checked ${checked} local links across ${files.length} files`);
console.log(problems ? `PROBLEMS=${problems}` : 'ALL LINKS/ANCHORS OK');
process.exit(problems ? 1 : 0);
