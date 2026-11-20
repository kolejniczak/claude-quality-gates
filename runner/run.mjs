// Runs the checks for one mode and returns the run report. Owns the result contract: every check
// returns PASS, FAIL, ERROR or SKIP with scope, Git state id, config hash, duration, tool version,
// findings, notes, skip reason and report path. Notes are status-neutral: shown and recorded, they
// never change a check's status or the verdict. A thrown error, a timeout or a missing tool is ERROR.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ConfigError, gatedPaths, loadConfig } from './config.mjs';
import { PINNED, TimeoutError, ToolMissingError, findOnPath, parseVersion, runTool, errorMessage } from './exec.mjs';
import { git } from './git.mjs';
import { ScopeError, resolveScope } from './scope.mjs';
import { crapCheck } from './checks/crap-check.mjs';
import { dotnetTests } from './checks/dotnet-tests.mjs';
import { gitleaks } from './checks/gitleaks.mjs';
import { jscpd } from './checks/jscpd.mjs';
import { osvScanner } from './checks/osv-scanner.mjs';
import { tsc } from './checks/tsc.mjs';
import { eslint } from './checks/eslint.mjs';
import { prettier } from './checks/prettier.mjs';
import { vitest } from './checks/vitest.mjs';
import { tsCrapCheck } from './checks/ts-crap-check.mjs';
import { strykerNet } from './checks/stryker-net.mjs';
import { strykerJs } from './checks/stryker-js.mjs';
import { codescene } from './checks/codescene.mjs';
import { semgrep } from './checks/semgrep.mjs';
import { isStackSource } from './file-kinds.mjs';
import { globMatch } from './glob.mjs';
import { trackedFiles } from './mutation/common.mjs';

/**
 * An Outcome's `coverage` is the run-local handoff to a CRAP check: kept only on PASS, never in the result.
 * @typedef {'PASS' | 'FAIL' | 'ERROR' | 'SKIP'} Status
 * @typedef {'PASS' | 'BLOCK'} Verdict
 * @typedef {{ file?: string, line?: number, message: string, [key: string]: unknown }} Finding
 * @typedef {{
 *   status: Status, findings?: Finding[], notes?: string[], skipReason?: string, error?: string,
 *   reportPath?: string, details?: Record<string, unknown>, toolVersion?: string,
 *   coverage?: import('./checks/coverage.mjs').Coverage,
 * }} Outcome
 * @typedef {{
 *   check: string, status: Status, required: boolean, kind: 'whole-area' | 'change-scoped',
 *   scope: string, stateId: string, configHash: string, durationMs: number,
 *   toolVersion: string | null, findings: Finding[], notes: string[], skipReason: string | null, error: string | null,
 *   reportPath: string | null, details?: Record<string, unknown>,
 * }} CheckResult
 * @typedef {{
 *   repoRoot: string, config: import('./config.mjs').Config, configHash: string,
 *   scope: import('./scope.mjs').Scope, outDir: string, policy: import('./config.mjs').Policy,
 *   results: Map<string, CheckResult>,
 *   handoffs: Map<string, import('./checks/coverage.mjs').Coverage>,
 *   tool: (name: keyof typeof PINNED, fallback?: string[]) => Promise<{ command: string[], version: string }>,
 *   exec: (command: string[], args: string[], options?: { cwd?: string, env?: NodeJS.ProcessEnv }) => Promise<import('./exec.mjs').ToolRun>,
 *   rel: (path: string) => string,
 *   now: () => Date,
 *   mutateTarget: import('./mutation/plan.mjs').MutateTarget,
 * }} CheckContext
 * @typedef {{
 *   name: import('./config.mjs').CheckName,
 *   kind: 'whole-area' | 'change-scoped',
 *   applies: (config: import('./config.mjs').Config) => boolean,
 *   run: (ctx: CheckContext) => Promise<Outcome>,
 * }} Check
 */

/** In run order: each CRAP check reads the coverage its test check produced; mutation runs last. */
export const CHECKS = /** @type {Check[]} */ ([
  dotnetTests, crapCheck, tsc, eslint, prettier, vitest, tsCrapCheck, jscpd, gitleaks, codescene, semgrep, osvScanner, strykerNet, strykerJs,
]);

/** The checks the mutate entry point runs. */
export const MUTATION_CHECKS = ['stryker-net', 'stryker-js'];

/**
 * @typedef {{
 *   repoRoot: string,
 *   mode: import('./config.mjs').Mode,
 *   base?: string,
 *   only?: string[],
 *   required?: string[],
 *   reportOnly?: boolean,
 *   mutateTarget?: import('./mutation/plan.mjs').MutateTarget,
 *   log?: (line: string) => void,
 *   now?: () => Date,
 * }} RunInput
 * @typedef {ReturnType<typeof newReport>} RunReport
 * @typedef {{ report: RunReport, log: (line: string) => void }} Sink where a run records and logs what it found
 * @typedef {{
 *   config: import('./config.mjs').Config, hash: string,
 *   mutateTarget: import('./mutation/plan.mjs').MutateTarget, scope: import('./scope.mjs').Scope,
 * }} Preflight
 * @typedef {Preflight & {
 *   input: RunInput, runDir: string,
 *   results: Map<string, CheckResult>, handoffs: CheckContext['handoffs'],
 * }} Run
 */

/** @param {RunInput} input */
export async function runGates(input) {
  const startedAt = new Date();
  const out = { report: newReport(input, startedAt), log: input.log ?? (() => {}) };
  const ready = preflight(input, out);
  if (!ready) return out.report;
  recordScope(out, ready.scope, ready.config, ready.hash);

  const runDir = join(input.repoRoot, ready.config.outputDir, `${stamp(startedAt)}-${input.mode}`);
  mkdirSync(runDir, { recursive: true });
  /** @type {Run} */
  const run = { ...ready, input, runDir, results: new Map(), handoffs: new Map() };
  for (const check of CHECKS) {
    if (!selects(check, run.config, input.mode, input.only)) continue;
    const result = await runCheck(check, checkContext(check, run));
    run.results.set(check.name, result);
    out.report.results.push(result);
    out.log(formatResult(result));
  }
  finish(out.report, run);
  return out.report;
}

/**
 * The run report before anything is known: no scope, no results, and a BLOCK verdict.
 * @param {RunInput} input @param {Date} startedAt
 */
function newReport(input, startedAt) {
  return {
    startedAt: startedAt.toISOString(),
    mode: input.mode,
    reportOnly: Boolean(input.reportOnly),
    /** Checks that must run and not SKIP (--require). */
    required: input.required ?? [],
    repoRoot: input.repoRoot,
    /** @type {string | null} */ scope: null,
    /** @type {string | null} */ stateId: null,
    /** @type {string | null} */ configHash: null,
    /** @type {string[]} */ notGated: [],
    /** @type {string[]} */ uncommitted: [],
    /** @type {CheckResult[]} */ results: [],
    /** @type {string | null} */ error: null,
    /** @type {string | null} */ usageError: null,
    /** @type {Verdict} */ verdict: 'BLOCK',
    /** @type {string | null} */ reportPath: null,
  };
}

/**
 * Load the config, check the mutate path and the output folder, and resolve the scope. The first
 * problem goes into the report and the log, and the run stops: undefined.
 * @param {RunInput} input @param {Sink} out
 * @returns {Preflight | undefined}
 */
function preflight(input, out) {
  const loaded = attempt(() => loadConfig(input.repoRoot), ConfigError, 'config', out);
  if (!loaded) return undefined;
  const { config, hash } = loaded;
  out.report.configHash = hash;
  const mutateTarget = input.mutateTarget ?? { kind: 'scope' };
  if (!placesUsable(input.repoRoot, config, mutateTarget, out)) return undefined;
  const scopeInput = { repoRoot: input.repoRoot, mode: input.mode, gatedPaths: gatedPaths(config.stacks), baseBranch: config.baseBranch, base: input.base };
  const scope = attempt(() => resolveScope(scopeInput), ScopeError, 'scope', out);
  return scope && { config, hash, mutateTarget, scope };
}

/**
 * Run a step. An error of the expected kind becomes the report's error, logged as ERROR <label>,
 * and gives undefined; any other error is rethrown.
 * @template T
 * @param {() => T} step @param {typeof ConfigError | typeof ScopeError} kind @param {string} label @param {Sink} out
 * @returns {T | undefined}
 */
function attempt(step, kind, label, out) {
  try {
    return step();
  } catch (e) {
    if (!(e instanceof kind)) throw e;
    out.report.error = e.message;
    out.log(`ERROR ${label}: ${e.message}`);
    return undefined;
  }
}

/**
 * Whether the mutate path holds a gated source file and git ignores the output folder; the
 * first that does not goes into the report and the log.
 * @param {string} repoRoot @param {import('./config.mjs').Config} config
 * @param {import('./mutation/plan.mjs').MutateTarget} mutateTarget @param {Sink} out
 */
function placesUsable(repoRoot, config, mutateTarget, out) {
  if (mutateTarget.kind === 'path' && !holdsSource(repoRoot, config, mutateTarget.path)) {
    out.report.usageError = `${mutateTarget.path} holds no source file of a gated stack`;
    out.log(`ERROR ${out.report.usageError}`);
    return false;
  }
  const ignored = git(repoRoot, ['check-ignore', '-q', '--no-index', `${config.outputDir}/probe`], { allowFail: true });
  if (!ignored.ok) {
    out.report.error = `outputDir ${config.outputDir} is not gitignored; refusing to write reports where git would see them.`;
    out.log(`ERROR config: ${out.report.error}`);
    return false;
  }
  return true;
}

/**
 * Record the scope in the report and log it, with the uncommitted files and the paths no recipe gates.
 * @param {Sink} out @param {import('./scope.mjs').Scope} scope @param {import('./config.mjs').Config} config @param {string} hash
 */
function recordScope(out, scope, config, hash) {
  const { report, log } = out;
  report.scope = scope.description;
  report.stateId = scope.stateId;
  report.uncommitted = scope.dirty;
  log(`scope   ${scope.description}`);
  log(`state   ${scope.stateId}`);
  log(`config  ${hash.slice(0, 12)}`);
  for (const file of scope.dirty.slice(0, 5)) log(`warning uncommitted: ${file}`);
  if (scope.dirty.length > 5) log(`warning … and ${scope.dirty.length - 5} more uncommitted files (listed in result.json)`);
  report.notGated = config.stacks.python?.paths ?? [];
  if (report.notGated.length) log(`not gated (no recipe): ${report.notGated.join(', ')}`);
}

/**
 * A check's context, after emptying its output folder.
 * @param {Check} check @param {Run} run
 * @returns {CheckContext}
 */
function checkContext(check, run) {
  const { input, config } = run;
  const policy = config.checks[check.name];
  const outDir = join(run.runDir, check.name);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  return {
    repoRoot: input.repoRoot,
    config,
    configHash: run.hash,
    scope: run.scope,
    outDir,
    policy,
    results: run.results,
    handoffs: run.handoffs,
    now: input.now ?? (() => new Date()),
    rel: (p) => relative(input.repoRoot, p).replaceAll('\\', '/'),
    mutateTarget: run.mutateTarget,
    tool: (name, fallback) => resolvePinnedTool(name, config, input.repoRoot, fallback),
    exec: checkExec(check.name, policy, outDir, input.repoRoot),
  };
}

/**
 * A check's exec: runs a tool under the check's timeout and appends the run to command.log; a timeout throws.
 * @param {string} name @param {import('./config.mjs').Policy} policy @param {string} outDir @param {string} repoRoot
 * @returns {CheckContext['exec']}
 */
function checkExec(name, policy, outDir, repoRoot) {
  return async (command, args, options = {}) => {
    const run = await runTool(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: options.env,
      timeoutMs: policy.timeoutSeconds * 1000,
    });
    writeFileSync(join(outDir, 'command.log'), `${run.commandLine}\nexit ${run.exitCode}\n--- stdout\n${run.stdout}\n--- stderr\n${run.stderr}\n`, { flag: 'a' });
    if (run.timedOut) throw timeoutError(name, policy, run);
    return run;
  };
}

/**
 * @param {string} name @param {import('./config.mjs').Policy} policy @param {import('./exec.mjs').ToolRun} run
 */
function timeoutError(name, policy, run) {
  const stillRunning = run.survivors.length ? ` (still running after the kill: pid ${run.survivors.join(', ')})` : '';
  return new TimeoutError(`${name} timed out after ${policy.timeoutSeconds}s${stillRunning}: ${run.commandLine}`);
}

/**
 * Set the verdict, blocking on a --require problem, and write result.json and last-run.json.
 * @param {RunReport} report @param {Run} run
 */
function finish(report, run) {
  const { input, config } = run;
  report.verdict = verdict(report.results);
  const problem = requiredProblem(run.results, report.required, config, input.mode);
  if (problem) {
    report.verdict = 'BLOCK';
    report.error = problem;
  }
  const reportFile = join(run.runDir, 'result.json');
  report.reportPath = relative(input.repoRoot, reportFile).replaceAll('\\', '/');
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(input.repoRoot, config.outputDir, 'last-run.json'), `${JSON.stringify(report, null, 2)}\n`);
}

/**
 * A required check that fails or errors blocks; nothing else does, notes included.
 * @param {CheckResult[]} results
 * @returns {Verdict}
 */
export function verdict(results) {
  return results.some((r) => r.required && (r.status === 'FAIL' || r.status === 'ERROR')) ? 'BLOCK' : 'PASS';
}

/**
 * Whether the run runs a check: the repo's stacks configure it, the mode runs it, and --only, if given, names it.
 * @param {Check} check @param {import('./config.mjs').Config} config
 * @param {import('./config.mjs').Mode} mode @param {string[] | undefined} only
 */
function selects(check, config, mode, only) {
  return check.applies(config) && config.checks[check.name].runOn.includes(mode) && (!only || only.includes(check.name));
}

/**
 * Why the --require checks block the run: one SKIPped or did not run; undefined when each ran and did not SKIP.
 * @param {Map<string, CheckResult>} results
 * @param {string[]} required
 * @param {import('./config.mjs').Config} config
 * @param {import('./config.mjs').Mode} mode
 * @returns {string | undefined}
 */
function requiredProblem(results, required, config, mode) {
  const problems = required.flatMap((name) => {
    const result = results.get(name);
    if (!result) return [`${name} was required but did not run: ${whyNotRun(name, config, mode)}`];
    return result.status === 'SKIP' ? [`${name} was required but SKIPped: ${result.skipReason}`] : [];
  });
  return problems.length > 0 ? problems.join('; ') : undefined;
}

/**
 * Why a check the run selected did not run: the repo's stacks do not configure it, or the mode does not run it.
 * @param {string} name @param {import('./config.mjs').Config} config @param {import('./config.mjs').Mode} mode
 */
function whyNotRun(name, config, mode) {
  const check = CHECKS.find((c) => c.name === name);
  return check && !check.applies(config) ? "not configured for this repo's stacks" : `not run in ${mode} mode`;
}

/**
 * @param {Check} check
 * @param {CheckContext} ctx
 * @returns {Promise<CheckResult>}
 */
export async function runCheck(check, ctx) {
  const started = Date.now();
  /** @type {Outcome} */
  let outcome;
  try {
    outcome = await check.run(ctx);
  } catch (e) {
    const message = errorMessage(e);
    outcome = { status: 'ERROR', error: message };
  }
  if (outcome.status === 'SKIP' && !outcome.skipReason) {
    outcome = { status: 'ERROR', error: 'check skipped without giving a reason', notes: outcome.notes };
  }
  // Only a passing run's coverage is handed on; the handoff stays out of the result.
  if (outcome.status === 'PASS' && outcome.coverage) ctx.handoffs.set(check.name, outcome.coverage);
  return {
    check: check.name,
    status: outcome.status,
    required: ctx.policy.required,
    kind: check.kind,
    scope: ctx.scope.description,
    stateId: ctx.scope.stateId,
    configHash: ctx.configHash,
    durationMs: Date.now() - started,
    toolVersion: outcome.toolVersion ?? null,
    findings: outcome.findings ?? [],
    notes: outcome.notes ?? [],
    skipReason: outcome.skipReason ?? null,
    error: outcome.error ?? null,
    reportPath: outcome.reportPath ?? null,
    ...(outcome.details ? { details: outcome.details } : {}),
  };
}

/**
 * The command for a pinned tool, after checking its version.
 * @param {keyof typeof PINNED} name
 * @param {import('./config.mjs').Config} config
 * @param {string} cwd
 * @param {string[]} [fallback] command when the tool is not overridden and not on PATH
 */
async function resolvePinnedTool(name, config, cwd, fallback) {
  const command = toolCommand(name, config, fallback);
  const run = await versionRun(name, command, cwd);
  return { command, version: checkedVersion(name, run) };
}

/**
 * The tool's command with its executable found on PATH: the configured one, else the tool itself, else the fallback.
 * @param {keyof typeof PINNED} name @param {import('./config.mjs').Config} config @param {string[]} [fallback]
 */
function toolCommand(name, config, fallback) {
  const command = config.tools[name]?.command ?? (findOnPath(name) ? [name] : fallback);
  const exe = command && findOnPath(command[0]);
  if (!command || !exe) throw new ToolMissingError(name, PINNED[name].install);
  return [exe, ...command.slice(1)];
}

/**
 * The tool's version run; a tool that cannot start is missing.
 * @param {keyof typeof PINNED} name @param {string[]} command @param {string} cwd
 */
async function versionRun(name, command, cwd) {
  const pin = PINNED[name];
  try {
    return await runTool(command, [...pin.versionArgs], { cwd, timeoutMs: 120_000 });
  } catch (e) {
    throw new ToolMissingError(name, `${pin.install} (${errorMessage(e)})`);
  }
}

/**
 * The version the run printed, when it is the pinned one; otherwise throws.
 * @param {keyof typeof PINNED} name @param {import('./exec.mjs').ToolRun} run
 */
function checkedVersion(name, run) {
  const pin = PINNED[name];
  const version = parseVersion(`${run.stdout}\n${run.stderr}`);
  if (run.timedOut || version === null) {
    throw new Error(`${name}: cannot read its version from \`${run.commandLine}\` (exit ${run.exitCode}): ${(run.stdout + run.stderr).trim().slice(0, 300)}`);
  }
  if (version !== pin.version) {
    throw new Error(`${name} ${version} is installed; the plugin pins ${pin.version}. Install: ${pin.install}`);
  }
  return version;
}

/**
 * Whether a mutate path holds a .NET or TypeScript source file.
 * @param {string} repoRoot @param {import('./config.mjs').Config} config @param {string} path
 */
function holdsSource(repoRoot, config, path) {
  return trackedFiles(repoRoot).some((f) => globMatch(path, f) && isStackSource(config, ['dotnet', 'typescript'], f));
}

/** @param {CheckResult} r */
export function formatResult(r) {
  const head = `${r.status.padEnd(5)} ${r.check}${r.required ? '' : ' (advisory)'} [${(r.durationMs / 1000).toFixed(1)}s${r.toolVersion ? `, ${r.toolVersion}` : ''}]`;
  const lines = [head];
  if (r.skipReason) lines.push(`      skipped: ${r.skipReason}`);
  if (r.error) lines.push(`      error: ${r.error}`);
  for (const note of r.notes) lines.push(`      note: ${note}`);
  for (const f of r.findings.slice(0, 20)) {
    lines.push(`      ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}  ` : ''}${f.message}`);
  }
  if (r.findings.length > 20) lines.push(`      … ${r.findings.length - 20} more in the report`);
  if (r.reportPath) lines.push(`      report: ${r.reportPath}`);
  return lines.join('\n');
}

/** @param {Date} d */
const stamp = (d) => d.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 23);
