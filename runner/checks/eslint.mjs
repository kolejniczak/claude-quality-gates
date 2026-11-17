import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
        return { ...base, status: findings.length ? 'FAIL' : 'PASS', findings, details: { package: pkg.path, files: results.length } };
      },
      (tools) => `eslint ${[...new Set(tools.map((t) => t.version))].join(', ')}`,
    ),
};
