import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileKind } from '../file-kinds.mjs';
import { underPath } from '../glob.mjs';
import { trackedFiles } from '../mutation/common.mjs';
import { tail, errorMessage } from '../exec.mjs';
import { decodeOrThrow, listOf, nullValue, number, oneOf, optional, shape, string } from '../decode.mjs';
import { isObject, parseJson } from '../json.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';
import { relativeTo } from './crap.mjs';
import { dependsOn } from './prettier.mjs';

// The part of ESLint's JSON formatter output the check reads.
const eslintMessage = shape({
  ruleId: optional(oneOf(string, nullValue)),
  severity: optional(number),
  line: optional(number),
  message: string,
});
const eslintReport = listOf(shape({ filePath: string, messages: listOf(eslintMessage), errorCount: optional(number) }));

/**
 * ESLint's report, checked: a list of results, each with its file path and messages. A malformed
 * one throws, naming the first bad field.
 * @param {string} text
 */
const readReport = (text) => decodeOrThrow(eslintReport, parseJson(text));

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
          results = readReport(readFileSync(reportFile, 'utf8'));
        } catch (e) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: eslint report cannot be read: ${errorMessage(e)}` };
        }
        if (results.length === 0) return { ...base, status: 'ERROR', error: `${pkg.path}: eslint linted no files` };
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
        const errors = results.reduce((n, r) => n + (r.errorCount ?? 0), 0);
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
 * one source file, passed as `./<file>` (eslint takes no `--` there, and `./` keeps a file named -…
 * from being read as a flag); or an error message.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string[]} command
 * @returns {Promise<import('../run.mjs').Finding[] | string>}
 */
async function recipeProblems(ctx, pkg, command) {
  const own = (/** @type {string} */ f) => fileKind('typescript', f) === 'source';
  const sample = pkg.changed.find(own) ?? trackedFiles(ctx.repoRoot).find((f) => underPath(pkg.path, f) && own(f));
  if (!sample) return `${pkg.path}: no TypeScript source file to read the ESLint config for`;
  const file = relative(pkg.dir, join(ctx.repoRoot, sample)).replaceAll('\\', '/');
  const run = await ctx.exec(command, ['--print-config', `./${file}`], { cwd: pkg.dir });
  /** @type {Record<string, unknown>} */
  let rules;
  try {
    const shown = parseJson(run.stdout);
    if (!isObject(shown)) throw new Error('not a JSON object');
    rules = isObject(shown.rules) ? shown.rules : {};
  } catch {
    return `${pkg.path}: eslint --print-config ${file} exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}`;
  }
  const manifest = parseJson(readFileSync(join(pkg.dir, 'package.json'), 'utf8'));
  const usesReact = isObject(manifest) && dependsOn(manifest, 'react');
  return SENTINELS.filter((s) => (!s.react || usesReact) && !isOn(rules[s.rule])).map((s) => ({
    file: `${pkg.path}/package.json`,
    message: `the ESLint config does not include ${s.preset} (${s.rule} is off for ${file})`,
  }));
}

/** An ESLint rule setting that is on: "error", "warn", 1, 2, or an array starting with one. @param {unknown} setting */
function isOn(setting) {
  const level = Array.isArray(setting) ? /** @type {unknown[]} */ (setting)[0] : setting;
  return level === 'error' || level === 'warn' || level === 1 || level === 2;
}
