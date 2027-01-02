/**
 * Host directory listing for the remote "add workspace" picker.
 *
 * A remote browser cannot answer DSH's native OS folder dialog, so the plugin's host
 * route lets it browse host folders instead. These tests pin the listing
 * semantics: directories only, name-sorted, hidden flagged but kept, symlinks
 * to directories followed, absolute paths, crumbs, truncation bound, and the
 * error codes the route maps to HTTP statuses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DirError, MAX_ENTRIES, ancestryCrumbs, listDirectories, resolveTarget } from '../lib/dirs.js';

// The mixed-case directory is created and asserted through one constant: the
// listing must report the on-disk spelling, and the fixture must never address
// it through a differently-cased path, which only resolves on a
// case-insensitive filesystem (Windows) and fails with ENOENT elsewhere.
const MIXED_CASE = 'Alpha';

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dirs-test-'));
  fs.mkdirSync(path.join(root, 'beta'));
  fs.mkdirSync(path.join(root, MIXED_CASE));
  fs.mkdirSync(path.join(root, '.secret'));
  fs.mkdirSync(path.join(root, MIXED_CASE, 'nested'));
  fs.writeFileSync(path.join(root, 'file.txt'), 'not a directory');
  try { fs.symlinkSync(path.join(root, 'beta'), path.join(root, 'link-to-beta'), 'dir'); } catch { /* symlinks may be unavailable */ }
  return root;
}

test('dirs: lists subdirectories name-sorted, flags hidden, omits files', async () => {
  const root = makeTree();
  try {
    const listing = await listDirectories(root, { platform: 'linux' });
    assert.equal(listing.path, root);
    const names = listing.entries.map((entry) => entry.name);
    assert.ok(names.includes(MIXED_CASE));
    assert.ok(names.includes('beta'));
    assert.ok(names.includes('.secret'));
    assert.ok(!names.includes('file.txt'));
    assert.ok(!names.includes('nested'), 'only one level is listed');
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(names, sorted);
    const hidden = listing.entries.find((entry) => entry.name === '.secret');
    assert.equal(hidden.hidden, true);
    const mixedCase = listing.entries.find((entry) => entry.name === MIXED_CASE);
    assert.equal(mixedCase.hidden, false);
    // The row's path comes from the real dirent name, not from the request.
    assert.equal(mixedCase.path, path.join(root, MIXED_CASE));
    // Every row carries the absolute path a client may hand straight to workspace.create.
    for (const entry of listing.entries) assert.ok(path.isAbsolute(entry.path));
    assert.equal(listing.truncated, false);
    assert.equal(listing.home, os.homedir());
    assert.ok(Array.isArray(listing.crumbs) && listing.crumbs.length > 0);
    assert.equal(listing.crumbs[listing.crumbs.length - 1].path, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dirs: symlinks to directories are followed and listed', async (t) => {
  const root = makeTree();
  const link = path.join(root, 'link-to-beta');
  let linked = true;
  try { linked = fs.lstatSync(link).isSymbolicLink(); } catch { linked = false; }
  try {
    if (!linked) { t.skip('symlinks unavailable on this filesystem'); return; }
    const listing = await listDirectories(root, { platform: 'linux' });
    assert.ok(listing.entries.some((entry) => entry.name === 'link-to-beta' && entry.path === link));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dirs: missing path and non-directory path map to stable error codes', async () => {
  const root = makeTree();
  try {
    await assert.rejects(() => listDirectories(path.join(root, 'does-not-exist'), { platform: 'linux' }),
      (error) => error instanceof DirError && error.code === 'not-found');
    await assert.rejects(() => listDirectories(path.join(root, 'file.txt'), { platform: 'linux' }),
      (error) => error instanceof DirError && error.code === 'not-directory');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dirs: resolveTarget expands ~, defaults to home, resolves relative paths', () => {
  assert.equal(resolveTarget(''), os.homedir());
  assert.equal(resolveTarget('   '), os.homedir());
  assert.equal(resolveTarget('~'), os.homedir());
  assert.equal(resolveTarget('~/abc'), path.join(os.homedir(), 'abc'));
  assert.equal(resolveTarget('relative/dir'), path.resolve('relative/dir'));
});

test('dirs: ancestryCrumbs runs root-to-target with absolute jump targets', () => {
  const target = path.resolve(os.tmpdir());
  const crumbs = ancestryCrumbs(target);
  assert.equal(crumbs[crumbs.length - 1].path, target);
  assert.equal(crumbs[0].path, path.parse(target).root);
  for (const crumb of crumbs) assert.ok(path.isAbsolute(crumb.path));
});

test('dirs: the listing is bounded and reports truncation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dirs-big-'));
  try {
    for (let i = 0; i < MAX_ENTRIES + 5; i += 1) fs.mkdirSync(path.join(root, `d${String(i).padStart(5, '0')}`));
    return listDirectories(root, { platform: 'linux' }).then((listing) => {
      assert.equal(listing.entries.length, MAX_ENTRIES);
      assert.equal(listing.truncated, true);
    }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
});

test('dirs: drive roots are offered on win32 and absent elsewhere', async () => {
  const onLinux = await listDirectories(os.homedir(), { platform: 'linux' });
  assert.equal(onLinux.roots, undefined);
  if (process.platform === 'win32') {
    const onWindows = await listDirectories(os.homedir(), { platform: 'win32' });
    assert.ok(Array.isArray(onWindows.roots));
    assert.ok(onWindows.roots.some((root) => /^[A-Z]:\\$/.test(root)));
  }
});
