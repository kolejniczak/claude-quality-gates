import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_TREE } from '../git.mjs';
import { PINNED, tail, errorMessage } from '../exec.mjs';
import { isObject, parseJson } from '../json.mjs';

/**
 * The part of jscpd's JSON report the check reads.
 * @typedef {{ name: string, start: number, end: number }} JscpdFile
 * @typedef {{ lines: number, isNew?: boolean, firstFile: JscpdFile, secondFile: JscpdFile }} JscpdDuplicate
 * @typedef {{ duplicates: JscpdDuplicate[], statistics: { total: { newClones: number, sources?: number } } }} JscpdReport
 */

/** @param {unknown} f */
const isFile = (f) => isObject(f) && typeof f.name === 'string' && typeof f.start === 'number' && typeof f.end === 'number';

/** @param {unknown} d */
const isDuplicate = (d) =>
  isObject(d) && typeof d.lines === 'number' && (d.isNew === undefined || typeof d.isNew === 'boolean') && isFile(d.firstFile) && isFile(d.secondFile);

/**
 * jscpd's report, checked: the duplicates list, statistics.total.newClones and sources, and each
 * duplicate's lines, isNew and both files' name, start and end. The error completes "jscpd report …".
 * @param {unknown} raw
 * @returns {JscpdReport}
 */
function readReport(raw) {
  const total = isObject(raw) && isObject(raw.statistics) && isObject(raw.statistics.total) ? raw.statistics.total : undefined;
  if (!isObject(raw) || !Array.isArray(raw.duplicates) || typeof total?.newClones !== 'number') {
    throw new Error('has no duplicates list or no statistics.total.newClones');
  }
  if (total.sources !== undefined && typeof total.sources !== 'number') throw new Error('has a statistics.total.sources that is not a number');
  for (const d of raw.duplicates) {
    if (!isDuplicate(d)) throw new Error(`has a duplicate without lines, or files with name, start and end: ${JSON.stringify(d).slice(0, 200)}`);
  }
  return /** @type {JscpdReport} */ (raw);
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
    const run = await ctx.exec(tool.command, [
      ...policy.paths,
      '--reporters',
      'json',
      '--output',
      ctx.outDir,
      '--baseline-from-ref',
      baseRef,
      '--fail-on-new-clones',
      '--fail-on-empty',
      ...(policy.ignore.length ? ['--ignore', policy.ignore.join(',')] : []),
      ...(policy.format ? ['--format', policy.format] : []),
      ...(policy.minTokens ? ['--min-tokens', String(policy.minTokens)] : []),
    ]);
    const reportFile = join(ctx.outDir, 'jscpd-report.json');
    const base = { toolVersion: `jscpd ${tool.version}`, reportPath: ctx.rel(reportFile) };
    if (run.exitCode !== 0 && run.exitCode !== 1) {
      return { ...base, status: 'ERROR', error: `jscpd exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}` };
    }
    let raw;
    try {
      raw = parseJson(readFileSync(reportFile, 'utf8'));
    } catch (e) {
      return {
        ...base,
        status: 'ERROR',
        error: `jscpd report cannot be read (exit ${run.exitCode}): ${errorMessage(e)}. ${tail(run.stderr || run.stdout)}`,
      };
    }
    let report;
    try {
      report = readReport(raw);
    } catch (e) {
      return { ...base, status: 'ERROR', error: `jscpd report ${errorMessage(e)}` };
    }
    const total = report.statistics.total;
    const newClones = total.newClones;
    if (!total.sources) {
      return { ...base, status: 'ERROR', error: `jscpd analysed no files under ${policy.paths.join(', ')}` };
    }
    const fresh = report.duplicates.filter((d) => d.isNew === true);
    if (fresh.length !== newClones) {
      return { ...base, status: 'ERROR', error: `jscpd counts ${newClones} new clone(s) but marks ${fresh.length} duplicate(s) isNew` };
    }
    if (run.exitCode === 1 && newClones === 0) {
      return { ...base, status: 'ERROR', error: `jscpd exited 1 without a new clone: ${tail(run.stderr || run.stdout)}` };
    }
    if (run.exitCode === 0 && newClones > 0) {
      return { ...base, status: 'ERROR', error: `jscpd exited 0 with ${newClones} new clone(s)` };
    }
    // jscpd names a file relative to the path it scanned; the findings name it from the repo root.
    const inRepo = (/** @type {string} */ name) => {
      const n = name.replaceAll('\\', '/');
      if (existsSync(join(ctx.repoRoot, n))) return n;
      const path = policy.paths.find((p) => existsSync(join(ctx.repoRoot, p, n)));
      return path ? `${path.replace(/\/$/, '')}/${n}` : n;
    };
    const findings = fresh.map((d) => {
      const first = inRepo(d.firstFile.name);
      const second = inRepo(d.secondFile.name);
      return {
        file: first,
        line: d.firstFile.start,
        message: `new clone of ${d.lines} lines: ${first}:${d.firstFile.start}-${d.firstFile.end} <-> ${second}:${d.secondFile.start}-${d.secondFile.end}`,
      };
    });
    return {
      ...base,
      status: findings.length ? 'FAIL' : 'PASS',
      findings,
      details: { baseline: baseRef, clones: report.duplicates.length, newClones, sources: total.sources },
    };
  },
};
