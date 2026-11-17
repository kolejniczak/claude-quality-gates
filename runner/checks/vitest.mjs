import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail } from '../exec.mjs';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { relativeTo } from './crap.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';

/** @type {import('../run.mjs').Check} */
export const vitest = {
  name: 'vitest',
  kind: 'whole-area',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    forChangedPackages(
      ctx,
      async (pkg) => {
        const tool = await packageTool(ctx, pkg, 'vitest', 'vitest');
        // Coverage for TS CRAP comes from Istanbul, which Vitest requires at its own version.
        const coverage = lockedPackage(ctx.repoRoot, pkg.dir, '@vitest/coverage-istanbul');
        if (coverage.version !== tool.version) {
          throw new NodeToolError(`${pkg.path}: @vitest/coverage-istanbul ${coverage.version} does not match vitest ${tool.version}; lock them to the same version.`);
        }
        return { ...tool, coverageVersion: coverage.version };
      },
      async (pkg, tool) => {
        const dir = join(ctx.outDir, pkg.path.replaceAll('/', '_'));
        const resultsFile = join(dir, 'vitest.json');
        const coverageDir = join(dir, 'coverage');
        mkdirSync(dir, { recursive: true });
        const run = await ctx.exec(
          tool.command,
          [
            'run',
            '--coverage.enabled=true',
            '--coverage.provider=istanbul',
            '--coverage.reporter=json',
            `--coverage.reportsDirectory=${coverageDir}`,
            '--reporter=default',
            '--reporter=json',
            `--outputFile.json=${resultsFile}`,
          ],
          { cwd: pkg.dir },
        );
        const base = { reportPath: ctx.rel(resultsFile) };
        let results;
        try {
          results = JSON.parse(readFileSync(resultsFile, 'utf8'));
        } catch (e) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: vitest (exit ${run.exitCode}) wrote no readable results: ${e instanceof Error ? e.message : e}. ${tail(run.stderr || run.stdout)}` };
        }
        const total = Number(results.numTotalTests);
        const failed = Number(results.numFailedTests);
        if (!Number.isInteger(total) || !Number.isInteger(failed)) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: vitest results have no numTotalTests/numFailedTests` };
        }
        if (total === 0) return { ...base, status: 'ERROR', error: `${pkg.path}: vitest ran no tests (exit ${run.exitCode}); is test discovery broken?` };
        if (failed > 0 || run.exitCode !== 0) {
          const findings = (results.testResults ?? []).flatMap((/** @type {any} */ file) =>
            (file.assertionResults ?? [])
              .filter((/** @type {any} */ a) => a.status === 'failed')
              .map((/** @type {any} */ a) => ({
                file: relativeTo(ctx.repoRoot, String(file.name)) ?? String(file.name),
                message: `${a.fullName}: ${String(a.failureMessages?.[0] ?? '').split('\n')[0]}`,
              })),
          );
          // A non-zero exit with every test passing is a coverage threshold or a crash.
          if (findings.length === 0) findings.push({ message: `vitest exited ${run.exitCode} with ${failed} failed test(s): ${tail(run.stderr || run.stdout)}` });
          return { ...base, status: 'FAIL', findings, details: { package: pkg.path, tests: total, failed } };
        }
        const coverageFile = join(coverageDir, 'coverage-final.json');
        if (!existsSync(coverageFile)) return { ...base, status: 'ERROR', error: `${pkg.path}: vitest passed but wrote no Istanbul coverage (${ctx.rel(coverageFile)})` };
        return { ...base, status: 'PASS', details: { package: pkg.path, tests: total, coverageFile: ctx.rel(coverageFile) } };
      },
      (tools) =>
        [...new Set(tools.map((t) => `vitest ${t.version}, @vitest/coverage-istanbul ${t.coverageVersion}`))].join('; '),
    ),
};
