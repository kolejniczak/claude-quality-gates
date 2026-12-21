// What the audit lists: every crap-allow marker, Stryker suppression, criticalPaths exclusion and
// OSV exception in the repo, not only those in a scope. It reads the files git knows of or would
// add (tracked plus untracked, not ignored); markers and suppressions count in source files only,
// as the checks read them, so test files, build output and installed packages are left out.
// crap-allow markers count in .NET source only: the .NET CRAP check is the only one that reads
// them. An exclusion counts the files it takes out of mutation among all those files, as
// criticalPaths are read for every stack. Read-only: it writes nothing.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanMarkers } from './checks/crap.mjs';
import { auditExceptions } from './checks/osv-exceptions.mjs';
import { errorMessage } from './exec.mjs';
import { STACKS, fileKind } from './file-kinds.mjs';
import { trackedFiles } from './git.mjs';
import { exclusionEffects } from './glob.mjs';
import { auditSuppressions } from './mutation/suppressions.mjs';

/**
 * @typedef {Omit<import('./checks/crap.mjs').Marker, 'method'>} MarkerEntry
 * @typedef {{ file: string, line: number, mutators: string[], reason: string, problem?: string }} SuppressionEntry
 * @typedef {{ file: string, found: boolean, exceptions: import('./checks/osv-exceptions.mjs').Exception[], problems: string[] }} OsvEntries
 * @typedef {{ glob: string, excludes: number, problem?: string }} ExclusionEntry
 * @typedef {{ markers: MarkerEntry[], suppressions: SuppressionEntry[], exclusions: ExclusionEntry[] | null, osv: OsvEntries }} Inventory
 *   exclusions: null when there is no config to read criticalPaths from
 * @typedef {{ osvConfig?: string, criticalPaths?: string[] }} InventorySources what the quality-gates
 *   config says: the OSV-Scanner config, repo-relative, and criticalPaths; leave criticalPaths out
 *   when the config cannot be loaded
 */

const NOTHING_MATCHED = 'matches no tracked file: a typo or a renamed folder?';

/**
 * @param {string} repoRoot
 * @param {Date} today an OSV exception that ended before it has expired
 * @param {InventorySources} [sources]
 * @returns {Inventory}
 */
export function inventory(repoRoot, today, { osvConfig = 'osv-scanner.toml', criticalPaths } = {}) {
  const files = trackedFiles(repoRoot).sort();
  /** @type {Inventory} */
  const found = { markers: [], suppressions: [], exclusions: criticalPaths ? exclusionsIn(criticalPaths, files) : null, osv: readOsv(repoRoot, osvConfig, today) };
  for (const file of files) {
    const stack = STACKS.find((s) => fileKind(s, file) === 'source');
    // A tracked file deleted from the working tree has nothing left to read.
    if (!stack || !existsSync(join(repoRoot, file))) continue;
    const text = readFileSync(join(repoRoot, file), 'utf8');
    if (stack === 'dotnet') found.markers.push(...scanMarkers(file, text));
    found.suppressions.push(...suppressionsIn(file, text, stack));
  }
  return found;
}

/**
 * The suppressions in one file, sound or not, in line order.
 * @param {string} file @param {string} text @param {import('./file-kinds.mjs').Stack} stack
 * @returns {SuppressionEntry[]}
 */
function suppressionsIn(file, text, stack) {
  const { suppressions, problems } = auditSuppressions({ file, text, stack, changed: 'all' });
  /** @type {SuppressionEntry[]} */
  const sound = suppressions.map(({ line, mutators, reason }) => ({ file, line, mutators, reason }));
  /** @type {SuppressionEntry[]} */
  const broken = problems.map(({ line, message }) => ({ file, line, mutators: [], reason: '', problem: message }));
  return [...sound, ...broken].sort((a, b) => a.line - b.line);
}

/**
 * Each exclusion in criticalPaths with the files it takes out of mutation; one that matches no file is a problem.
 * @param {string[]} criticalPaths @param {string[]} files
 * @returns {ExclusionEntry[]}
 */
function exclusionsIn(criticalPaths, files) {
  return exclusionEffects(criticalPaths, files).map(({ glob, matched, excluded }) => (matched ? { glob, excludes: excluded } : { glob, excludes: 0, problem: NOTHING_MATCHED }));
}

/**
 * The exceptions in the OSV config and their problems; none when there is no config.
 * @param {string} repoRoot @param {string} file @param {Date} today
 * @returns {OsvEntries}
 */
function readOsv(repoRoot, file, today) {
  const path = join(repoRoot, file);
  if (!existsSync(path)) return { file, found: false, exceptions: [], problems: [] };
  try {
    const { exceptions, problems } = auditExceptions(readFileSync(path, 'utf8'), file, today);
    return { file, found: true, exceptions, problems: problems.map((p) => p.message) };
  } catch (e) {
    return { file, found: true, exceptions: [], problems: [`${file} cannot be read: ${errorMessage(e)}`] };
  }
}

/**
 * The inventory as report lines: each list under its count, one line per entry.
 * @param {Inventory} found
 * @returns {string[]}
 */
export function inventoryLines({ markers, suppressions, exclusions, osv }) {
  return [
    ...section('crap-allow markers', markers.map((m) => entryLine(m, `ceiling ${m.ceiling} — ${m.reason}`))),
    ...section('Stryker suppressions', suppressions.map((s) => entryLine(s, `${s.mutators.join(', ')} — ${s.reason}`))),
    ...exclusionLines(exclusions),
    ...osvLines(osv),
  ];
}

/** @param {string} title @param {string[]} entries */
function section(title, entries) {
  return [`${title}: ${entries.length || 'none'}`, ...entries];
}

/** @param {{ file: string, line: number, problem?: string }} entry @param {string} sound what a sound entry shows */
function entryLine(entry, sound) {
  return `  ${entry.file}:${entry.line}  ${entry.problem ? `PROBLEM ${entry.problem}` : sound}`;
}

/** @param {ExclusionEntry[] | null} exclusions */
function exclusionLines(exclusions) {
  if (!exclusions) return ['mutation exclusions: unknown (the quality-gates config cannot be loaded)'];
  if (!exclusions.length) return ['mutation exclusions: none'];
  return [
    `mutation exclusions in criticalPaths: ${exclusions.length}`,
    ...exclusions.map((e) => `  ${e.glob}  ${e.problem ? `PROBLEM ${e.problem}` : `excludes ${e.excludes} tracked file${e.excludes === 1 ? '' : 's'}`}`),
  ];
}

/** @param {OsvEntries} osv */
function osvLines({ file, found, exceptions, problems }) {
  if (!found) return [`OSV exceptions: none (no ${file})`];
  return [
    `OSV exceptions in ${file}: ${exceptions.length}`,
    ...exceptions.map((e) => `  ${e.id}  ${e.package}  until ${e.effectiveUntil} — ${e.reason}`),
    ...problems.map((p) => `  PROBLEM ${p}`),
  ];
}
