#!/usr/bin/env node
// quality-gates runner. Internal to the plugin: entry points call it via ${CLAUDE_PLUGIN_ROOT}.
//
//   node runner/cli.mjs --mode <commit|push|manual> [--base <ref>] [--repo <dir>]
//                       [--only <check,...>] [--require <check,...>] [--report-only]
//   node runner/cli.mjs mutate [<path> | --all] [--base <ref>] [--repo <dir>]
//                              [--require <check,...>] [--report-only]
//
// mutate runs the mutation checks on a manual scope: with no argument, the critical-path files
// changed in scope; with a path, the source files under it; with --all, every critical path.
//
// --require names checks that must actually run: one that SKIPs, or that the repo's stacks or the
// mode leave out, blocks the run. Each name must be a check this run selects.
//
// Exit codes: 0 = no required check failed; 1 = blocked (a required check is FAIL or ERROR, a
// --require check is SKIP or did not run, or the config or scope is unusable); 2 = bad arguments.
// --report-only always exits 0.

import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { git } from './git.mjs';
import { CHECKS, MUTATION_CHECKS, runGates } from './run.mjs';
import { errorMessage } from './exec.mjs';

export const USAGE = [
  'usage: cli.mjs --mode <commit|push|manual> [--base <ref>] [--repo <dir>] [--only <check,...>] [--require <check,...>] [--report-only]',
  '       cli.mjs mutate [<path> | --all] [--base <ref>] [--repo <dir>] [--require <check,...>] [--report-only]',
].join('\n');

/**
 * @param {string[]} argv
 * @param {{ log?: (line: string) => void, now?: () => Date }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((/** @type {string} */ line) => console.log(line));
  const reportOnly = argv.includes('--report-only');
  const usage = (/** @type {string} */ message) => {
    log(`${message}\n${USAGE}`);
    return reportOnly ? 0 : 2;
  };
  try {
    let values;
    /** @type {string[]} */
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: argv,
        options: {
          mode: { type: 'string' },
          base: { type: 'string' },
          repo: { type: 'string' },
          only: { type: 'string' },
          require: { type: 'string' },
          all: { type: 'boolean' },
          'report-only': { type: 'boolean' },
        },
        allowPositionals: true,
      }));
    } catch (e) {
      return usage(errorMessage(e));
    }
    const mutate = positionals[0] === 'mutate';
    if (mutate) positionals = positionals.slice(1);
    else if (positionals.length > 0) return usage(`unexpected argument: ${positionals[0]}`);
    /** @type {import('./mutation/plan.mjs').MutateTarget | undefined} */
    let mutateTarget;
    let mode = values.mode;
    let only = checkList(values.only);
    const required = checkList(values.require);
    if (mutate) {
      if (values.mode || values.only) return usage('mutate takes no --mode or --only');
      if (positionals.length > 1 || (positionals.length === 1 && values.all)) return usage('mutate takes one path or --all, not both');
      mode = 'manual';
      only = [...MUTATION_CHECKS];
    } else if (values.all) {
      return usage('--all applies to mutate only');
    }
    if (mode !== 'commit' && mode !== 'push' && mode !== 'manual') return usage('--mode must be commit, push or manual');
    if (values.base !== undefined && mode !== 'manual') return usage('--base applies to --mode manual only');
    const selectionProblem = checkSelectionProblem(only, required);
    if (selectionProblem) return usage(selectionProblem);
    const start = resolve(values.repo ?? process.cwd());
    const top = git(start, ['rev-parse', '--show-toplevel'], { allowFail: true });
    const repoRoot = top.ok ? resolve(top.stdout.trim()) : start;
    if (mutate) {
      if (values.all) mutateTarget = { kind: 'all' };
      else if (positionals.length === 1) {
        const path = relative(repoRoot, resolve(repoRoot, positionals[0])).replaceAll('\\', '/');
        if (!path || path.startsWith('..')) return usage(`${positionals[0]} is outside the repo`);
        mutateTarget = { kind: 'path', path };
      } else mutateTarget = { kind: 'scope' };
    }
    log(`quality-gates ${mutate ? 'mutate' : mode}${reportOnly ? ' (report-only: never blocks)' : ''} in ${repoRoot}`);
    const report = await runGates({
      repoRoot,
      mode,
      base: values.base,
      only,
      required,
      reportOnly,
      mutateTarget,
      log,
      now: io.now,
    });
    if (report.usageError) return reportOnly ? 0 : 2;
    const counts = ['PASS', 'FAIL', 'ERROR', 'SKIP']
      .map((s) => `${report.results.filter((r) => r.status === s).length} ${s}`)
      .join(', ');
    log(`${report.verdict === 'PASS' ? 'PASS ' : 'BLOCK'} ${report.error ? report.error : counts}`);
    if (report.reportPath) log(`report  ${report.reportPath}`);
    if (reportOnly) return 0;
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (e) {
    log(`ERROR runner: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return reportOnly ? 0 : 1;
  }
}

/** @param {string | undefined} value a comma-separated list of check names */
function checkList(value) {
  return value?.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Why --only or --require is unusable; undefined when both are. A typo must not become a run of
 * no checks that passes, nor a requirement of nothing, nor of a check that will never run.
 * @param {string[] | undefined} only
 * @param {string[] | undefined} required
 * @returns {string | undefined}
 */
function checkSelectionProblem(only, required) {
  const unknownOnly = checkNamesProblem(only);
  if (unknownOnly) return `unknown check: ${unknownOnly}`;
  const unknownRequired = checkNamesProblem(required);
  if (unknownRequired) return `unknown check in --require: ${unknownRequired}`;
  const unselected = only ? (required ?? []).filter((name) => !only.includes(name)) : [];
  if (unselected.length > 0) return `--require ${unselected.join(', ')} is outside the checks this run selects: ${only?.join(', ')}`;
  return undefined;
}

/**
 * Why a list of check names is unusable: none given, or names no check; undefined when it is usable or absent.
 * @param {string[] | undefined} names
 * @returns {string | undefined}
 */
function checkNamesProblem(names) {
  if (!names) return undefined;
  const known = CHECKS.map((c) => c.name);
  const unknown = names.filter((name) => !known.some((k) => k === name));
  if (names.length > 0 && unknown.length === 0) return undefined;
  return `${unknown.join(', ') || '(none given)'}; checks are ${known.join(', ')}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
