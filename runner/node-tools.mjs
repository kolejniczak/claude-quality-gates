// TypeScript tools come from the package's own lock file and node_modules; the runner never
// installs them. A tool the lock file does not list is missing (ERROR, naming the install
// command); one installed at a version other than the locked one is ERROR too.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ToolMissingError, parseVersion, runTool, errorMessage } from './exec.mjs';
import { asString, isBoolean, isObject, optional, optionalString, parseJson } from './json.mjs';

export class NodeToolError extends Error {}

/**
 * The parts of package-lock.json (lockfileVersion 2 or 3) the runner reads.
 * @typedef {{ version?: string, optional?: boolean, link?: boolean, dev?: boolean }} LockEntry
 * @typedef {{ lockfileVersion?: unknown, packages: Record<string, LockEntry> }} Lock
 * @typedef {{ path: string, dir: string, lock: Lock }} LockFile
 * The parts of an installed package's package.json the runner reads.
 * @typedef {{ import?: string, default?: string }} ExportConditions
 * @typedef {{
 *   version?: string,
 *   bin?: string | Record<string, string>,
 *   exports?: string | Record<string, string | ExportConditions>,
 *   main?: string,
 * }} PackageManifest
 */

const NODE_MODULES = 'node_modules/';
const OTHER_LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const LOCK_FLAGS = /** @type {const} */ (['optional', 'link', 'dev']);
/** How many tree problems the error lists before counting the rest. */
const SHOWN_PROBLEMS = 5;

/** @param {[string, unknown]} entry @returns {entry is [string, string]} */
const isStringEntry = (entry) => typeof entry[1] === 'string';

const isFlag = optional(isBoolean);

/**
 * A lock entry whose version is a string and whose flags are booleans (or absent).
 * @param {unknown} entry
 */
const isLockEntry = (entry) => isObject(entry) && optionalString(entry.version) && LOCK_FLAGS.every((flag) => isFlag(entry[flag]));

/** @param {string} path @param {string} reason */
const unreadable = (path, reason) => new NodeToolError(`${path} cannot be read: ${reason}`);

/**
 * Whether a walk up from a folder stops here: at `top`, or at the filesystem root.
 * @param {string} dir
 * @param {string} top
 */
const isTop = (dir, top) => resolve(dir) === resolve(top) || dirname(dir) === dir;

/**
 * The lock file key prefixes of the node_modules a package sees: its own (when it is not the
 * lock file's folder), then the lock file folder's.
 * @param {string} lockDir
 * @param {string} pkgDir
 */
function nodeModulesPrefixes(lockDir, pkgDir) {
  const rel = relative(lockDir, pkgDir).replaceAll('\\', '/');
  return [...(rel ? [`${rel}/${NODE_MODULES}`] : []), NODE_MODULES];
}

/**
 * The packages object of a parsed lock file.
 * @param {Record<string, unknown>} lock
 * @param {string} path
 */
function lockPackages(lock, path) {
  const { packages } = lock;
  if (!packages) throw new NodeToolError(`${path} is lockfileVersion ${String(lock.lockfileVersion)}; the runner reads version 2 or 3 (npm 7+).`);
  if (!isObject(packages)) throw unreadable(path, '"packages" is not an object');
  return packages;
}

/**
 * Check a parsed lock file once: packages is an object of entries whose version is a string and
 * whose flags are booleans (or absent).
 * @param {unknown} lock
 * @param {string} path
 * @returns {Lock}
 */
function asLock(lock, path) {
  if (!isObject(lock)) throw unreadable(path, 'not a JSON object');
  const packages = lockPackages(lock, path);
  const invalid = Object.keys(packages).find((key) => !isLockEntry(packages[key]));
  if (invalid !== undefined) throw unreadable(path, `packages["${invalid}"] is not a valid entry`);
  return { lockfileVersion: lock.lockfileVersion, packages: /** @type {Record<string, LockEntry>} */ (packages) };
}

/** @param {unknown} v @returns {Record<string, string> | undefined} */
const strings = (v) => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(isStringEntry)) : undefined);

/** @param {unknown} v @returns {string | ExportConditions | undefined} */
const exportTarget = (v) => (typeof v === 'string' ? v : isObject(v) ? { import: asString(v.import), default: asString(v.default) } : undefined);

/** @param {unknown} bin @returns {PackageManifest['bin']} */
const readBin = (bin) => (typeof bin === 'string' ? bin : strings(bin));

/**
 * The exports of a manifest, without the targets of an unexpected type.
 * @param {unknown} exports
 * @returns {PackageManifest['exports']}
 */
function readExports(exports) {
  if (typeof exports === 'string') return exports;
  if (!isObject(exports)) return undefined;
  const targets = Object.entries(exports).map(([key, value]) => /** @type {const} */ ([key, exportTarget(value)]));
  return Object.fromEntries(targets.filter(hasTarget));
}

/**
 * @param {readonly [string, string | ExportConditions | undefined]} entry
 * @returns {entry is readonly [string, string | ExportConditions]}
 */
const hasTarget = (entry) => entry[1] !== undefined;

/**
 * Read an installed package.json, keeping the fields the runner reads where they have the
 * expected type (an export condition that is not a string, for one, is left out).
 * @param {string} path
 * @returns {PackageManifest}
 */
function readManifest(path) {
  const raw = parseJson(readFileSync(path, 'utf8'));
  if (!isObject(raw)) throw new NodeToolError(`${path} is not a JSON object`);
  /** @type {PackageManifest} */
  const manifest = { version: asString(raw.version), main: asString(raw.main) };
  const bin = readBin(raw.bin);
  if (bin !== undefined) manifest.bin = bin;
  const exports = readExports(raw.exports);
  if (exports !== undefined) manifest.exports = exports;
  return manifest;
}

/** @param {string} path */
function readLockJson(path) {
  try {
    return parseJson(readFileSync(path, 'utf8'));
  } catch (e) {
    throw unreadable(path, errorMessage(e));
  }
}

/**
 * The npm lock file in a folder, or null.
 * @param {string} dir
 * @returns {LockFile | null}
 */
function npmLockIn(dir) {
  const path = join(dir, 'package-lock.json');
  return existsSync(path) ? { path, dir, lock: asLock(readLockJson(path), path) } : null;
}

/** @param {string} dir */
function refuseOtherLocks(dir) {
  const other = OTHER_LOCKS.map((name) => join(dir, name)).find((path) => existsSync(path));
  if (other) throw new NodeToolError(`${other}: only npm lock files (package-lock.json) are supported for now.`);
}

/**
 * The npm lock file that governs a package: the nearest package-lock.json from the package up
 * to the repo root.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @returns {LockFile}
 */
export function findLock(repoRoot, pkgDir) {
  for (let dir = pkgDir; ; dir = dirname(dir)) {
    const lockFile = npmLockIn(dir);
    if (lockFile) return lockFile;
    refuseOtherLocks(dir);
    if (isTop(dir, repoRoot)) break;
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
  const keys = nodeModulesPrefixes(lockFile.dir, pkgDir).map((prefix) => prefix + name);
  const key = keys.find((k) => lockFile.lock.packages[k]?.version);
  return key === undefined ? null : /** @type {string} */ (lockFile.lock.packages[key].version);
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
    if (isTop(dir, lockDir)) return null;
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
 * Whether the lock file installs this entry in one of these node_modules. Optional packages
 * (platform-specific builds) may be absent; linked ones are not copies.
 * @param {string} path
 * @param {LockEntry} entry
 * @param {string[]} prefixes
 */
const mustBeInstalled = (path, entry, prefixes) => prefixes.some((p) => path.startsWith(p)) && !entry.optional && !entry.link && Boolean(entry.version);

/**
 * What is wrong with the installed copy of a locked package, or null.
 * @param {string} lockDir
 * @param {string} path lock file key
 * @param {string} locked version
 */
function installProblem(lockDir, path, locked) {
  const manifest = join(lockDir, path, 'package.json');
  const name = path.slice(path.lastIndexOf(NODE_MODULES) + NODE_MODULES.length);
  if (!existsSync(manifest)) return `${name} ${locked} missing`;
  const { version } = readManifest(manifest);
  return version === locked ? null : `${name} ${version} installed, ${locked} locked`;
}

/**
 * Every package the lock file installs for this package that is not in node_modules at its
 * locked version.
 * @param {LockFile} lockFile
 * @param {string} pkgDir
 * @returns {string[]}
 */
function treeProblems(lockFile, pkgDir) {
  const prefixes = nodeModulesPrefixes(lockFile.dir, pkgDir);
  return Object.entries(lockFile.lock.packages)
    .filter(([path, entry]) => mustBeInstalled(path, entry, prefixes))
    .map(([path, entry]) => installProblem(lockFile.dir, path, /** @type {string} */ (entry.version)))
    .filter((problem) => problem !== null);
}

/** @param {string[]} problems */
function listProblems(problems) {
  const more = problems.length - SHOWN_PROBLEMS;
  return problems.slice(0, SHOWN_PROBLEMS).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

/**
 * The error for a node_modules that does not match the lock file, or null.
 * @param {LockFile} lockFile
 * @param {string} pkgDir
 * @param {string} where
 */
function treeProblem(lockFile, pkgDir, where) {
  const problems = treeProblems(lockFile, pkgDir);
  return problems.length ? `node_modules in ${where} does not match package-lock.json: ${listProblems(problems)}. Run: npm ci` : null;
}

/**
 * Every package the lock file installs for this package is in node_modules at its locked
 * version. A stale node_modules otherwise shows up as misleading type errors or test failures.
 * @param {LockFile} lockFile
 * @param {string} pkgDir
 * @param {string} where
 */
function assertTreeMatchesLock(lockFile, pkgDir, where) {
  const key = `${lockFile.path}|${pkgDir}`;
  if (!treeChecked.has(key)) treeChecked.set(key, treeProblem(lockFile, pkgDir, where));
  const problem = treeChecked.get(key);
  if (problem) throw new NodeToolError(problem);
}

/**
 * A package's executables by name; a string `bin` is named after the package.
 * @param {string} pkg
 * @param {PackageManifest} manifest
 * @returns {Record<string, string>}
 */
const binsOf = (pkg, manifest) => (typeof manifest.bin === 'string' ? { [pkg.split('/').pop() ?? pkg]: manifest.bin } : (manifest.bin ?? {}));

/**
 * The `tools.<bin>.command` override, once the version it reports matches the locked one.
 * @param {string[]} override
 * @param {{ pkgDir: string, pkg: string, bin: string, locked: string }} tool
 */
async function checkedOverride(override, { pkgDir, pkg, bin, locked }) {
  const run = await runTool(override, ['--version'], { cwd: pkgDir, timeoutMs: 60_000 });
  const version = parseVersion(`${run.stdout}\n${run.stderr}`);
  if (version !== locked) throw new NodeToolError(`${bin} reports version ${version ?? '(none)'}, but the lock file pins ${pkg} ${locked}.`);
  return { command: override, version };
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
  if (override) return checkedOverride(override, { pkgDir, pkg, bin, locked: locked.version });
  const script = binsOf(pkg, locked.manifest)[bin];
  if (!script) throw new NodeToolError(`${pkg} ${locked.version} has no "${bin}" executable.`);
  return { command: [process.execPath, join(locked.dir, script)], version: locked.version };
}
