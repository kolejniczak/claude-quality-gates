import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileKind } from '../file-kinds.mjs';
import { trackedFiles } from '../mutation/common.mjs';
import { tail } from '../exec.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';
import { relativeTo } from './crap.mjs';

/** @type {import('../run.mjs').Check} */
export const eslint = {
  name: 'eslint',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    forChangedPackages(
      ctx,
      (pkg) => packageTool(ctx, pkg, 'eslint', 'eslint'),
      async (pkg, tool) => {
        const recipe = await recipeProblems(ctx, pkg, tool.command);
        if (typeof recipe === 'string') return { status: 'ERROR', error: recipe };
        const reportFile = join(ctx.outDir, `${pkg.path.replaceAll('/', '_')}.eslint.json`);
        const run = await ctx.exec(tool.command, ['.', '--format', 'json', '--output-file', reportFile], { cwd: pkg.dir });
        const base = { reportPath: ctx.rel(reportFile) };
        // ESLint: 0 = clean, 1 = lint errors, 2 = configuration or internal error.
        if (run.exitCode !== 0 && run.exitCode !== 1) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: eslint exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}` };
        }
        let results;
        try {
          results = JSON.parse(readFileSync(reportFile, 'utf8'));
          if (!Array.isArray(results)) throw new Error('report is not a JSON array');
        } catch (e) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: eslint report cannot be read: ${e instanceof Error ? e.message : e}` };
        }
        if (results.length === 0) return { ...base, status: 'ERROR', error: `${pkg.path}: eslint linted no files` };
        // Warnings fail too, as TreatWarningsAsErrors does in the .NET recipe.
        const findings = results.flatMap((/** @type {any} */ r) =>
          (r.messages ?? []).map((/** @type {any} */ m) => ({
            file: relativeTo(ctx.repoRoot, String(r.filePath)) ?? String(r.filePath),
            line: Number(m.line) || undefined,
            rule: m.ruleId ?? null,
            message: `${m.severity === 2 ? 'error' : 'warning'} ${m.ruleId ?? '(no rule)'}: ${m.message}`,
          })),
        );
        const errors = results.reduce((/** @type {number} */ n, /** @type {any} */ r) => n + (r.errorCount ?? 0), 0);
        if (run.exitCode === 1 && errors === 0) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: eslint exited 1 but its report lists no error` };
        }
        findings.unshift(...recipe);
        return { ...base, status: findings.length ? 'FAIL' : 'PASS', findings, details: { package: pkg.path, files: results.length } };
      },
      (tools) => `eslint ${[...new Set(tools.map((t) => t.version))].join(', ')}`,
    ),
};

// The recipe's config is typescript-eslint recommendedTypeChecked plus react-hooks recommended.
// One rule from each, active only in that preset, shows whether the repo's config includes it.
const SENTINELS = [
  { rule: '@typescript-eslint/no-floating-promises', preset: 'typescript-eslint recommendedTypeChecked', react: false },
  { rule: 'react-hooks/rules-of-hooks', preset: 'react-hooks recommended', react: true },
];

/**
 * Findings for recipe rules the package's ESLint config leaves off, read with --print-config on
 * one source file; or an error message.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string[]} command
 * @returns {Promise<import('../run.mjs').Finding[] | string>}
 */
async function recipeProblems(ctx, pkg, command) {
  const own = (/** @type {string} */ f) => fileKind('typescript', f) === 'source';
  const sample = pkg.changed.find(own) ?? trackedFiles(ctx.repoRoot).find((f) => f.startsWith(`${pkg.path}/`) && own(f));
  if (!sample) return `${pkg.path}: no TypeScript source file to read the ESLint config for`;
  const file = relative(pkg.dir, join(ctx.repoRoot, sample)).replaceAll('\\', '/');
  const run = await ctx.exec(command, ['--print-config', file], { cwd: pkg.dir });
  let rules;
  try {
    rules = JSON.parse(run.stdout).rules ?? {};
  } catch {
    return `${pkg.path}: eslint --print-config ${file} exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}`;
  }
  const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8'));
  const usesReact = Boolean(manifest.dependencies?.react ?? manifest.devDependencies?.react);
  return SENTINELS.filter((s) => (!s.react || usesReact) && !isOn(rules[s.rule])).map((s) => ({
    file: `${pkg.path}/package.json`,
    message: `the ESLint config does not include ${s.preset} (${s.rule} is off for ${file})`,
  }));
}

/** An ESLint rule setting that is on: "error", "warn", 1, 2, or an array starting with one. @param {unknown} setting */
function isOn(setting) {
  const level = Array.isArray(setting) ? setting[0] : setting;
  return level === 'error' || level === 'warn' || level === 1 || level === 2;
}
