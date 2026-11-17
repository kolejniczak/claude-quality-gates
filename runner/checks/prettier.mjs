import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tail } from '../exec.mjs';
import { findLock, lockedVersion } from '../node-tools.mjs';
import { forChangedPackages, inRepo, packageTool } from './ts-packages.mjs';

const CONFIG = /^(\.prettierrc(\..+)?|prettier\.config\.(c|m)?(js|ts))$/;

/** @type {import('../run.mjs').Check} */
export const prettier = {
  name: 'prettier',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    forChangedPackages(
      ctx,
      // A package uses Prettier when its lock file has it or it has a Prettier config.
      async (pkg) => (usesPrettier(ctx.repoRoot, pkg.dir) ? packageTool(ctx, pkg, 'prettier', 'prettier') : null),
      async (pkg, tool) => {
        if (!tool) return { status: 'SKIP', skipReason: `${pkg.path} does not use Prettier (no prettier in its lock file or config)` };
        const run = await ctx.exec(tool.command, ['--check', '.'], { cwd: pkg.dir });
        const output = `${run.stdout}\n${run.stderr}`;
        const files = output
          .split(/\r?\n/)
          .map((l) => /^\[warn\] (.+)$/.exec(l.trim())?.[1])
          .filter((f) => f !== undefined && !/^Code style issues/.test(f));
        // Prettier: 0 = formatted, 1 = unformatted files, 2 = error.
        if (run.exitCode === 0 && files.length === 0) return { status: 'PASS', details: { package: pkg.path } };
        if (run.exitCode === 1 && files.length > 0) {
          return {
            status: 'FAIL',
            findings: files.map((f) => ({ file: inRepo(pkg, /** @type {string} */ (f)), message: 'not formatted with Prettier' })),
            details: { package: pkg.path },
          };
        }
        return { status: 'ERROR', error: `${pkg.path}: prettier exited ${run.exitCode} listing ${files.length} file(s): ${tail(output)}` };
      },
      (tools) => {
        const versions = [...new Set(tools.filter((t) => t !== null).map((t) => t.version))];
        return versions.length ? `prettier ${versions.join(', ')}` : 'prettier (not used)';
      },
    ),
};

/** @param {string} repoRoot @param {string} pkgDir */
function usesPrettier(repoRoot, pkgDir) {
  if (lockedVersion(findLock(repoRoot, pkgDir), pkgDir, 'prettier')) return true;
  if (readdirSync(pkgDir).some((f) => CONFIG.test(f))) return true;
  const manifest = join(pkgDir, 'package.json');
  return existsSync(manifest) && 'prettier' in JSON.parse(readFileSync(manifest, 'utf8'));
}
