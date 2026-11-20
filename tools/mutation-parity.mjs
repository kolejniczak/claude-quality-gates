#!/usr/bin/env node
// Mutation parity with earlier Stryker.NET runs (tempo's ub-mode results).
//
//   node tools/mutation-parity.mjs logs <metricsDir>
//     For every stryker-<name>.log with a mutation-<name>/reports/mutation-report.json, compares
//     the runner's counts (runner/mutation/report.mjs) with Stryker's own summary in the log:
//     Killed, Survived, Timeout, the "N mutants got status X" lines and the final score.
//
//   node tools/mutation-parity.mjs runs <oldReport.json> <newReport.json>
//     For every file whose source is identical in both reports, compares the mutants' statuses
//     by location and mutator.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isObject, parseJson } from '../runner/json.mjs';
import { countMutants, isMutant } from '../runner/mutation/report.mjs';

/**
 * The part of a mutation-testing-elements report the tool reads.
 * @typedef {import('../runner/mutation/report.mjs').Mutant} Mutant
 * @typedef {{ source: string, mutants: Mutant[] }} MutantFile
 */

/**
 * Stryker's own summary of a run, read from its log.
 * @typedef {{ logged: Record<string, number>, score: string, filtered: boolean }} LogSummary
 */

const KILLED_SURVIVED_TIMEOUT = /Killed:\s+(\d+)\s+Survived:\s+(\d+)\s+Timeout:\s+(\d+)/;
const FINAL_SCORE = /The final mutation score is ([\d.]+|NaN) %/;
const TOTAL_TESTED = /(\d+)\s+total mutants will be tested/;
const STATUS_LINE = /(\d+)\s+mutants got status (\w+)\./g;
const MUTATE_FILTER = /mutants got status Ignored\.\s+Reason: Removed by mutate filter/;
/** @type {Record<string, string>} */
const STATUS_KEYS = { Ignored: 'ignored', CompileError: 'compileError', NoCoverage: 'noCoverage' };

/** @param {string} dir */
export function logs(dir) {
  let same = 0;
  let different = 0;
  for (const name of runNames(dir)) {
    const reportFile = join(dir, `mutation-${name}`, 'reports', 'mutation-report.json');
    if (!existsSync(reportFile)) continue;
    const summary = readSummary(readFileSync(join(dir, `stryker-${name}.log`), 'utf8'));
    if (!summary) {
      console.log(`${name}: the log has no summary or score (the run did not finish); skipped`);
      continue;
    }
    const run = compareRun(name, summary, reportCounts(name, reportFile));
    if (run.differs) different++;
    else same++;
    console.log(run.line);
  }
  console.log(`\n${same} run(s) match Stryker's own summary, ${different} differ`);
  process.exitCode = different ? 1 : 0;
}

/**
 * The run names of the folder's stryker-<name>.log files, in the order of their file names.
 * @param {string} dir
 */
function runNames(dir) {
  const logFiles = readdirSync(dir).filter((f) => /^stryker-.+\.log$/.test(f)).sort();
  return logFiles.map((log) => log.slice('stryker-'.length, -'.log'.length));
}

/**
 * Stryker's summary from a log, or undefined when the run did not finish.
 * @param {string} text
 * @returns {LogSummary | undefined}
 */
function readSummary(text) {
  const summary = KILLED_SURVIVED_TIMEOUT.exec(text);
  const score = FINAL_SCORE.exec(text)?.[1];
  const tested = TOTAL_TESTED.exec(text);
  if (!score || !hasCounts(summary, tested)) return undefined;
  const logged = loggedCounts(summary, /** @type {RegExpExecArray} */ (tested));
  for (const m of text.matchAll(STATUS_LINE)) {
    const key = STATUS_KEYS[m[2]];
    if (key) logged[key] += Number(m[1]);
  }
  // With --mutate, Stryker logs ignored and compile-error counts over every mutant but leaves
  // the filtered ones out of the JSON report, so only the counts that decide the gate compare.
  const filtered = MUTATE_FILTER.test(text);
  if (filtered) {
    delete logged.ignored;
    delete logged.compileError;
  }
  return { logged, score, filtered };
}

/** @param {RegExpExecArray | null} summary @param {RegExpExecArray | null} tested */
const hasCounts = (summary, tested) => Boolean(summary || tested);

/**
 * The counts the log states before its status lines. Newer logs print Killed/Survived/Timeout
 * only in a wrapped table; their sum, the mutants tested, compares then.
 * @param {RegExpExecArray | null} summary
 * @param {RegExpExecArray} tested
 * @returns {Record<string, number>}
 */
function loggedCounts(summary, tested) {
  const uncounted = { noCoverage: 0, ignored: 0, compileError: 0 };
  if (!summary) return { tested: Number(tested[1]), ...uncounted };
  return { killed: Number(summary[1]), survived: Number(summary[2]), timeout: Number(summary[3]), ...uncounted };
}

/**
 * The runner's counts of a report, with the mutants tested.
 * @param {string} name
 * @param {string} reportFile
 * @returns {Record<string, number>}
 */
function reportCounts(name, reportFile) {
  const counted = countMutants(Object.values(readReport(reportFile)).map((f) => f.mutants));
  if (typeof counted === 'string') throw new Error(`${name}: ${counted}`);
  return { ...counted, tested: counted.killed + counted.survived + counted.timeout };
}

/** @param {Record<string, number>} counts */
function scoreOf(counts) {
  const detected = counts.killed + counts.timeout;
  const valid = detected + counts.survived + counts.noCoverage;
  return valid ? ((100 * detected) / valid).toFixed(2) : 'NaN';
}

/**
 * The run's line: the counts Stryker logged, as the runner counts them, and where they differ.
 * @param {string} name
 * @param {LogSummary} summary
 * @param {Record<string, number>} counts
 */
function compareRun(name, { logged, score, filtered }, counts) {
  const ours = scoreOf(counts);
  const keys = Object.keys(logged);
  const diffs = keys.filter((k) => logged[k] !== counts[k]).map((k) => `${k} ${logged[k]}`);
  if (score !== ours) diffs.push(`score ${score} vs ${ours}`);
  const differs = diffs.length > 0;
  const shown = keys.map((k) => `${k} ${counts[k]}`).join(', ');
  const note = filtered ? ' (--mutate run: ignored and compile errors not compared)' : '';
  const differences = differs ? `  (log differs: ${diffs.join(', ')})` : '';
  return { differs, line: `${differs ? 'DIFF' : 'same'}  ${name}: ${shown}, score ${ours}${note}${differences}` };
}

/** @param {string} oldFile @param {string} newFile */
export function runs(oldFile, newFile) {
  const older = byTail(readReport(oldFile));
  const newer = byTail(readReport(newFile));
  const shared = Object.entries(newer).filter(([path]) => older[path]);
  const identical = shared.filter(([path, file]) => older[path].source === file.source);
  const compared = identical.map(([path, file]) => compareFile(path, older[path], file));
  const mutants = compared.reduce((sum, c) => sum + c.compared, 0);
  const differences = compared.flatMap((c) => c.differences);
  console.log(`identical files ${identical.length} (${shared.length - identical.length} changed since), mutants compared ${mutants}, different status ${differences.length}`);
  for (const d of differences) console.log(`  ${d}`);
}

/**
 * The report's files keyed by their path from src/ (or tests/) on: runs may come from different
 * worktrees.
 * @param {Record<string, MutantFile>} files
 * @returns {Record<string, MutantFile>}
 */
const byTail = (files) => Object.fromEntries(Object.entries(files).map(([p, f]) => [p.replaceAll('\\', '/').replace(/^.*\/(src|tests)\/(?=[^/]+\/)/, '$1/'), f]));

/** @param {Mutant} m */
const mutantKey = (m) => `${m.location.start.line}:${m.location.start.column}-${m.location.end.line}:${m.location.end.column} ${m.mutatorName} ${m.replacement ?? ''}`;

/**
 * How many of a file's mutants compare, and the ones whose status changed.
 * @param {string} path
 * @param {MutantFile} before
 * @param {MutantFile} after
 */
function compareFile(path, before, after) {
  const was = new Map(before.mutants.map((m) => [mutantKey(m), m.status]));
  const pairs = after.mutants.map((m) => ({ m, old: was.get(mutantKey(m)) })).filter(({ m, old }) => comparable(m.status, old));
  const differences = pairs.filter(({ m, old }) => old !== m.status).map(({ m, old }) => `${path} ${mutantKey(m)}: ${old} -> ${m.status}`);
  return { compared: pairs.length, differences };
}

/**
 * Whether a mutant's statuses compare: Ignored mutants depend on each run's filters (--since vs
 * --mutate), not on the tests, and a mutant the old run lacks has nothing to compare with.
 * @param {string} status
 * @param {string | undefined} old
 */
const comparable = (status, old) => status !== 'Ignored' && old !== 'Ignored' && old !== undefined;

/**
 * A mutation-testing-elements report's files, checked: each with its source and mutants, each
 * mutant with its status, mutator and location.
 * @param {string} file
 * @returns {Record<string, MutantFile>}
 */
export function readReport(file) {
  const raw = parseJson(readFileSync(file, 'utf8'));
  if (!hasFiles(raw)) throw new Error(`${file}: the report has no files`);
  for (const [path, f] of Object.entries(raw.files)) {
    const problem = fileProblem(f);
    if (problem) throw new Error(`${file}: ${path} ${problem}`);
  }
  return /** @type {Record<string, MutantFile>} */ (raw.files);
}

/** @param {unknown} raw @returns {raw is { files: Record<string, unknown> }} */
const hasFiles = (raw) => isObject(raw) && isObject(raw.files);

/** @param {unknown} f @returns {f is { source: string, mutants: unknown[] }} */
const isFileWithMutants = (f) => isObject(f) && typeof f.source === 'string' && Array.isArray(f.mutants);

/**
 * What is wrong with a report's file entry, or undefined.
 * @param {unknown} f
 */
function fileProblem(f) {
  if (!isFileWithMutants(f)) return 'has no source or mutants list';
  const bad = f.mutants.find((m) => !isMutant(m));
  if (bad === undefined) return undefined;
  return `has a mutant without id, status, mutatorName or location: ${JSON.stringify(bad).slice(0, 200)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, a, b] = process.argv.slice(2);
  if (mode === 'logs' && a) logs(a);
  else if (mode === 'runs' && a && b) runs(a, b);
  else {
    console.error('usage: mutation-parity.mjs logs <metricsDir> | runs <oldReport.json> <newReport.json>');
    process.exit(2);
  }
}
