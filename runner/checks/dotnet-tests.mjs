import { join } from 'node:path';
import { ToolMissingError, findOnPath, parseVersion, tail } from '../exec.mjs';
import { underPath } from '../glob.mjs';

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
  async run(ctx) {
    const dotnet = /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet);
    // Resolve the tool first: an empty scope must not hide a missing SDK.
    const exe = ctx.config.tools.dotnet?.command ?? (findOnPath('dotnet') ? ['dotnet'] : null);
    if (!exe) throw new ToolMissingError('dotnet', 'the .NET SDK pinned by global.json: https://dotnet.microsoft.com/download');
    const version = parseVersion((await ctx.exec(exe, ['--version'])).stdout) ?? 'unknown';
    // A deletion alone can break the build, so it runs the tests too.
    if (dotnetChanges(ctx, { includeDeleted: true }).length === 0) {
      return { status: 'SKIP', skipReason: `no change under ${dotnet.paths.join(', ')} in scope`, toolVersion: `dotnet ${version}` };
    }
    const coverageDir = join(ctx.outDir, 'coverage');
    const run = await ctx.exec(exe, [
      'test',
      join(ctx.repoRoot, dotnet.solution),
      '--collect',
      'Code Coverage;Format=cobertura',
      '--results-directory',
      coverageDir,
    ]);
    const base = { toolVersion: `dotnet ${version}`, reportPath: ctx.rel(coverageDir) };
    if (run.exitCode === 0) return { ...base, status: 'PASS', coverage: { dir: coverageDir } };
    const failures = `${run.stdout}\n${run.stderr}`
      .split(/\r?\n/)
      .filter((l) => /\berror\b|^\s*Failed\s|Failed!/.test(l))
      .slice(0, 30)
      .map((l) => ({ message: l.trim() }));
    return {
      ...base,
      status: 'FAIL',
      findings: failures.length ? failures : [{ message: `dotnet test exited ${run.exitCode}: ${tail(run.stdout)}` }],
    };
  },
};
