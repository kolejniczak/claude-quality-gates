import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { tail } from '../exec.mjs';
import { auditFiles, targetLabel, trackedFiles } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation } from '../mutation/report.mjs';
import { relativeTo } from './crap.mjs';
import { combine, inRepo, packageTool, tsPackages } from './ts-packages.mjs';

// StrykerJS exits 1 both when the score is below thresholds.break and on its own errors, so a
// 1 without a survivor is ERROR.
const BREAK = 1;

/** @type {import('../run.mjs').Check} */
export const strykerJs = {
  name: 'stryker-js',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    const packages = tsPackages(ctx);
    // Resolve the tools first: an empty scope must not hide a missing Stryker.
    const tools = [];
    for (const pkg of packages) {
      const core = await packageTool(ctx, pkg, '@stryker-mutator/core', 'stryker');
      const runner = lockedPackage(ctx.repoRoot, pkg.dir, '@stryker-mutator/vitest-runner');
      if (runner.version !== core.version) {
        throw new NodeToolError(`${pkg.path}: @stryker-mutator/vitest-runner ${runner.version} does not match @stryker-mutator/core ${core.version}`);
      }
      tools.push(core);
    }
    const toolVersion = [...new Set(tools.map((t) => `@stryker-mutator/core ${t.version}, @stryker-mutator/vitest-runner ${t.version}`))].join('; ');

    const target = ctx.mutateTarget;
    const tracked = trackedFiles(ctx.repoRoot);
    /** @type {import('../run.mjs').Outcome[]} */
    const outcomes = [];
    for (const [i, pkg] of packages.entries()) {
      const plan = planMutation({
        stack: 'typescript',
        stackPaths: [pkg.path],
        criticalPaths: ctx.config.criticalPaths,
        tracked,
        changed: Object.keys(ctx.scope.changes),
        target,
      });
      if (plan.files.length === 0) continue;
      outcomes.push(await runPackage(ctx, pkg, tools[i].command, plan));
    }
    if (outcomes.length === 0) {
      return {
        status: 'SKIP',
        toolVersion,
        skipReason: target.kind === 'scope' ? 'no critical-path source file changed in the TypeScript stack' : `${targetLabel(target)} holds no TypeScript source file`,
      };
    }
    const outcome = combine(outcomes);
    const details = outcomes.length === 1 ? outcomes[0].details : outcome.details;
    return { ...outcome, toolVersion, details: { target: targetLabel(target), ...details } };
  },
};

/**
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string[]} command
 * @param {{ files: string[], widened: string | null }} plan
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function runPackage(ctx, pkg, command, plan) {
  const dir = join(ctx.outDir, pkg.path.replaceAll('/', '_'));
  mkdirSync(dir, { recursive: true });
  const reportFile = join(dir, 'mutation-report.json');
  const configFile = join(dir, 'stryker.config.json');
  // The runner writes the config, so the thresholds cannot be weakened by the repo.
  const config = {
    $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
    testRunner: 'vitest',
    mutate: plan.files.map((f) => relative(pkg.dir, join(ctx.repoRoot, f)).replaceAll('\\', '/')),
    thresholds: { high: 100, low: 100, break: 100 },
    reporters: ['json', 'html', 'clear-text'],
    jsonReporter: { fileName: reportFile },
    htmlReporter: { fileName: join(dir, 'mutation-report.html') },
    tempDirName: join(dir, 'stryker-tmp'),
    cleanTempDir: true,
  };
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const run = await ctx.exec(command, ['run', configFile], { cwd: pkg.dir });
  const base = { reportPath: ctx.rel(reportFile) };
  if (run.exitCode !== 0 && run.exitCode !== BREAK) {
    return { ...base, status: 'ERROR', error: `${pkg.path}: StrykerJS exited ${run.exitCode}: ${tail(run.stdout + run.stderr)}` };
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportFile, 'utf8'));
  } catch (e) {
    return { ...base, status: 'ERROR', error: `${pkg.path}: StrykerJS report cannot be read (exit ${run.exitCode}): ${e instanceof Error ? e.message : e}. ${tail(run.stdout + run.stderr)}` };
  }
  const outcome = evaluateMutation({
    tool: 'StrykerJS',
    report,
    requested: plan.files,
    toRepo: (key) => (isAbsolute(key) ? (relativeTo(ctx.repoRoot, key) ?? key) : inRepo(pkg, key)),
    exitCode: run.exitCode,
    breakExit: BREAK,
    audit: auditFiles(ctx, 'typescript', plan.files),
  });
  return { ...base, ...outcome, details: { package: pkg.path, widened: plan.widened, ...outcome.details } };
}
