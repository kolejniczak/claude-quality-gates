import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { integer, listOf, optional, shape, string } from '../decode.mjs';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { toolStep } from '../tool-step.mjs';
import { relativeTo } from './crap.mjs';
import { forChangedPackages, packageTool } from './ts-packages.mjs';

// The part of Vitest's JSON reporter output the check reads: the test counts, and each test
// file's name and assertions.
const vitestAssertion = shape({ fullName: string, status: string, failureMessages: optional(listOf(string)) });
const vitestResults = shape({
  numTotalTests: integer,
  numFailedTests: integer,
  testResults: optional(listOf(shape({ name: string, assertionResults: optional(listOf(vitestAssertion)) }))),
});

/**
 * @typedef {{ command: string[], version: string, coverageVersion: string }} PackageVitest a
 *   package's vitest, and the version of its Istanbul coverage provider
 * @typedef {import('../decode.mjs').Infer<typeof vitestResults>} VitestResults
 */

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
      (pkg, tool) => toolStep(ctx, () => packageVitest(pkg, tool), (step) => testPackage(ctx, pkg, step)),
      (tools) => [...new Set(tools.map(versions))].join('; '),
    ),
};

/** @param {PackageVitest} tool */
const versions = (tool) => `vitest ${tool.version}, @vitest/coverage-istanbul ${tool.coverageVersion}`;

/**
 * The package's vitest, as the tool step takes it.
 * @param {import('./ts-packages.mjs').TsPackage} pkg @param {PackageVitest} tool
 * @returns {import('../tool-step.mjs').ResolvedTool}
 */
const packageVitest = (pkg, tool) => ({ label: `${pkg.path}: vitest`, command: tool.command, toolVersion: versions(tool) });

/**
 * Runs the package's tests with Istanbul coverage. A failed test is a finding; a run with no
 * results, no tests, or no coverage ends the check with ERROR. vitest's exit code is read here,
 * against its results.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function testPackage(ctx, pkg, step) {
  const folder = pkg.path.replaceAll('/', '_');
  mkdirSync(join(ctx.outDir, folder), { recursive: true });
  const resultsFile = step.reportAt(join(folder, 'vitest.json'));
  const coverageDir = join(ctx.outDir, folder, 'coverage');
  const run = await step.exec(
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
  if (!existsSync(resultsFile)) step.fail(`${pkg.path}: vitest (exit ${run.exitCode}) wrote no results: ${step.quote(run)}`);
  const results = step.readReport(vitestResults);
  const total = results.numTotalTests;
  const failed = results.numFailedTests;
  if (total === 0) step.fail(`${pkg.path}: vitest ran no tests (exit ${run.exitCode}); is test discovery broken?`);
  if (failed > 0 || run.exitCode !== 0) {
    return { status: 'FAIL', findings: failures(ctx, results, `vitest exited ${run.exitCode} with ${failed} failed test(s): ${step.quote(run)}`), details: { package: pkg.path, tests: total, failed } };
  }
  const coverageFile = join(coverageDir, 'coverage-final.json');
  if (!existsSync(coverageFile)) step.fail(`${pkg.path}: vitest passed but wrote no Istanbul coverage (${ctx.rel(coverageFile)})`);
  return {
    status: 'PASS',
    details: { package: pkg.path, tests: total, coverageFile: ctx.rel(coverageFile) },
    coverage: [{ package: pkg.path, file: coverageFile }],
  };
}

/**
 * A finding per failed test; `fallback` alone when none is listed: a non-zero exit with every test
 * passing is a coverage threshold or a crash.
 * @param {import('../run.mjs').CheckContext} ctx @param {VitestResults} results @param {string} fallback
 * @returns {import('../run.mjs').Finding[]}
 */
function failures(ctx, results, fallback) {
  const findings = (results.testResults ?? []).flatMap((file) =>
    (file.assertionResults ?? [])
      .filter((a) => a.status === 'failed')
      .map((a) => ({
        file: relativeTo(ctx.repoRoot, file.name) ?? file.name,
        message: `${a.fullName}: ${(a.failureMessages?.[0] ?? '').split('\n')[0]}`,
      })),
  );
  return findings.length > 0 ? findings : [{ message: fallback }];
}
