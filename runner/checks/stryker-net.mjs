import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ToolMissingError, findOnPath, tail, errorMessage } from '../exec.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { trackedFiles } from '../git.mjs';
import { auditFiles, targetLabel } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation } from '../mutation/report.mjs';
import { relativeTo } from './crap.mjs';

const INSTALL = 'dotnet tool install dotnet-stryker --version 5.0.0 (pins it in the repo\'s tool manifest), then dotnet tool restore';
// Stryker.NET 5: 0 = done, 2 = score below --break-at, anything else = its own error.
const BREAK = 2;

/** @type {import('../run.mjs').Check} */
export const strykerNet = {
  name: 'stryker-net',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.dotnet),
  async run(ctx) {
    const dotnet = /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet);
    const solution = join(ctx.repoRoot, dotnet.solution);
    // Resolve the tool first: an empty scope must not hide a missing Stryker.
    const pinned = manifestVersion(ctx.repoRoot, dirname(solution));
    const command = strykerCommand(ctx.config.tools);
    const toolVersion = `dotnet-stryker ${pinned}`;

    const target = ctx.mutateTarget;
    const plan = planMutation({
      stack: 'dotnet',
      stackPaths: dotnet.paths,
      criticalPaths: ctx.config.criticalPaths,
      tracked: trackedFiles(ctx.repoRoot),
      changed: Object.keys(ctx.scope.changes),
      target,
    });
    if (plan.files.length === 0) {
      return {
        status: 'SKIP',
        toolVersion,
        skipReason: target.kind === 'scope' ? 'no critical-path source file changed in the .NET stack' : `${targetLabel(target)} holds no .NET source file`,
      };
    }
    const audit = auditFiles(ctx, 'dotnet', plan.files);
    const output = join(ctx.outDir, 'stryker');
    const run = await ctx.exec(
      command,
      [
        '--solution', solution,
        ...plan.files.flatMap((f) => ['-m', `**/${f}`]),
        '--break-at', '100', '--threshold-high', '100', '--threshold-low', '100',
        '-r', 'json', '-r', 'html', '-r', 'cleartext',
        '-O', output,
      ],
      { cwd: dirname(solution) },
    );
    const reportFile = join(output, 'reports', 'mutation-report.json');
    const base = { toolVersion, reportPath: ctx.rel(reportFile) };
    const plannedDetails = { target: targetLabel(target), widened: plan.widened };
    if (run.exitCode !== 0 && run.exitCode !== BREAK) {
      return { ...base, status: 'ERROR', error: `Stryker.NET exited ${run.exitCode}: ${tail(run.stdout + run.stderr)}`, details: { ...plannedDetails, files: plan.files } };
    }
    const banner = /^Version: (\d+\.\d+\.\d+)/m.exec(run.stdout)?.[1];
    if (banner !== pinned) {
      return { ...base, status: 'ERROR', error: `Stryker.NET reports version ${banner ?? '(none)'}, but the tool manifest pins ${pinned}` };
    }
    const parsed = readReport(reportFile, run.exitCode);
    if ('error' in parsed) return { ...base, status: 'ERROR', error: parsed.error };
    const outcome = evaluateMutation({
      tool: 'Stryker.NET',
      report: parsed.report,
      requested: plan.files,
      toRepo: (key) => relativeTo(ctx.repoRoot, key) ?? key,
      exitCode: run.exitCode,
      breakExit: BREAK,
      audit,
    });
    return { ...base, ...outcome, details: { ...plannedDetails, ...outcome.details } };
  },
};

/**
 * The command that runs Stryker.NET: the configured one, else `dotnet stryker` with dotnet on PATH.
 * @param {import('../config.mjs').Config['tools']} tools
 * @returns {string[]}
 */
function strykerCommand(tools) {
  const configured = tools['dotnet-stryker']?.command;
  if (configured) return configured;
  if (!findOnPath('dotnet')) throw new ToolMissingError('dotnet', 'the .NET SDK: https://dotnet.microsoft.com/download');
  return ['dotnet', 'stryker'];
}

/**
 * Stryker.NET's JSON report, or why it cannot be read.
 * @param {string} file @param {number} exitCode
 * @returns {{ report: unknown } | { error: string }}
 */
function readReport(file, exitCode) {
  try {
    return { report: parseJson(readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: `Stryker.NET report cannot be read (exit ${exitCode}): ${errorMessage(e)}` };
  }
}

/**
 * dotnet-stryker's version in the nearest tool manifest, from the solution folder up to the repo.
 * @param {string} repoRoot @param {string} from
 */
function manifestVersion(repoRoot, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const version = pinnedIn(join(dir, 'dotnet-tools.json')) || pinnedIn(join(dir, '.config', 'dotnet-tools.json'));
    if (version) return version;
    if (resolve(dir) === resolve(repoRoot) || dirname(dir) === dir) break;
  }
  throw new ToolMissingError('dotnet-stryker', INSTALL, 'not in a dotnet-tools.json from the solution folder up');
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
