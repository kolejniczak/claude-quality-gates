import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tail } from '../exec.mjs';
import { isObject, parseJson } from '../json.mjs';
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
      // Only a package that declares Prettier runs it; its version still comes from the lock file.
      async (pkg) => (usesPrettier(pkg.dir) ? packageTool(ctx, pkg, 'prettier', 'prettier') : null),
      async (pkg, tool) => {
        if (!tool) return { status: 'SKIP', skipReason: `${pkg.path} does not use Prettier (no prettier in its package.json or config)` };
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

/**
 * The package declares Prettier itself: as a dependency, as a `prettier` key or with a config
 * file. A transitive prettier in the lock file does not count.
 * @param {string} pkgDir
 */
function usesPrettier(pkgDir) {
  if (readdirSync(pkgDir).some((f) => CONFIG.test(f))) return true;
  const file = join(pkgDir, 'package.json');
  if (!existsSync(file)) return false;
  const manifest = parseJson(readFileSync(file, 'utf8'));
  if (!isObject(manifest)) throw new Error(`${file} is not a JSON object`);
  return 'prettier' in manifest || dependsOn(manifest, 'prettier');
}

/**
 * The manifest lists `name` in dependencies or devDependencies.
 * @param {Record<string, unknown>} manifest
 * @param {string} name
 */
export const dependsOn = (manifest, name) =>
  [manifest.dependencies, manifest.devDependencies].some((deps) => isObject(deps) && Boolean(deps[name]));
