import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileKind } from '../file-kinds.mjs';
import { underPath } from '../glob.mjs';
import { trackedFiles } from '../git.mjs';
import { listOf, nullable, number, optional, shape, string } from '../decode.mjs';
import { isObject, parseJson } from '../json.mjs';
import { toolStep } from '../tool-step.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';
import { relativeTo } from './crap.mjs';
import { dependsOn } from './prettier.mjs';

// The part of ESLint's JSON formatter output the check reads.
const eslintMessage = shape({
  ruleId: optional(nullable(string)),
  severity: optional(number),
  line: optional(number),
  message: string,
});
const eslintReport = listOf(shape({ filePath: string, messages: listOf(eslintMessage), errorCount: optional(number) }));

/** @type {import('../run.mjs').Check} */
export const eslint = {
  name: 'eslint',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    forChangedPackages(
      ctx,
      (pkg) => packageTool(ctx, pkg, 'eslint', 'eslint'),
      (pkg, tool) => toolStep(ctx, () => packageEslint(pkg, tool), (step) => lintPackage(ctx, pkg, step)),
      (tools) => `eslint ${[...new Set(tools.map((t) => t.version))].join(', ')}`,
    ),
};

/**
 * The package's eslint, as the tool step takes it.
 * @param {import('./ts-packages.mjs').TsPackage} pkg @param {{ command: string[], version: string }} tool
 * @returns {import('../tool-step.mjs').ResolvedTool}
 */
const packageEslint = (pkg, tool) => ({ label: `${pkg.path}: eslint`, command: tool.command, toolVersion: `eslint ${tool.version}` });

/**
 * Lints the package: every message is a finding, and so is a recipe rule its config leaves off.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function lintPackage(ctx, pkg, step) {
  const recipe = await recipeProblems(ctx, pkg, step);
  const reportFile = step.reportAt(`${pkg.path.replaceAll('/', '_')}.eslint.json`);
  // ESLint: 0 = clean, 1 = lint errors, 2 = configuration or internal error.
  const run = await step.exec(['.', '--format', 'json', '--output-file', reportFile], { exitCodes: [0, 1], cwd: pkg.dir });
  const results = step.readReport(eslintReport);
  if (results.length === 0) step.fail(`${pkg.path}: eslint linted no files`);
  const errors = results.reduce((n, r) => n + (r.errorCount ?? 0), 0);
  if (run.exitCode === 1 && errors === 0) step.fail(`${pkg.path}: eslint exited 1 but its report lists no error`);
  // Warnings fail too, as TreatWarningsAsErrors does in the .NET recipe.
  /** @type {import('../run.mjs').Finding[]} */
  const findings = results.flatMap((r) =>
    r.messages.map((m) => ({
      file: relativeTo(ctx.repoRoot, r.filePath) ?? r.filePath,
      line: m.line || undefined,
      rule: m.ruleId ?? null,
      message: `${m.severity === 2 ? 'error' : 'warning'} ${m.ruleId ?? '(no rule)'}: ${m.message}`,
    })),
  );
  findings.unshift(...recipe);
  return { status: findings.length ? 'FAIL' : 'PASS', findings, details: { package: pkg.path, files: results.length } };
}

// The recipe's config is typescript-eslint recommendedTypeChecked plus react-hooks recommended.
// One rule from each, active only in that preset, shows whether the repo's config includes it.
const SENTINELS = [
  { rule: '@typescript-eslint/no-floating-promises', preset: 'typescript-eslint recommendedTypeChecked', react: false },
  { rule: 'react-hooks/rules-of-hooks', preset: 'react-hooks recommended', react: true },
];

/**
 * Findings for recipe rules the package's ESLint config leaves off, read with --print-config on
 * one source file, passed as `./<file>` (eslint takes no `--` there, and `./` keeps a file named -…
 * from being read as a flag). No file to read it for, or a config eslint cannot print, ends the
 * check with ERROR.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<import('../run.mjs').Finding[]>}
 */
async function recipeProblems(ctx, pkg, step) {
  const own = (/** @type {string} */ f) => fileKind('typescript', f) === 'source';
  const sample = pkg.changed.find(own) ?? trackedFiles(ctx.repoRoot).find((f) => underPath(pkg.path, f) && own(f));
  if (!sample) return step.fail(`${pkg.path}: no TypeScript source file to read the ESLint config for`);
  const file = relative(pkg.dir, join(ctx.repoRoot, sample)).replaceAll('\\', '/');
  const run = await step.exec(['--print-config', `./${file}`], { cwd: pkg.dir });
  const rules = printedRules(run.stdout) ?? step.fail(`${pkg.path}: eslint --print-config ${file} exited ${run.exitCode}: ${step.quote(run)}`);
  const manifest = parseJson(readFileSync(join(pkg.dir, 'package.json'), 'utf8'));
  const usesReact = isObject(manifest) && dependsOn(manifest, 'react');
  return SENTINELS.filter((s) => (!s.react || usesReact) && !isOn(rules[s.rule])).map((s) => ({
    file: `${pkg.path}/package.json`,
    message: `the ESLint config does not include ${s.preset} (${s.rule} is off for ${file})`,
  }));
}

/**
 * The rules `eslint --print-config` printed (none listed is no rule), or undefined when it printed
 * no JSON object.
 * @param {string} stdout
 * @returns {Record<string, unknown> | undefined}
 */
function printedRules(stdout) {
  let shown;
  try {
    shown = parseJson(stdout);
  } catch {
    return undefined;
  }
  if (!isObject(shown)) return undefined;
  return isObject(shown.rules) ? shown.rules : {};
}

/** An ESLint rule setting that is on: "error", "warn", 1, 2, or an array starting with one. @param {unknown} setting */
function isOn(setting) {
  const level = Array.isArray(setting) ? /** @type {unknown[]} */ (setting)[0] : setting;
  return level === 'error' || level === 'warn' || level === 1 || level === 2;
}
