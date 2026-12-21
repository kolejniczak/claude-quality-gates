// The runner's part of /quality-gates:audit. The audit is read-only, and proves it: `audit` records
// git status before anything runs, runs every check but mutation on the whole repo (report-only;
// the runner writes only to its gitignored output folder and refuses to run when that folder is
// not ignored), lists every crap-allow marker, Stryker suppression, criticalPaths exclusion and OSV
// exception, and prints the command that records git status after. `audit-after` compares the
// two, so the comparison is the runner's, not the model's. Claude does the reading and judging in
// between.

import { main } from './cli.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { git } from './git.mjs';
import { inventory, inventoryLines } from './inventory.mjs';
import { CHECKS, MUTATION_CHECKS } from './run.mjs';
import { worktreeState } from './worktree-state.mjs';

const AUDIT_USAGE = 'usage: /quality-gates:audit';
const AFTER_USAGE = 'usage: commands.mjs audit-after <state id>';
const DEFAULT_OSV = 'the quality-gates config cannot be loaded, so this is the default osv-scanner.toml, which the checks may not use';
const NOT_MUTATION = CHECKS.map((c) => c.name).filter((name) => !MUTATION_CHECKS.includes(name));

/**
 * @typedef {(line: string) => void} Log
 * @typedef {{ log: Log, entry: string, now?: () => Date }} AuditIo entry: the command entry's path,
 *   for the audit-after command line
 */

/**
 * /quality-gates:audit. Report-only like the other commands: a refusal exits 0 with the usage.
 * @param {string[]} args @param {AuditIo} io
 * @returns {Promise<number>}
 */
export async function runAudit(args, { log, entry, now = () => new Date() }) {
  if (args.length > 0) {
    log(`audit takes no arguments\n${AUDIT_USAGE}`);
    return 0;
  }
  const repoRoot = topLevel();
  const before = worktreeState(repoRoot);
  stateLines('before', before).forEach((line) => log(line));
  await main(['--repo', repoRoot, '--mode', 'manual', '--whole', '--only', NOT_MUTATION.join(','), '--report-only'], { log });
  log(`not run by the audit: ${MUTATION_CHECKS.join(', ')} (mutation takes long; run /quality-gates:mutate --all)`);
  const sources = configSources(repoRoot);
  inventoryLines(inventory(repoRoot, now(), sources)).forEach((line) => log(line));
  if (sources.osvConfig === undefined) log(`  PROBLEM ${DEFAULT_OSV}`);
  log(`after the audit: node "${entry}" audit-after ${before.id}`);
  return 0;
}

/**
 * Git status after the audit, against the state id it printed before: 0 when identical, 1 when not.
 * @param {string[]} args @param {{ log: Log }} io
 * @returns {number}
 */
export function auditAfter(args, { log }) {
  if (args.length !== 1) {
    log(`audit-after takes the state id the audit printed\n${AFTER_USAGE}`);
    return 2;
  }
  const after = worktreeState(topLevel());
  stateLines('after', after).forEach((line) => log(line));
  const same = after.id === args[0];
  log(same ? 'unchanged: git status is identical to the one before the audit' : `CHANGED: git status differs from the one before the audit (${args[0]})`);
  return same ? 0 : 1;
}

/** The repo the command runs in: git's top level from the working directory. */
const topLevel = () => git(process.cwd(), ['rev-parse', '--show-toplevel']).stdout.trim();

/** @param {'before' | 'after'} when @param {{ id: string, entries: string[] }} state */
function stateLines(when, { id, entries }) {
  return [`git status ${when}  ${id}`, ...(entries.length ? entries.map((e) => `  ${e}`) : ['  (clean)'])];
}

/**
 * The OSV config and criticalPaths the repo's quality-gates config names; neither when the config
 * cannot be loaded, so the inventory falls back to the default OSV config, lists no exclusions,
 * and the audit says so.
 * @param {string} repoRoot
 * @returns {import('./inventory.mjs').InventorySources}
 */
function configSources(repoRoot) {
  try {
    const { config } = loadConfig(repoRoot);
    return { osvConfig: config.checks['osv-scanner'].config, criticalPaths: config.criticalPaths };
  } catch (e) {
    if (e instanceof ConfigError) return {};
    throw e;
  }
}
