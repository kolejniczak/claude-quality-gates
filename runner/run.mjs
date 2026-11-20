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
 * @param {{
 *   repoRoot: string,
 *   mode: import('./config.mjs').Mode,
 *   base?: string,
 *   only?: string[],
 *   require?: string[],
 *   reportOnly?: boolean,
 *   mutateTarget?: import('./mutation/plan.mjs').MutateTarget,
 *   log?: (line: string) => void,
 *   now?: () => Date,
 * }} input
 */
export async function runGates(input) {
  const log = input.log ?? (() => {});
  const startedAt = new Date();
  const report = {
    startedAt: startedAt.toISOString(),
    mode: input.mode,
    reportOnly: Boolean(input.reportOnly),
    /** Checks whose SKIP blocks (--require). */
    require: input.require ?? [],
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

  let loaded;
  try {
    loaded = loadConfig(input.repoRoot);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    report.error = e.message;
    log(`ERROR config: ${e.message}`);
    return report;
  }
  const { config, hash } = loaded;
  report.configHash = hash;
  const mutateTarget = input.mutateTarget ?? { kind: 'scope' };
  if (mutateTarget.kind === 'path' && !holdsSource(input.repoRoot, config, mutateTarget.path)) {
    report.usageError = `${mutateTarget.path} holds no source file of a gated stack`;
    log(`ERROR ${report.usageError}`);
    return report;
  }

  const outputRoot = join(input.repoRoot, config.outputDir);
  const ignored = git(input.repoRoot, ['check-ignore', '-q', '--no-index', `${config.outputDir}/probe`], { allowFail: true });
  if (!ignored.ok) {
    report.error = `outputDir ${config.outputDir} is not gitignored; refusing to write reports where git would see them.`;
    log(`ERROR config: ${report.error}`);
    return report;
  }

  let scope;
  try {
    scope = resolveScope({
      repoRoot: input.repoRoot,
      mode: input.mode,
      gatedPaths: gatedPaths(config.stacks),
      baseBranch: config.baseBranch,
      base: input.base,
    });
  } catch (e) {
    if (!(e instanceof ScopeError)) throw e;
    report.error = e.message;
    log(`ERROR scope: ${e.message}`);
    return report;
  }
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

  const runDir = join(outputRoot, `${stamp(startedAt)}-${input.mode}`);
  mkdirSync(runDir, { recursive: true });
  /** @type {Map<string, CheckResult>} */
  const results = new Map();
  /** @type {CheckContext['handoffs']} */
  const handoffs = new Map();
  for (const check of CHECKS) {
    if (!check.applies(config)) continue;
    const policy = config.checks[check.name];
    if (!policy.runOn.includes(input.mode)) continue;
    if (input.only && !input.only.includes(check.name)) continue;
    const outDir = join(runDir, check.name);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const result = await runCheck(check, {
      repoRoot: input.repoRoot,
      config,
      configHash: hash,
      scope,
      outDir,
      policy,
      results,
      handoffs,
      now: input.now ?? (() => new Date()),
      rel: (p) => relative(input.repoRoot, p).replaceAll('\\', '/'),
      mutateTarget,
      tool: (name, fallback) => resolvePinnedTool(name, config, input.repoRoot, fallback),
      exec: async (command, args, options = {}) => {
        const run = await runTool(command, args, {
          cwd: options.cwd ?? input.repoRoot,
          env: options.env,
          timeoutMs: policy.timeoutSeconds * 1000,
        });
        writeFileSync(join(outDir, 'command.log'), `${run.commandLine}\nexit ${run.exitCode}\n--- stdout\n${run.stdout}\n--- stderr\n${run.stderr}\n`, { flag: 'a' });
        if (run.timedOut) {
          const stillRunning = run.survivors.length ? ` (still running after the kill: pid ${run.survivors.join(', ')})` : '';
          throw new TimeoutError(`${check.name} timed out after ${policy.timeoutSeconds}s${stillRunning}: ${run.commandLine}`);
        }
        return run;
      },
    });
    results.set(check.name, result);
    report.results.push(result);
    log(formatResult(result));
  }

  report.verdict = verdict(report.results);
  const requiredSkips = report.results.filter((r) => r.status === 'SKIP' && report.require.includes(r.check));
  if (requiredSkips.length > 0) {
    report.verdict = 'BLOCK';
    report.error = requiredSkips.map((r) => `${r.check} was required but SKIPped: ${r.skipReason}`).join('; ');
  }
  const reportFile = join(runDir, 'result.json');
  report.reportPath = relative(input.repoRoot, reportFile).replaceAll('\\', '/');
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outputRoot, 'last-run.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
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
  const pin = PINNED[name];
  const command = config.tools[name]?.command ?? (findOnPath(name) ? [name] : fallback);
  const exe = command && findOnPath(command[0]);
  if (!command || !exe) throw new ToolMissingError(name, pin.install);
  const full = [exe, ...command.slice(1)];
  let run;
  try {
    run = await runTool(full, [...pin.versionArgs], { cwd, timeoutMs: 120_000 });
  } catch (e) {
    throw new ToolMissingError(name, `${pin.install} (${errorMessage(e)})`);
  }
  const version = parseVersion(`${run.stdout}\n${run.stderr}`);
  if (run.timedOut || version === null) {
    throw new Error(`${name}: cannot read its version from \`${run.commandLine}\` (exit ${run.exitCode}): ${(run.stdout + run.stderr).trim().slice(0, 300)}`);
  }
  if (version !== pin.version) {
    throw new Error(`${name} ${version} is installed; the plugin pins ${pin.version}. Install: ${pin.install}`);
  }
  return { command: full, version };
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
