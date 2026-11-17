// TypeScript tools come from the package's own lock file and node_modules; the runner never
// installs them. A tool the lock file does not list is missing (ERROR, naming the install
// command); one installed at a version other than the locked one is ERROR too.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ToolMissingError, parseVersion, runTool } from './exec.mjs';

export class NodeToolError extends Error {}

/**
 * The npm lock file that governs a package: the nearest package-lock.json from the package up
 * to the repo root.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @returns {{ path: string, dir: string, lock: any }}
 */
export function findLock(repoRoot, pkgDir) {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const npm = join(dir, 'package-lock.json');
    if (existsSync(npm)) {
      let lock;
      try {
        lock = JSON.parse(readFileSync(npm, 'utf8'));
      } catch (e) {
        throw new NodeToolError(`${npm} cannot be read: ${e instanceof Error ? e.message : e}`);
      }
      if (!lock.packages) throw new NodeToolError(`${npm} is lockfileVersion ${lock.lockfileVersion}; the runner reads version 2 or 3 (npm 7+).`);
      return { path: npm, dir, lock };
    }
    for (const other of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']) {
      if (existsSync(join(dir, other))) throw new NodeToolError(`${join(dir, other)}: only npm lock files (package-lock.json) are supported for now.`);
    }
    if (resolve(dir) === resolve(repoRoot) || dirname(dir) === dir) break;
  }
  throw new NodeToolError(`No package-lock.json for ${pkgDir}; tool versions come from the lock file, so commit one (npm install).`);
}

/**
 * Version of an npm package as the lock file pins it for this package, or null.
 * @param {{ dir: string, lock: any }} lockFile
 * @param {string} pkgDir absolute
 * @param {string} name
 */
export function lockedVersion(lockFile, pkgDir, name) {
  const rel = relative(lockFile.dir, pkgDir).replaceAll('\\', '/');
  const keys = [...(rel ? [`${rel}/node_modules/${name}`] : []), `node_modules/${name}`];
  for (const key of keys) {
    const entry = lockFile.lock.packages[key];
    if (entry?.version) return /** @type {string} */ (entry.version);
  }
  return null;
}

/**
 * The installed copy of a package, searched like Node does: node_modules from the package up to
 * the lock file's folder.
 * @param {string} lockDir
 * @param {string} pkgDir
 * @param {string} name
 * @returns {{ dir: string, manifest: any } | null}
 */
export function installedPackage(lockDir, pkgDir, name) {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(manifest)) return { dir: dirname(manifest), manifest: JSON.parse(readFileSync(manifest, 'utf8')) };
    if (resolve(dir) === resolve(lockDir) || dirname(dir) === dir) return null;
  }
}

/**
 * Check that a package is locked and installed at the locked version.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @param {string} name npm package
 * @returns {{ version: string, dir: string, manifest: any }}
 */
export function lockedPackage(repoRoot, pkgDir, name) {
  const lockFile = findLock(repoRoot, pkgDir);
  const locked = lockedVersion(lockFile, pkgDir, name);
  const where = relative(repoRoot, pkgDir).replaceAll('\\', '/') || '.';
  if (!locked) throw new ToolMissingError(name, `add it to ${where} (npm install --save-dev ${name}) and commit the lock file`, 'not in the lock file');
  const installed = installedPackage(lockFile.dir, pkgDir, name);
  if (!installed) throw new NodeToolError(`${name} ${locked} is in the lock file but not installed in ${where}. Run: npm ci`);
  if (installed.manifest.version !== locked) {
    throw new NodeToolError(`${name} ${installed.manifest.version} is installed in ${where}, but the lock file pins ${locked}. Run: npm ci`);
  }
  assertTreeMatchesLock(lockFile, pkgDir, where);
  return { version: locked, dir: installed.dir, manifest: installed.manifest };
}

/** @type {Map<string, string | null>} lock file path -> problem, checked once per process */
const treeChecked = new Map();

/**
 * Every package the lock file installs for this package is in node_modules at its locked
 * version. A stale node_modules otherwise shows up as misleading type errors or test failures.
 * Optional packages (platform-specific builds) may be absent.
 * @param {{ path: string, dir: string, lock: any }} lockFile
 * @param {string} pkgDir
 * @param {string} where
 */
function assertTreeMatchesLock(lockFile, pkgDir, where) {
  const key = `${lockFile.path}|${pkgDir}`;
  if (!treeChecked.has(key)) {
    const rel = relative(lockFile.dir, pkgDir).replaceAll('\\', '/');
    const prefixes = [...(rel ? [`${rel}/node_modules/`] : []), 'node_modules/'];
    /** @type {string[]} */
    const problems = [];
    for (const [path, entry] of Object.entries(lockFile.lock.packages)) {
      const e = /** @type {any} */ (entry);
      if (!prefixes.some((p) => path.startsWith(p)) || e.optional || e.link || !e.version) continue;
      const manifest = join(lockFile.dir, path, 'package.json');
      const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      if (!existsSync(manifest)) problems.push(`${name} ${e.version} missing`);
      else {
        const version = JSON.parse(readFileSync(manifest, 'utf8')).version;
        if (version !== e.version) problems.push(`${name} ${version} installed, ${e.version} locked`);
      }
    }
    const shown = problems.slice(0, 5).join(', ') + (problems.length > 5 ? `, and ${problems.length - 5} more` : '');
    treeChecked.set(key, problems.length ? `node_modules in ${where} does not match package-lock.json: ${shown}. Run: npm ci` : null);
  }
  const problem = treeChecked.get(key);
  if (problem) throw new NodeToolError(problem);
}

/**
 * The command for a package's executable, run with this Node (no .cmd shims, no shell).
 * `tools.<bin>.command` in the config replaces it (fake tools in tests); the version it reports
 * must still match the lock file.
 * @param {{ repoRoot: string, pkgDir: string, pkg: string, bin: string, override?: string[] }} input
 * @returns {Promise<{ command: string[], version: string }>}
 */
export async function resolveNodeTool({ repoRoot, pkgDir, pkg, bin, override }) {
  const locked = lockedPackage(repoRoot, pkgDir, pkg);
  if (override) {
    const run = await runTool(override, ['--version'], { cwd: pkgDir, timeoutMs: 60_000 });
    const version = parseVersion(`${run.stdout}\n${run.stderr}`);
    if (version !== locked.version) {
      throw new NodeToolError(`${bin} reports version ${version ?? '(none)'}, but the lock file pins ${pkg} ${locked.version}.`);
    }
    return { command: override, version };
  }
  const bins = typeof locked.manifest.bin === 'string' ? { [pkg.split('/').pop() ?? pkg]: locked.manifest.bin } : (locked.manifest.bin ?? {});
  const script = bins[bin];
  if (!script) throw new NodeToolError(`${pkg} ${locked.version} has no "${bin}" executable.`);
  return { command: [process.execPath, join(locked.dir, script)], version: locked.version };
}
