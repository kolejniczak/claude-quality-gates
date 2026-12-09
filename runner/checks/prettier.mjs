import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isObject, parseJson } from '../json.mjs';
import { forChangedPackages, inRepo, packageStep, packageTool } from './ts-packages.mjs';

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
        return packageStep(ctx, pkg, { label: 'prettier', tool, toolVersion: `prettier ${tool.version}` }, (step) => checkFormatting(pkg, step));
      },
      (tools) => {
        const versions = [...new Set(tools.filter((t) => t !== null).map((t) => t.version))];
        return versions.length ? `prettier ${versions.join(', ')}` : 'prettier (not used)';
      },
    ),
};

/**
 * Runs `prettier --check` in the package: each file it lists is a finding. Every exit is read
 * here, against the files it listed (0 = formatted, 1 = unformatted files, 2 = error).
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function checkFormatting(pkg, step) {
  const run = await step.exec(['--check', '.'], { cwd: pkg.dir });
  const files = unformatted(run);
  if (run.exitCode === 0 && files.length === 0) return { status: 'PASS', details: { package: pkg.path } };
  if (run.exitCode === 1 && files.length > 0) {
    return { status: 'FAIL', findings: files.map((f) => ({ file: inRepo(pkg, f), message: 'not formatted with Prettier' })), details: { package: pkg.path } };
  }
  return step.fail(`prettier exited ${run.exitCode} listing ${files.length} file(s): ${step.quote(run)}`);
}

/**
 * The files Prettier lists as not formatted (`[warn] <file>` lines, without its summary line).
 * @param {import('../exec.mjs').ToolRun} run
 * @returns {string[]}
 */
const unformatted = (run) =>
  `${run.stdout}\n${run.stderr}`
    .split(/\r?\n/)
    .flatMap((l) => /^\[warn\] (.+)$/.exec(l.trim())?.[1] ?? [])
    .filter((f) => !/^Code style issues/.test(f));

/**
 * The package declares Prettier itself: as a dependency, as a `prettier` key or with a config
 * file. A transitive prettier in the lock file does not count.
 * @param {string} pkgDir
 */
export function usesPrettier(pkgDir) {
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
