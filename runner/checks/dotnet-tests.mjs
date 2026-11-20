import { join } from 'node:path';
import { ToolMissingError, findOnPath, parseVersion } from '../exec.mjs';
import { underPath } from '../glob.mjs';
import { toolStep } from '../tool-step.mjs';

/**
 * Changed files under the .NET stack's paths; with `includeDeleted`, also the files the scope removes.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {{ includeDeleted?: boolean }} [options]
 */
export function dotnetChanges(ctx, options = {}) {
  const paths = ctx.config.stacks.dotnet?.paths ?? [];
  const files = [...Object.keys(ctx.scope.changes), ...(options.includeDeleted ? ctx.scope.deleted : [])];
  return files.filter((f) => paths.some((p) => underPath(p, f)));
}

/** @type {import('../run.mjs').Check} */
export const dotnetTests = {
  name: 'dotnet-tests',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.dotnet),
  run: (ctx) =>
    toolStep(ctx, () => resolveDotnet(ctx), async (step) => {
      const dotnet = /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet);
      // A deletion alone can break the build, so it runs the tests too.
      if (dotnetChanges(ctx, { includeDeleted: true }).length === 0) {
        return { status: 'SKIP', skipReason: `no change under ${dotnet.paths.join(', ')} in scope` };
      }
      const coverageDir = step.reportAt('coverage');
      const args = ['test', join(ctx.repoRoot, dotnet.solution), '--collect', 'Code Coverage;Format=cobertura', '--results-directory', coverageDir];
      // Every exit is read here: 0 passes, any other fails the tests.
      const run = await step.exec(args, {});
      if (run.exitCode === 0) return { status: 'PASS', coverage: { dir: coverageDir } };
      const failures = `${run.stdout}\n${run.stderr}`
        .split(/\r?\n/)
        .filter((l) => /\berror\b|^\s*Failed\s|Failed!/.test(l))
        .slice(0, 30)
        .map((l) => ({ message: l.trim() }));
      return { status: 'FAIL', findings: failures.length ? failures : [{ message: `dotnet test exited ${run.exitCode}: ${step.quote(run)}` }] };
    }),
};

/**
 * dotnet, from `tools.dotnet.command` or PATH, with the version it reports. It is not a pinned
 * tool: global.json pins the SDK.
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {Promise<import('../tool-step.mjs').ResolvedTool>}
 */
async function resolveDotnet(ctx) {
  const command = ctx.config.tools.dotnet?.command ?? (findOnPath('dotnet') ? ['dotnet'] : null);
  if (!command) throw new ToolMissingError('dotnet', 'the .NET SDK pinned by global.json: https://dotnet.microsoft.com/download');
  const version = parseVersion((await ctx.exec(command, ['--version'])).stdout) ?? 'unknown';
  return { label: 'dotnet', command, toolVersion: `dotnet ${version}` };
}
