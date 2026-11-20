import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_TREE } from '../git.mjs';
import { PINNED, tail, errorMessage } from '../exec.mjs';
import { isBoolean, isNumber, isObject, isString, optional, parseJson } from '../json.mjs';

/**
 * The part of jscpd's JSON report the check reads.
 * @typedef {{ name: string, start: number, end: number }} JscpdFile
 * @typedef {{ lines: number, isNew?: boolean, firstFile: JscpdFile, secondFile: JscpdFile }} JscpdDuplicate
 * @typedef {{ duplicates: JscpdDuplicate[], statistics: { total: { newClones: number, sources?: number } } }} JscpdReport
 */

/**
 * A check that a value is an object whose fields each pass their own check.
 * @param {Record<string, (value: unknown) => boolean>} fields
 */
const shaped = (fields) => (/** @type {unknown} */ value) => isObject(value) && Object.entries(fields).every(([key, check]) => check(value[key]));

const isFile = shaped({ name: isString, start: isNumber, end: isNumber });

const isDuplicate = shaped({ lines: isNumber, isNew: optional(isBoolean), firstFile: isFile, secondFile: isFile });

/** @param {unknown} raw @returns {raw is { duplicates: unknown[] }} */
const hasDuplicatesList = (raw) => isObject(raw) && Array.isArray(raw.duplicates);

/** The report's statistics.total, when it has one. @param {unknown} raw */
const reportTotal = (raw) => {
  const statistics = isObject(raw) ? raw.statistics : undefined;
  return isObject(statistics) && isObject(statistics.total) ? statistics.total : undefined;
};

/**
 * jscpd's report, checked: the duplicates list, statistics.total.newClones and sources, and each
 * duplicate's lines, isNew and both files' name, start and end. The error completes "jscpd report …".
 * @param {unknown} raw
 * @returns {JscpdReport}
 */
function readReport(raw) {
  const total = reportTotal(raw);
  if (!hasDuplicatesList(raw) || typeof total?.newClones !== 'number') {
    throw new Error('has no duplicates list or no statistics.total.newClones');
  }
  if (!optional(isNumber)(total.sources)) throw new Error('has a statistics.total.sources that is not a number');
  const bad = raw.duplicates.findIndex((d) => !isDuplicate(d));
  if (bad >= 0) throw new Error(`has a duplicate without lines, or files with name, start and end: ${JSON.stringify(raw.duplicates[bad]).slice(0, 200)}`);
  return /** @type {JscpdReport} */ (raw);
}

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

/** The end of what jscpd printed, stderr first. @param {import('../exec.mjs').ToolRun} run */
const output = (run) => tail(run.stderr || run.stdout);

/**
 * The report jscpd wrote, read and checked, or the error that stops the check: an exit code other
 * than 0 or 1, a report that cannot be read, or one without the expected shape.
 * @param {string} reportFile
 * @param {import('../exec.mjs').ToolRun} run
 * @returns {{ report: JscpdReport } | { error: string }}
 */
function loadReport(reportFile, run) {
  if (run.exitCode !== 0 && run.exitCode !== 1) return { error: `jscpd exited ${run.exitCode}: ${output(run)}` };
  let raw;
  try {
    raw = parseJson(readFileSync(reportFile, 'utf8'));
  } catch (e) {
    return { error: `jscpd report cannot be read (exit ${run.exitCode}): ${errorMessage(e)}. ${output(run)}` };
  }
  try {
    return { report: readReport(raw) };
  } catch (e) {
    return { error: `jscpd report ${errorMessage(e)}` };
  }
}

/**
 * Why a well-formed report still cannot be trusted, checked in this order: it analysed no files,
 * its counts disagree, or the exit code disagrees with the count of new clones.
 * @param {JscpdReport} report
 * @param {JscpdDuplicate[]} fresh the duplicates marked isNew
 * @param {import('../exec.mjs').ToolRun} run
 * @param {string[]} paths
 * @returns {string | undefined}
 */
function untrusted(report, fresh, run, paths) {
  const { newClones, sources } = report.statistics.total;
  if (!sources) return `jscpd analysed no files under ${paths.join(', ')}`;
  if (fresh.length !== newClones) return `jscpd counts ${newClones} new clone(s) but marks ${fresh.length} duplicate(s) isNew`;
  if (run.exitCode === 1 && newClones === 0) return `jscpd exited 1 without a new clone: ${output(run)}`;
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
    const tool = await ctx.tool('jscpd', ['npx', '--yes', `jscpd@${PINNED.jscpd.version}`]);
    const run = await ctx.exec(tool.command, jscpdArgs(policy, ctx.outDir, baseRef));
    const reportFile = join(ctx.outDir, 'jscpd-report.json');
    const base = { toolVersion: `jscpd ${tool.version}`, reportPath: ctx.rel(reportFile) };
    const loaded = loadReport(reportFile, run);
    if ('error' in loaded) return { ...base, status: 'ERROR', error: loaded.error };
    const { report } = loaded;
    const fresh = report.duplicates.filter((d) => d.isNew === true);
    const error = untrusted(report, fresh, run, policy.paths);
    if (error) return { ...base, status: 'ERROR', error };
    const findings = fresh.map((d) => cloneFinding(d, ctx.repoRoot, policy.paths));
    const { newClones, sources } = report.statistics.total;
    return {
      ...base,
      status: findings.length ? 'FAIL' : 'PASS',
      findings,
      details: { baseline: baseRef, clones: report.duplicates.length, newClones, sources },
    };
  },
};
