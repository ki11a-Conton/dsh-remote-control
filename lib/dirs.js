/**
 * Host directory listing for the remote browser's "add workspace" picker.
 *
 * DSH's own directory picker on a desktop profile is the native OS dialog: the
 * remote browser has no way to answer it. The remote UI therefore browses host folders
 * through this helper and then hands the chosen absolute path to DSH's normal
 * workspace creation. Semantics mirror DSH's browse backend where it matters:
 * hidden entries are flagged but still returned, symlinks to directories are
 * followed, no allow-list (the host operator's own machine), a bounded window
 * (1000 rows) and absolute paths only (clients never join segments).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Rows returned per level, matching DSH's browse backend. */
export const MAX_ENTRIES = 1000;

/** A failure the route maps to a stable wire code (not-found / not-directory / denied). */
export class DirError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DirError';
    this.code = code;
  }
}

function homeDirectory() {
  try {
    return os.homedir();
  } catch {
    return path.parse(process.cwd()).root;
  }
}

/**
 * Normalise the caller's `path` argument: empty means the host home; `~` is
 * expanded; anything else is resolved against the host cwd. Always returns an
 * absolute path.
 */
export function resolveTarget(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  const home = homeDirectory();
  if (!raw) return home;
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(1));
  return path.resolve(raw);
}

/** Ancestor chain from the filesystem root to `target` inclusive (every crumb jumps). */
export function ancestryCrumbs(target) {
  const crumbs = [];
  let current = target;
  for (;;) {
    const parent = path.dirname(current);
    crumbs.unshift({
      name: parent === current ? current : path.basename(current) || current,
      path: current,
      hidden: false,
    });
    if (parent === current) return crumbs;
    current = parent;
  }
}

async function isDirectoryEntry(dir, dirent) {
  if (dirent.isDirectory()) return true;
  if (!dirent.isSymbolicLink()) return false;
  try {
    return (await fs.stat(path.join(dir, dirent.name))).isDirectory();
  } catch {
    return false;
  }
}

/** Existing drive roots on Windows (`C:\`, `D:\`, ...), alphabetical. Empty on other platforms. */
async function windowsRoots(platform) {
  if (platform !== 'win32') return undefined;
  const letters = [];
  for (let code = 65; code <= 90; code += 1) letters.push(String.fromCharCode(code));
  const checks = await Promise.all(letters.map(async (letter) => {
    const root = `${letter}:\\`;
    try {
      const st = await fs.stat(root);
      return st.isDirectory() ? root : null;
    } catch {
      return null;
    }
  }));
  return checks.filter(Boolean);
}

/**
 * List one host directory level for the remote picker.
 *
 * @param {string} input directory path (empty = host home)
 * @param {{ platform?: string }} [options] platform override for tests
 * @returns {Promise<{path: string, home: string, crumbs: Array, entries: Array, truncated: boolean, roots?: string[]}>}
 */
export async function listDirectories(input, options = {}) {
  const platform = options.platform || process.platform;
  const target = resolveTarget(input);
  let stat;
  try {
    stat = await fs.stat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new DirError('not-found', `目录不存在：${target}`);
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) throw new DirError('denied', `没有权限访问：${target}`);
    throw new DirError('denied', error && error.message ? error.message : String(error));
  }
  if (!stat.isDirectory()) throw new DirError('not-directory', `不是文件夹：${target}`);

  let dirents;
  try {
    dirents = await fs.readdir(target, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new DirError('not-found', `目录不存在：${target}`);
    throw new DirError('denied', error && error.message ? error.message : String(error));
  }

  const dirs = [];
  for (const dirent of dirents) {
    if (!(await isDirectoryEntry(target, dirent))) continue;
    dirs.push({
      name: dirent.name,
      path: path.join(target, dirent.name),
      hidden: dirent.name.startsWith('.'),
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = dirs.length > MAX_ENTRIES;
  const entries = truncated ? dirs.slice(0, MAX_ENTRIES) : dirs;

  const result = {
    path: target,
    home: homeDirectory(),
    crumbs: ancestryCrumbs(target),
    entries,
    truncated,
  };
  const roots = await windowsRoots(platform);
  if (roots && roots.length > 0) result.roots = roots;
  return result;
}
