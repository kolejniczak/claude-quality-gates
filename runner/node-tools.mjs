// TypeScript tools come from the package's own lock file and node_modules; the runner never
// installs them. A tool the lock file does not list is missing (ERROR, naming the install
// command); one installed at a version other than the locked one is ERROR too.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ToolMissingError, parseVersion, runTool, errorMessage } from './exec.mjs';
import { NPM_RESTORE, npmAdd } from './pins.mjs';
import { boolean, decode, formatFailure, oneOf, optional, recordOf, shape, string, unknown } from './decode.mjs';
import { asString, isObject, parseJson } from './json.mjs';

export class NodeToolError extends Error {}

/**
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
/** How many tree problems the error lists before counting the rest. */
const SHOWN_PROBLEMS = 5;

const flag = optional(boolean);
/** A package-lock.json entry (lockfileVersion 2 or 3): the parts the runner reads. */
const lockEntry = shape({ version: optional(string), optional: flag, link: flag, dev: flag });
/** @typedef {import('./decode.mjs').Infer<typeof lockEntry>} LockEntry */
const lockPackages = shape({ packages: recordOf(lockEntry) });
/** Any JSON object. */
const jsonObject = recordOf(unknown);
/**
 * An installed package.json: the fields the runner reads. A main of false is npm's "no entry
 * point". Export targets stay unknown: real ones nest conditions, and readExports picks them out.
 */
const packageJson = shape({
  version: optional(string),
  main: optional(oneOf(string, boolean)),
  bin: optional(oneOf(string, recordOf(string))),
  exports: optional(oneOf(string, recordOf(unknown))),
});

/** @param {string} path @param {string} reason */
const unreadable = (path, reason) => new NodeToolError(`${path} cannot be read: ${reason}`);

/**
 * The value `decoder` accepts, or the NodeToolError naming the file and the failure.
 * @template T
 * @param {string} path
 * @param {import('./decode.mjs').Decoder<T>} decoder
 * @param {unknown} value
 * @returns {T}
 */
function decodeFile(path, decoder, value) {
  const result = decode(decoder, value);
  if (!result.ok) throw unreadable(path, formatFailure(result));
  return result.value;
}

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
 * Check a parsed lock file once: packages is an object of entries whose version is a string and
 * whose flags are booleans (or absent).
 * @param {unknown} raw
 * @param {string} path
 * @returns {Lock}
 */
function asLock(raw, path) {
  const lock = decodeFile(path, jsonObject, raw);
  if (!lock.packages) throw new NodeToolError(`${path} is lockfileVersion ${String(lock.lockfileVersion)}; the runner reads version 2 or 3 (npm 7+).`);
  return { lockfileVersion: lock.lockfileVersion, packages: decodeFile(path, lockPackages, lock).packages };
}

/** @param {unknown} v @returns {string | ExportConditions | undefined} */
const exportTarget = (v) => (typeof v === 'string' ? v : isObject(v) ? { import: asString(v.import), default: asString(v.default) } : undefined);

/**
 * @param {readonly [string, string | ExportConditions | undefined]} entry
 * @returns {entry is readonly [string, string | ExportConditions]}
 */
const hasTarget = (entry) => entry[1] !== undefined;

/**
 * The exports of a manifest, without the targets of an unexpected type.
 * @param {string | Record<string, unknown> | undefined} exports
 * @returns {PackageManifest['exports']}
 */
function readExports(exports) {
  if (exports === undefined || typeof exports === 'string') return exports;
  const targets = Object.entries(exports).map(([key, value]) => /** @type {const} */ ([key, exportTarget(value)]));
  return Object.fromEntries(targets.filter(hasTarget));
}

/**
 * Read an installed package.json: the fields the runner reads, decoded (one of the wrong type
 * cannot be read), and of its exports only the targets the runner reads (an export condition that
 * is not a string, for one, is left out).
 * @param {string} path
 * @returns {PackageManifest}
 */
function readManifest(path) {
  const raw = decodeFile(path, packageJson, parseJson(readFileSync(path, 'utf8')));
  /** @type {PackageManifest} */
  const manifest = { version: raw.version, main: asString(raw.main) };
  if (raw.bin !== undefined) manifest.bin = raw.bin;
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
function lockedVersion(lockFile, pkgDir, name) {
  const versions = nodeModulesPrefixes(lockFile.dir, pkgDir).map((prefix) => lockFile.lock.packages[prefix + name]?.version);
  return versions.find(Boolean) ?? null;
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
 * A package's version in the lock file and in node_modules, each null when it is not there. No
 * lock file is a NodeToolError.
 * @param {string} repoRoot
 * @param {string} pkgDir absolute
 * @param {string} name npm package
 * @returns {{ locked: string | null, installed: string | null }}
 */
export function lockState(repoRoot, pkgDir, name) {
  const lockFile = findLock(repoRoot, pkgDir);
  return { locked: lockedVersion(lockFile, pkgDir, name), installed: installedPackage(lockFile.dir, pkgDir, name)?.manifest.version ?? null };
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
  if (!locked) throw new ToolMissingError(name, npmAdd(name, where), 'not in the lock file');
  const installed = installedPackage(lockFile.dir, pkgDir, name);
  if (!installed) throw new NodeToolError(`${name} ${locked} is in the lock file but not installed in ${where}. Run: ${NPM_RESTORE}`);
  if (installed.manifest.version !== locked) {
    throw new NodeToolError(`${name} ${installed.manifest.version} is installed in ${where}, but the lock file pins ${locked}. Run: ${NPM_RESTORE}`);
  }
  assertTreeMatchesLock(lockFile, pkgDir, where);
  return { version: locked, dir: installed.dir, manifest: installed.manifest };
}

/** @type {Map<string, string | null>} lock file path -> problem, checked once per process */
const treeChecked = new Map();

/**
 * Whether the lock file installs this entry in one of these node_modules. Optional packages
 * (platform-specific builds) may be absent; linked ones are not copies.
 * @param {string} key lock file key: the package's folder, relative to the lock file
 * @param {LockEntry} entry
 * @param {string[]} prefixes
 */
const mustBeInstalled = (key, entry, prefixes) => prefixes.some((p) => key.startsWith(p)) && !entry.optional && !entry.link && Boolean(entry.version);

/**
 * What is wrong with the installed copy of a locked package, or null.
 * @param {string} lockDir
 * @param {string} key lock file key
 * @param {string} locked version
 */
function installProblem(lockDir, key, locked) {
  const manifest = join(lockDir, key, 'package.json');
  const name = key.slice(key.lastIndexOf(NODE_MODULES) + NODE_MODULES.length);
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
    .filter(([key, entry]) => mustBeInstalled(key, entry, prefixes))
    .map(([key, entry]) => installProblem(lockFile.dir, key, /** @type {string} */ (entry.version)))
    .filter((problem) => problem !== null);
}

/** @param {string[]} problems */
function formatProblems(problems) {
  const more = problems.length - SHOWN_PROBLEMS;
  return problems.slice(0, SHOWN_PROBLEMS).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

/**
 * The error for a node_modules that does not match the lock file, or null.
 * @param {LockFile} lockFile
 * @param {string} pkgDir
 * @param {string} where
 */
function treeMismatchMessage(lockFile, pkgDir, where) {
  const problems = treeProblems(lockFile, pkgDir);
  return problems.length ? `node_modules in ${where} does not match package-lock.json: ${formatProblems(problems)}. Run: ${NPM_RESTORE}` : null;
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
  if (!treeChecked.has(key)) treeChecked.set(key, treeMismatchMessage(lockFile, pkgDir, where));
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
