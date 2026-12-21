import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ToolMissingError, findOnPath } from '../exec.mjs';
import { DOTNET_SDK_INSTALL, DOTNET_STRYKER_INSTALL } from '../pins.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { trackedFiles } from '../git.mjs';
import { auditFiles, targetLabel, withNotMutated } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation, mutationReport } from '../mutation/report.mjs';
import { toolStep } from '../tool-step.mjs';
import { relativeTo } from './crap.mjs';

// Stryker.NET 5: 0 = done, 2 = score below --break-at, anything else = its own error.
const BREAK = 2;

/** @typedef {import('../run.mjs').CheckContext} CheckContext */
/** @typedef {import('../run.mjs').Outcome} Outcome */

/** @type {import('../run.mjs').Check} */
export const strykerNet = {
  name: 'stryker-net',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.dotnet),
  async run(ctx) {
    const solution = join(ctx.repoRoot, /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet).solution);
    // Resolve the tool first: an empty scope must not hide a missing Stryker.
    const pinned = manifestVersion(ctx.repoRoot, dirname(solution));
    const tool = { label: 'Stryker.NET', command: strykerCommand(ctx.config.tools), toolVersion: `dotnet-stryker ${pinned}` };
    const plan = planMutation({
      stack: 'dotnet',
      stackPaths: /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet).paths,
      criticalPaths: ctx.config.criticalPaths,
      tracked: trackedFiles(ctx.repoRoot),
      changed: Object.keys(ctx.scope.changes),
      target: ctx.mutateTarget,
    });
    const outcome = await toolStep(ctx, tool, (step) => mutate(ctx, step, { solution, pinned, plan }));
    return withNotMutated(outcome, plan.notMutated);
  },
};

/**
 * Runs Stryker.NET over the planned files and judges its report.
 * @param {CheckContext} ctx @param {import('../tool-step.mjs').ToolStep} step
 * @param {{ solution: string, pinned: string, plan: import('../mutation/plan.mjs').MutationPlan }} stryker the solution file, the pinned version and what to mutate
 * @returns {Promise<Outcome>}
 */
async function mutate(ctx, step, { solution, pinned, plan }) {
  const target = ctx.mutateTarget;
  if (plan.files.length === 0) {
    return { status: 'SKIP', skipReason: target.kind === 'scope' ? 'no critical-path source file changed in the .NET stack' : `${targetLabel(target)} holds no .NET source file` };
  }
  const audit = auditFiles(ctx, 'dotnet', plan.files);
  step.reportAt(join('stryker', 'reports', 'mutation-report.json'));
  const plannedDetails = { target: targetLabel(target), widened: plan.widened };
  // The step's own ERRORs (an exit code outside the table, a report it cannot read) say what was planned.
  step.errorDetails({ ...plannedDetails, files: plan.files });
  const run = await step.exec(strykerArgs(solution, plan.files, join(ctx.outDir, 'stryker')), { cwd: dirname(solution), exitCodes: [0, BREAK] });
  const banner = /^Version: (\d+\.\d+\.\d+)/m.exec(run.stdout)?.[1];
  if (banner !== pinned) return { status: 'ERROR', error: `Stryker.NET reports version ${banner ?? '(none)'}, but the tool manifest pins ${pinned}` };
  const outcome = evaluateMutation({
    tool: 'Stryker.NET',
    report: step.readReport(mutationReport),
    requested: plan.files,
    toRepo: (key) => relativeTo(ctx.repoRoot, key) ?? key,
    exitCode: run.exitCode,
    breakExit: BREAK,
    audit,
  });
  return { ...outcome, details: { ...plannedDetails, ...outcome.details } };
}

/**
 * Stryker.NET's arguments: mutate `files` at 100% thresholds, writing its reports under `output`.
 * @param {string} solution @param {string[]} files @param {string} output
 */
function strykerArgs(solution, files, output) {
  return [
    '--solution', solution,
    ...files.flatMap((f) => ['-m', `**/${f}`]),
    '--break-at', '100', '--threshold-high', '100', '--threshold-low', '100',
    '-r', 'json', '-r', 'html', '-r', 'cleartext',
    '-O', output,
  ];
}

/**
 * The command that runs Stryker.NET: the configured one, else `dotnet stryker` with dotnet on PATH.
 * @param {import('../config.mjs').Config['tools']} tools
 * @returns {string[]}
 */
function strykerCommand(tools) {
  const configured = tools['dotnet-stryker']?.command;
  if (configured) return configured;
  if (!findOnPath('dotnet')) throw new ToolMissingError('dotnet', DOTNET_SDK_INSTALL);
  return ['dotnet', 'stryker'];
}

/**
 * dotnet-stryker's version in the nearest tool manifest that pins it, from the solution folder up
 * to the repo, and that manifest's path; undefined when none does.
 * @param {string} repoRoot @param {string} from
 * @returns {{ version: string, file: string } | undefined}
 */
export function strykerManifest(repoRoot, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const file = [join(dir, 'dotnet-tools.json'), join(dir, '.config', 'dotnet-tools.json')].find((f) => pinnedIn(f));
    if (file) return { version: /** @type {string} */ (pinnedIn(file)), file };
    if (resolve(dir) === resolve(repoRoot) || dirname(dir) === dir) return undefined;
  }
}

/**
 * dotnet-stryker's version in the nearest tool manifest, from the solution folder up to the repo.
 * @param {string} repoRoot @param {string} from
 */
function manifestVersion(repoRoot, from) {
  const found = strykerManifest(repoRoot, from);
  if (found) return found.version;
  throw new ToolMissingError('dotnet-stryker', DOTNET_STRYKER_INSTALL, 'not in a dotnet-tools.json from the solution folder up');
}

/**
 * The dotnet-stryker version one tool manifest pins; undefined when the file, its tools or the
 * version is missing.
 * @param {string} file
 */
function pinnedIn(file) {
  if (!existsSync(file)) return undefined;
  const manifest = parseJson(readFileSync(file, 'utf8'));
  const tool = isObject(manifest) && isObject(manifest.tools) ? manifest.tools['dotnet-stryker'] : undefined;
  return isObject(tool) ? asString(tool.version) : undefined;
}
