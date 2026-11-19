import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail, errorMessage } from '../exec.mjs';
import { isObject, isString, listOf, optional, parseJson } from '../json.mjs';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { relativeTo } from './crap.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';

/**
 * The part of Vitest's JSON reporter output the check reads.
 * @typedef {{ fullName: string, status: string, failureMessages?: string[] }} VitestAssertion
 * @typedef {{ name: string, assertionResults?: VitestAssertion[] }} VitestFile
 * @typedef {{ numTotalTests: number, numFailedTests: number, testResults?: VitestFile[] }} VitestResults
 */

/** @param {unknown} a @returns {a is VitestAssertion} */
const isAssertion = (a) =>
  isObject(a) &&
  typeof a.fullName === 'string' &&
  typeof a.status === 'string' &&
  optional(listOf(isString))(a.failureMessages);

/** @param {unknown} f @returns {f is VitestFile} */
const isTestFile = (f) => isObject(f) && typeof f.name === 'string' && optional(listOf(isAssertion))(f.assertionResults);

/**
 * Whether `r` has integer total and failed test counts.
 * @param {unknown} r
 * @returns {r is Record<string, unknown> & { numTotalTests: number, numFailedTests: number }}
 */
const hasTestCounts = (r) => isObject(r) && Number.isInteger(r.numTotalTests) && Number.isInteger(r.numFailedTests);

/**
 * Vitest's results, checked: the test counts, and each test file's name and assertions.
 * @param {unknown} raw
 * @returns {VitestResults}
 */
function checkResults(raw) {
  if (!hasTestCounts(raw)) throw new Error('have no numTotalTests/numFailedTests');
  if (!optional(listOf(isTestFile))(raw.testResults)) {
    throw new Error('have a test file without a name, or an assertion without fullName and status');
  }
  return /** @type {VitestResults} */ (raw);
}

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
        let raw;
        try {
          raw = parseJson(readFileSync(resultsFile, 'utf8'));
        } catch (e) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: vitest (exit ${run.exitCode}) wrote no readable results: ${errorMessage(e)}. ${tail(run.stderr || run.stdout)}` };
        }
        let results;
        try {
          results = checkResults(raw);
        } catch (e) {
          return { ...base, status: 'ERROR', error: `${pkg.path}: vitest results ${errorMessage(e)}` };
        }
        const total = results.numTotalTests;
        const failed = results.numFailedTests;
        if (total === 0) return { ...base, status: 'ERROR', error: `${pkg.path}: vitest ran no tests (exit ${run.exitCode}); is test discovery broken?` };
        if (failed > 0 || run.exitCode !== 0) {
          /** @type {import('../run.mjs').Finding[]} */
          const findings = (results.testResults ?? []).flatMap((file) =>
            (file.assertionResults ?? [])
              .filter((a) => a.status === 'failed')
              .map((a) => ({
                file: relativeTo(ctx.repoRoot, file.name) ?? file.name,
                message: `${a.fullName}: ${(a.failureMessages?.[0] ?? '').split('\n')[0]}`,
              })),
          );
          // A non-zero exit with every test passing is a coverage threshold or a crash.
          if (findings.length === 0) findings.push({ message: `vitest exited ${run.exitCode} with ${failed} failed test(s): ${tail(run.stderr || run.stdout)}` });
          return { ...base, status: 'FAIL', findings, details: { package: pkg.path, tests: total, failed } };
        }
        const coverageFile = join(coverageDir, 'coverage-final.json');
        if (!existsSync(coverageFile)) return { ...base, status: 'ERROR', error: `${pkg.path}: vitest passed but wrote no Istanbul coverage (${ctx.rel(coverageFile)})` };
        return {
          ...base,
          status: 'PASS',
          details: { package: pkg.path, tests: total, coverageFile: ctx.rel(coverageFile) },
          coverage: [{ package: pkg.path, file: coverageFile }],
        };
      },
      (tools) =>
        [...new Set(tools.map((t) => `vitest ${t.version}, @vitest/coverage-istanbul ${t.coverageVersion}`))].join('; '),
    ),
};
