import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { displayScore, evaluateCrap } from './crap.mjs';
import { findProject } from './dotnet-projects.mjs';
import { dotnetChanges } from './dotnet-tests.mjs';

/** @type {import('../run.mjs').Check} */
export const crapCheck = {
  name: 'crap',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.dotnet),
  // Reads files only, so the work is synchronous; run returns its promise.
  run: (ctx) => Promise.resolve(crapOutcome(ctx)),
};

/**
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {import('../run.mjs').Outcome}
 */
function crapOutcome(ctx) {
    const dotnet = /** @type {NonNullable<typeof ctx.config.stacks.dotnet>} */ (ctx.config.stacks.dotnet);
    const tests = ctx.results.get('dotnet-tests');
    if (!tests) return { status: 'ERROR', error: 'the dotnet-tests check did not run in this run, so there is no coverage' };
    if (tests.status === 'SKIP') return { status: 'SKIP', skipReason: `dotnet-tests skipped: ${tests.skipReason}` };
    if (tests.status !== 'PASS') {
      return { status: 'ERROR', error: `dotnet-tests is ${tests.status}; coverage from this run is not trusted` };
    }
    const coverageDir = tests.details?.coverageDir;
    if (typeof coverageDir !== 'string' || !coverageDir) return { status: 'ERROR', error: 'dotnet-tests recorded no coverage folder' };
    const reports = readdirSync(coverageDir, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.cobertura.xml'))
      .map((f) => ({ path: ctx.rel(join(coverageDir, f)), text: readFileSync(join(coverageDir, f), 'utf8') }));
    const changes = Object.fromEntries(dotnetChanges(ctx).map((f) => [f, ctx.scope.changes[f]]));
    const evaluation = evaluateCrap({
      reports,
      repoRoot: ctx.repoRoot,
      changes,
      projectOf: (f) => findProject(ctx.repoRoot, f),
      readSource: (f) => readFileSync(join(ctx.repoRoot, f), 'utf8'),
      limit: ctx.config.checks.crap.limit,
      excludeAssemblies: dotnet.excludeAssemblies,
    });
    const reportFile = join(ctx.outDir, 'crap.json');
    writeFileSync(
      reportFile,
      `${JSON.stringify({ limit: ctx.config.checks.crap.limit, reports: reports.map((r) => r.path), ...evaluation }, null, 2)}\n`,
    );
    return {
      status: evaluation.status,
      error: evaluation.error,
      skipReason: evaluation.skipReason,
      toolVersion: 'runner CRAP from Cobertura',
      reportPath: ctx.rel(reportFile),
      findings: evaluation.findings.map((f) => ({ ...f, message: `${f.method}: ${f.message}` })),
      details: {
        methodsScored: evaluation.methods.length,
        worst: evaluation.methods
          .toSorted((a, b) => b.crap - a.crap)
          .slice(0, 10)
          .map((m) => `${displayScore(m.crap)} ${m.className}.${m.method} (${m.file}:${m.startLine})`),
        markers: evaluation.markers,
      },
    };
}
