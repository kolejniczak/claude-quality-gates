// TypeScript tools come from the package's own lock file and node_modules; the runner never
// installs them. A tool the lock file does not list is missing (ERROR, naming the install
// command); one installed at a version other than the locked one is ERROR too.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ToolMissingError, parseVersion, runTool, errorMessage } from './exec.mjs';
import { asString, isObject, parseJson } from './json.mjs';

export class NodeToolError extends Error {}

/**
 * The parts of package-lock.json (lockfileVersion 2 or 3) the runner reads.
 * @typedef {{ version?: string, optional?: boolean, link?: boolean, dev?: boolean }} LockEntry
 * @typedef {{ lockfileVersion?: unknown, packages: Record<string, LockEntry> }} Lock
 * The parts of an installed package's package.json the runner reads.
 * @typedef {{ import?: string, default?: string }} ExportConditions
 * @typedef {{
 *   version?: string,
 *   bin?: string | Record<string, string>,
 *   exports?: string | Record<string, string | ExportConditions>,
 *   main?: string,
 * }} PackageManifest
 */

/** @param {[string, unknown]} entry @returns {entry is [string, string]} */
const isStringEntry = (entry) => typeof entry[1] === 'string';

/** @param {unknown} v @returns {v is boolean | undefined} */
const isFlag = (v) => v === undefined || typeof v === 'boolean';

/**
 * Check a parsed lock file once: packages is an object of entries whose version is a string and
 * whose flags are booleans (or absent).
 * @param {unknown} lock
 * @param {string} path
 * @returns {Lock}
 */
function asLock(lock, path) {
  if (!isObject(lock)) throw new NodeToolError(`${path} cannot be read: not a JSON object`);
  const { packages } = lock;
  if (!packages) throw new NodeToolError(`${path} is lockfileVersion ${String(lock.lockfileVersion)}; the runner reads version 2 or 3 (npm 7+).`);
  if (!isObject(packages)) throw new NodeToolError(`${path} cannot be read: "packages" is not an object`);
  for (const [key, entry] of Object.entries(packages)) {
    const valid = isObject(entry) && (entry.version === undefined || typeof entry.version === 'string')
      && isFlag(entry.optional) && isFlag(entry.link) && isFlag(entry.dev);
    if (!valid) throw new NodeToolError(`${path} cannot be read: packages["${key}"] is not a valid entry`);
  }
  return { lockfileVersion: lock.lockfileVersion, packages: /** @type {Record<string, LockEntry>} */ (packages) };
}

/**
 * Read an installed package.json, keeping the fields the runner reads where they have the
 * expected type (an export condition that is not a string, for one, is left out).
 * @param {string} path
 * @returns {PackageManifest}
 */
function readManifest(path) {
  const raw = parseJson(readFileSync(path, 'utf8'));
  if (!isObject(raw)) throw new NodeToolError(`${path} is not a JSON object`);
  /** @param {unknown} v @returns {Record<string, string> | undefined} */
  const strings = (v) => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(isStringEntry)) : undefined);
  /** @param {unknown} v @returns {string | ExportConditions | undefined} */
  const target = (v) => (typeof v === 'string' ? v : isObject(v) ? { import: asString(v.import), default: asString(v.default) } : undefined);
  /** @type {PackageManifest} */
  const manifest = { version: asString(raw.version), main: asString(raw.main) };
  const bin = typeof raw.bin === 'string' ? raw.bin : strings(raw.bin);
  if (bin !== undefined) manifest.bin = bin;
  if (typeof raw.exports === 'string') manifest.exports = raw.exports;
  else if (isObject(raw.exports)) {
    /** @type {Record<string, string | ExportConditions>} */
    const exports = {};
    for (const [key, value] of Object.entries(raw.exports)) {
      const t = target(value);
      if (t !== undefined) exports[key] = t;
    }
    manifest.exports = exports;
  }
  return manifest;
}

/**
 * The npm lock file that governs a package: the nearest package-lock.json from the package up
 * to the repo root.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @returns {{ path: string, dir: string, lock: Lock }}
 */
export function findLock(repoRoot, pkgDir) {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const npm = join(dir, 'package-lock.json');
    if (existsSync(npm)) {
      let parsed;
      try {
        parsed = parseJson(readFileSync(npm, 'utf8'));
      } catch (e) {
        throw new NodeToolError(`${npm} cannot be read: ${errorMessage(e)}`);
      }
      return { path: npm, dir, lock: asLock(parsed, npm) };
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
 * @param {{ dir: string, lock: Lock }} lockFile
 * @param {string} pkgDir absolute
 * @param {string} name
 */
export function lockedVersion(lockFile, pkgDir, name) {
  const rel = relative(lockFile.dir, pkgDir).replaceAll('\\', '/');
  const keys = [...(rel ? [`${rel}/node_modules/${name}`] : []), `node_modules/${name}`];
  for (const key of keys) {
    const entry = lockFile.lock.packages[key];
    if (entry?.version) return entry.version;
  }
  return null;
}

/**
 * The installed copy of a package, searched like Node does: node_modules from the package up to
 * the lock file's folder.
 * @param {string} lockDir
 * @param {string} pkgDir
 * @param {string} name
 * @returns {{ dir: string, manifest: PackageManifest } | null}
 */
export function installedPackage(lockDir, pkgDir, name) {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(manifest)) return { dir: dirname(manifest), manifest: readManifest(manifest) };
    if (resolve(dir) === resolve(lockDir) || dirname(dir) === dir) return null;
  }
}

/**
 * Check that a package is locked and installed at the locked version.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @param {string} name npm package
 * @returns {{ version: string, dir: string, manifest: PackageManifest }}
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
 * @param {{ path: string, dir: string, lock: Lock }} lockFile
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
    for (const [path, e] of Object.entries(lockFile.lock.packages)) {
      if (!prefixes.some((p) => path.startsWith(p)) || e.optional || e.link || !e.version) continue;
      const manifest = join(lockFile.dir, path, 'package.json');
      const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      if (!existsSync(manifest)) problems.push(`${name} ${e.version} missing`);
      else {
        const { version } = readManifest(manifest);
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
