#!/usr/bin/env node
// quality-gates runner. Internal to the plugin: entry points call it via ${CLAUDE_PLUGIN_ROOT}.
//
//   node runner/cli.mjs --mode <commit|push|manual> [--base <ref> | --whole] [--repo <dir>]
//                       [--only <check,...>] [--require <check,...>] [--report-only]
//   node runner/cli.mjs mutate [<path> | --all] [--base <ref>] [--repo <dir>]
//                              [--require <check,...>] [--report-only]
//   node runner/cli.mjs doctor [--repo <dir>]
//
// mutate runs the mutation checks on a manual scope: with no argument, the critical-path files
// changed in scope; with a path, the source files under it; with --all, every critical path.
//
// --whole checks every file in the repo (manual mode): the scope starts at the root, not at a
// base, so every check sees the whole repo. The audit uses it.
//
// doctor reports every tool the repo's enabled checks need, plus Node and git (doctor.mjs). It
// exits 0 when each is there at its pinned version, 1 otherwise.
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
import { doctor } from './doctor.mjs';
import { git } from './git.mjs';
import { CHECKS, MUTATION_CHECKS, runGates } from './run.mjs';
import { errorMessage } from './exec.mjs';

export const USAGE = [
  'usage: cli.mjs --mode <commit|push|manual> [--base <ref> | --whole] [--repo <dir>] [--only <check,...>] [--require <check,...>] [--report-only]',
  '       cli.mjs mutate [<path> | --all] [--base <ref>] [--repo <dir>] [--require <check,...>] [--report-only]',
  '       cli.mjs doctor [--repo <dir>]',
].join('\n');

const DOCTOR_USAGE = 'usage: cli.mjs doctor [--repo <dir>]';

/**
 * What runGates takes from the command line.
 * @typedef {Pick<import('./run.mjs').RunInput, 'repoRoot' | 'mode' | 'base' | 'whole' | 'only' | 'required' | 'mutateTarget'>} CliOptions
 * @typedef {{ usage: string }} UsageError why the arguments are unusable
 */

/**
 * @param {string[]} argv
 * @param {{ log?: (line: string) => void, now?: () => Date, usage?: string, env?: NodeJS.ProcessEnv }} [io] usage: what a
 *   usage error shows after its message; the runner's own by default. env: where doctor looks for
 *   tools; this process's by default
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((/** @type {string} */ line) => console.log(line));
  const reportOnly = argv.includes('--report-only');
  /** --report-only always exits 0. @param {number} code */
  const exit = (code) => (reportOnly ? 0 : code);
  try {
    if (argv[0] === 'doctor') return await runDoctor(argv.slice(1), io, log);
    const parsed = parseCli(argv, () => process.cwd());
    if ('usage' in parsed) {
      log(`${parsed.usage}\n${io.usage ?? USAGE}`);
      return exit(2);
    }
    log(header(parsed.options, reportOnly));
    const report = await runGates({ ...parsed.options, reportOnly, log, now: io.now });
    return summarise(report, exit, log);
  } catch (e) {
    log(`ERROR runner: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return exit(1);
  }
}

/**
 * doctor on --repo, or the repo holding the working directory.
 * @param {string[]} argv the arguments after `doctor` @param {{ usage?: string, env?: NodeJS.ProcessEnv }} io
 * @param {(line: string) => void} log
 * @returns {Promise<number>}
 */
async function runDoctor(argv, io, log) {
  const request = doctorRequest(argv);
  if ('usage' in request) {
    log(`${request.usage}\n${io.usage ?? DOCTOR_USAGE}`);
    return 2;
  }
  return doctor({ repoRoot: findRepoRoot(resolve(request.repo ?? process.cwd())), env: io.env ?? process.env, log });
}

/**
 * The repo doctor's arguments name: none, or `--repo <dir>`.
 * @param {string[]} argv @returns {{ repo?: string } | UsageError}
 */
function doctorRequest(argv) {
  const [first, value, ...rest] = argv;
  if (first === undefined) return {};
  if (first !== '--repo') return { usage: `unexpected argument: ${first}` };
  if (value === undefined) return { usage: '--repo needs a folder' };
  return rest.length ? { usage: `unexpected argument: ${rest[0]}` } : { repo: value };
}

/** The first line of a run: what it runs and where. @param {CliOptions} options @param {boolean} reportOnly */
function header({ mutateTarget, mode, repoRoot }, reportOnly) {
  return `quality-gates ${mutateTarget ? 'mutate' : mode}${reportOnly ? ' (report-only: never blocks)' : ''} in ${repoRoot}`;
}

/**
 * The options for runGates that an argument list asks for, or why it is unusable. Reads nothing
 * but git, to find the repo root.
 * @param {string[]} argv
 * @param {() => string} cwd where to look for the repo when there is no --repo
 * @returns {UsageError | { options: CliOptions }}
 */
function parseCli(argv, cwd) {
  const flags = parseFlags(argv);
  if ('usage' in flags) return flags;
  const request = readRequest(flags);
  const broken = RULES.find((rule) => rule.broken(request));
  if (broken) return { usage: broken.usage(request) };
  const { values, positionals, only, required } = request;
  const repoRoot = findRepoRoot(resolve(values.repo ?? cwd()));
  // The --mode rule has passed, so the mode is one of the three.
  const mode = /** @type {import('./config.mjs').Mode} */ (request.mode);
  /** @type {CliOptions} */
  const options = { repoRoot, mode, base: values.base, whole: values.whole, only, required };
  if (!request.mutate) return { options };
  const target = resolveMutateTarget(repoRoot, positionals[0], values.all);
  return 'usage' in target ? target : { options: { ...options, mutateTarget: target } };
}

/**
 * What an argument list asks for, before the rules check it. mutate fixes the mode and the checks.
 * @typedef {object} Request
 * @property {boolean} mutate
 * @property {string[]} positionals the ones after `mutate`, when it is there
 * @property {{ mode?: string, base?: string, whole?: boolean, repo?: string, only?: string, require?: string, all?: boolean }} values the flags as given
 * @property {string | undefined} mode the mode the run would use: --mode, or manual for mutate
 * @property {string[] | undefined} only the checks the run would select: --only, or the mutation checks for mutate
 * @property {string[] | undefined} required
 */

/** @param {{ values: Request['values'], positionals: string[] }} flags @returns {Request} */
function readRequest({ values, positionals }) {
  const required = checkList(values.require);
  if (positionals[0] !== 'mutate') return { mutate: false, positionals, values, mode: values.mode, only: checkList(values.only), required };
  return { mutate: true, positionals: positionals.slice(1), values, mode: 'manual', only: [...MUTATION_CHECKS], required };
}

/**
 * The rules an argument list must keep: each one's name, when it is broken, and the usage error it
 * then gives. The first broken rule gives the error, so the order is part of the behaviour. A typo
 * in --only or --require must not become a run of no checks that passes, nor a requirement of
 * nothing, nor of a check that will never run.
 * @type {{ name: string, broken: (r: Request) => boolean, usage: (r: Request) => string }[]}
 */
const RULES = [
  {
    name: 'no stray argument',
    broken: (r) => !r.mutate && r.positionals.length > 0,
    usage: (r) => `unexpected argument: ${r.positionals[0]}`,
  },
  {
    name: 'mutate has no --mode or --only',
    broken: (r) => r.mutate && Boolean(r.values.mode || r.values.only),
    usage: () => 'mutate takes no --mode or --only',
  },
  {
    name: 'mutate has at most one target',
    broken: (r) => r.mutate && mutateTargets(r) > 1,
    usage: () => 'mutate takes one path or --all, not both',
  },
  {
    name: '--all only with mutate',
    broken: (r) => !r.mutate && Boolean(r.values.all),
    usage: () => '--all applies to mutate only',
  },
  {
    name: 'a known --mode',
    broken: (r) => !MODES.includes(r.mode ?? ''),
    usage: () => '--mode must be commit, push or manual',
  },
  {
    name: '--base only in manual mode',
    broken: (r) => r.values.base !== undefined && r.mode !== 'manual',
    usage: () => '--base applies to --mode manual only',
  },
  {
    name: '--whole only in a manual run, without --base or mutate',
    broken: (r) => Boolean(r.values.whole) && (r.mutate || r.mode !== 'manual' || r.values.base !== undefined),
    usage: () => '--whole applies to --mode manual only, without --base or mutate',
  },
  {
    name: 'known --only checks',
    broken: (r) => checkNamesProblem(r.only) !== undefined,
    usage: (r) => `unknown check: ${checkNamesProblem(r.only)}`,
  },
  {
    name: 'known --require checks',
    broken: (r) => checkNamesProblem(r.required) !== undefined,
    usage: (r) => `unknown check in --require: ${checkNamesProblem(r.required)}`,
  },
  {
    name: '--require within --only',
    broken: (r) => unselected(r).length > 0,
    usage: (r) => `--require ${unselected(r).join(', ')} is outside the checks this run selects: ${r.only?.join(', ')}`,
  },
];

const MODES = ['commit', 'push', 'manual'];

/** How many things mutate is asked to run on: its paths, and --all. @param {Request} r */
function mutateTargets({ positionals, values }) {
  return positionals.length + (values.all ? 1 : 0);
}

/** The --require checks that --only leaves out; none when there is no --only. @param {Request} r */
function unselected({ only, required }) {
  return only ? (required ?? []).filter((name) => !only.includes(name)) : [];
}

/** The flags and positionals in an argument list, or why they do not parse. @param {string[]} argv */
function parseFlags(argv) {
  try {
    return parseArgs({
      args: argv,
      options: {
        mode: { type: 'string' },
        base: { type: 'string' },
        whole: { type: 'boolean' },
        repo: { type: 'string' },
        only: { type: 'string' },
        require: { type: 'string' },
        all: { type: 'boolean' },
        'report-only': { type: 'boolean' },
      },
      allowPositionals: true,
    });
  } catch (e) {
    return { usage: errorMessage(e) };
  }
}

/** The top level of the git repo holding `start`; `start` itself when it is in none. @param {string} start */
function findRepoRoot(start) {
  const top = git(start, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return top.ok ? resolve(top.stdout.trim()) : start;
}

/**
 * What mutate runs on: every critical path, the files under a path inside the repo, or the scope.
 * @param {string} repoRoot @param {string | undefined} path as given @param {boolean | undefined} all
 * @returns {import('./mutation/plan.mjs').MutateTarget | UsageError}
 */
function resolveMutateTarget(repoRoot, path, all) {
  if (all) return { kind: 'all' };
  if (path === undefined) return { kind: 'scope' };
  const inRepo = relative(repoRoot, resolve(repoRoot, path)).replaceAll('\\', '/');
  if (!inRepo || inRepo.startsWith('..')) return { usage: `${path} is outside the repo` };
  return { kind: 'path', path: inRepo };
}

/**
 * Log the run's verdict line and report path, and give the exit code.
 * @param {import('./run.mjs').RunReport} report @param {(code: number) => number} exit @param {(line: string) => void} log
 * @returns {number}
 */
function summarise(report, exit, log) {
  if (report.usageError) return exit(2);
  const counts = ['PASS', 'FAIL', 'ERROR', 'SKIP']
    .map((s) => `${report.results.filter((r) => r.status === s).length} ${s}`)
    .join(', ');
  log(`${report.verdict === 'PASS' ? 'PASS ' : 'BLOCK'} ${report.error ? report.error : counts}`);
  if (report.reportPath) log(`report  ${report.reportPath}`);
  return exit(report.verdict === 'PASS' ? 0 : 1);
}

/** @param {string | undefined} value a comma-separated list of check names */
function checkList(value) {
  return value?.split(',').map((s) => s.trim()).filter(Boolean);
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
