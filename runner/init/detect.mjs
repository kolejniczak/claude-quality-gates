// Which stacks a repo has, from the files git knows of: a .NET solution, Node/TypeScript packages
// with a lock file, and Python files, which have no recipe and are listed as not gated.

import { posix } from 'node:path';
import { underPath } from '../glob.mjs';

/**
 * The stacks part of a config, as the schema admits it.
 * @typedef {import('../config.mjs').RawConfig['stacks']} Stacks
 * @typedef {{ stacks: Stacks, notes: string[] }} Detection
 */

/** The folder of a repo-relative file, '.' at the root. @param {string} file */
const folderOf = (file) => posix.dirname(file);

/** @param {string} file */
const depth = (file) => file.split('/').length;

/** @param {string} file */
const inNodeModules = (file) => file.split('/').includes('node_modules');

/**
 * The shallowest solution, ties broken by name, and a note naming the others.
 * @param {string[]} files @returns {{ dotnet?: NonNullable<Stacks['dotnet']>, notes: string[] }}
 */
function detectDotnet(files) {
  const solutions = files.filter((f) => /\.slnx?$/i.test(f)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  const [solution, ...others] = solutions;
  if (!solution) return { notes: [] };
  const notes = others.length ? [`several .NET solutions: init uses ${solution}, not ${others.join(', ')}`] : [];
  return { dotnet: { paths: [folderOf(solution)], solution }, notes };
}

/**
 * Folders with a package.json and a package-lock.json, and a note for each package.json without
 * the lock file, which the TypeScript recipe needs.
 * @param {string[]} files @returns {{ typescript?: NonNullable<Stacks['typescript']>, notes: string[] }}
 */
function detectTypescript(files) {
  const has = new Set(files);
  const packages = files.filter((f) => posix.basename(f) === 'package.json' && !inNodeModules(f)).map(folderOf).sort();
  const lockPath = (/** @type {string} */ dir) => (dir === '.' ? 'package-lock.json' : `${dir}/package-lock.json`);
  const locked = packages.filter((dir) => has.has(lockPath(dir)));
  const notes = packages
    .filter((dir) => !locked.includes(dir))
    .map((dir) => `${dir === '.' ? 'the repo root' : dir} has a package.json but no package-lock.json: not a TypeScript stack`);
  return { ...(locked.length ? { typescript: { paths: locked } } : {}), notes };
}

/**
 * The top-level files and folders holding Python files outside the gated stacks.
 * @param {string[]} files @param {string[]} gated
 * @returns {NonNullable<Stacks['python']> | undefined}
 */
function detectPython(files, gated) {
  const python = files.filter((f) => f.endsWith('.py') && !gated.some((p) => underPath(p, f)));
  const paths = [...new Set(python.map((f) => f.split('/')[0]))].sort();
  return paths.length ? { paths } : undefined;
}

/**
 * The stacks of a repo from its files (repo-relative, with /).
 * @param {string[]} files
 * @returns {Detection}
 */
export function detectStacks(files) {
  const dotnet = detectDotnet(files);
  const typescript = detectTypescript(files);
  const gated = [...(dotnet.dotnet?.paths ?? []), ...(typescript.typescript?.paths ?? [])];
  const python = detectPython(files, gated);
  return {
    stacks: {
      ...(dotnet.dotnet ? { dotnet: dotnet.dotnet } : {}),
      ...(typescript.typescript ? { typescript: typescript.typescript } : {}),
      ...(python ? { python } : {}),
    },
    notes: [...dotnet.notes, ...typescript.notes],
  };
}
