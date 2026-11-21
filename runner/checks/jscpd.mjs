import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_TREE } from '../git.mjs';
import { PINNED } from '../exec.mjs';
import { boolean, listOf, number, optional, shape, string } from '../decode.mjs';
import { toolStep } from '../tool-step.mjs';

/** @template D @typedef {import('../decode.mjs').Infer<D>} Infer */

// The part of jscpd's JSON report the check reads.
const jscpdFile = shape({ name: string, start: number, end: number });
const jscpdDuplicate = shape({ lines: number, isNew: optional(boolean), firstFile: jscpdFile, secondFile: jscpdFile });
const jscpdReport = shape({
  duplicates: listOf(jscpdDuplicate),
  statistics: shape({ total: shape({ newClones: number, sources: optional(number) }) }),
});

/**
 * @typedef {Infer<typeof jscpdDuplicate>} JscpdDuplicate
 * @typedef {Infer<typeof jscpdReport>} JscpdReport
 */

/** An option and its value, or nothing when the value is empty, 0 or unset. @param {string} name @param {string | number | undefined} value */
const flag = (name, value) => (value ? [name, String(value)] : []);

/**
 * jscpd's arguments: scan the paths, write a JSON report to outDir, and fail on clones new against baseRef.
 * @param {import('../config.mjs').Config['checks']['jscpd']} policy
 * @param {string} outDir
 * @param {string} baseRef
 */
const jscpdArgs = (policy, outDir, baseRef) => [
  ...policy.paths,
  '--reporters',
  'json',
  '--output',
  outDir,
  '--baseline-from-ref',
  baseRef,
  '--fail-on-new-clones',
  '--fail-on-empty',
  ...(policy.ignore.length ? ['--ignore', policy.ignore.join(',')] : []),
  ...flag('--format', policy.format),
  ...flag('--min-tokens', policy.minTokens),
];

/**
 * jscpd, pinned; without one configured or on PATH, npx starts the pinned version.
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {Promise<import('../tool-step.mjs').ResolvedTool>}
 */
async function resolveJscpd(ctx) {
  const tool = await ctx.tool('jscpd', ['npx', '--yes', `jscpd@${PINNED.jscpd.version}`]);
  return { label: 'jscpd', command: tool.command, toolVersion: `jscpd ${tool.version}` };
}

/**
 * Why a well-formed report still cannot be trusted, checked in this order: it analysed no files,
 * its counts disagree, or the exit code disagrees with the count of new clones.
 * @param {import('../tool-step.mjs').ToolStep} step
 * @param {{ report: JscpdReport, fresh: JscpdDuplicate[], run: import('../exec.mjs').ToolRun }} scan
 *   fresh: the duplicates marked isNew
 * @param {string[]} paths
 * @returns {string | undefined}
 */
function trustProblem(step, { report, fresh, run }, paths) {
  const { newClones, sources } = report.statistics.total;
  if (!sources) return `jscpd analysed no files under ${paths.join(', ')}`;
  if (fresh.length !== newClones) return `jscpd counts ${newClones} new clone(s) but marks ${fresh.length} duplicate(s) isNew`;
  if (run.exitCode === 1 && newClones === 0) return `jscpd exited 1 without a new clone: ${step.quote(run)}`;
  if (run.exitCode === 0 && newClones > 0) return `jscpd exited 0 with ${newClones} new clone(s)`;
  return undefined;
}

/**
 * jscpd names a file relative to the path it scanned; the findings name it from the repo root.
 * @param {string} name @param {string} repoRoot @param {string[]} paths
 */
function inRepo(name, repoRoot, paths) {
  const n = name.replaceAll('\\', '/');
  if (existsSync(join(repoRoot, n))) return n;
  const path = paths.find((p) => existsSync(join(repoRoot, p, n)));
  return path ? `${path}/${n}` : n;
}

/** @param {JscpdDuplicate} d @param {string} repoRoot @param {string[]} paths */
function cloneFinding(d, repoRoot, paths) {
  const first = inRepo(d.firstFile.name, repoRoot, paths);
  const second = inRepo(d.secondFile.name, repoRoot, paths);
  return {
    file: first,
    line: d.firstFile.start,
    message: `new clone of ${d.lines} lines: ${first}:${d.firstFile.start}-${d.firstFile.end} <-> ${second}:${d.secondFile.start}-${d.secondFile.end}`,
  };
}

/** @type {import('../run.mjs').Check} */
export const jscpd = {
  name: 'jscpd',
  kind: 'change-scoped',
  applies: (config) => config.checks.jscpd.paths.length > 0,
  async run(ctx) {
    const policy = ctx.config.checks.jscpd;
    const commits = ctx.scope.commits;
    if (!commits) return { status: 'ERROR', error: 'jscpd needs a base commit; it runs on push and manual scopes only' };
    // With no base commit (whole history) every clone is new: compare against the empty tree.
    const baseRef = commits.base ?? EMPTY_TREE;
    return toolStep(ctx, () => resolveJscpd(ctx), async (step) => {
      const reportFile = step.reportAt('jscpd-report.json');
      const run = await step.exec(jscpdArgs(policy, ctx.outDir, baseRef), { exitCodes: [0, 1] });
      if (!existsSync(reportFile)) step.fail(`jscpd wrote no report (exit ${run.exitCode}): ${step.quote(run)}`);
      const report = step.readReport(jscpdReport);
      const fresh = report.duplicates.filter((d) => d.isNew === true);
      const error = trustProblem(step, { report, fresh, run }, policy.paths);
      if (error) step.fail(error);
      const findings = fresh.map((d) => cloneFinding(d, ctx.repoRoot, policy.paths));
      const { newClones, sources } = report.statistics.total;
      return {
        status: findings.length ? 'FAIL' : 'PASS',
        findings,
        details: { baseline: baseRef, clones: report.duplicates.length, newClones, sources },
      };
    });
  },
};
