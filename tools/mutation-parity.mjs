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
import { join } from 'node:path';
import { isObject, parseJson } from '../runner/json.mjs';
import { countMutants } from '../runner/mutation/report.mjs';

/**
 * The part of a mutation-testing-elements report the tool reads.
 * @typedef {{ line: number, column: number }} Position
 * @typedef {{ mutatorName: string, replacement?: string, status: string, location: { start: Position, end: Position } }} Mutant
 * @typedef {{ source: string, mutants: Mutant[] }} MutantFile
 */

const [mode, a, b] = process.argv.slice(2);
if (mode === 'logs' && a) logs(a);
else if (mode === 'runs' && a && b) runs(a, b);
else {
  console.error('usage: mutation-parity.mjs logs <metricsDir> | runs <oldReport.json> <newReport.json>');
  process.exit(2);
}

/** @param {string} dir */
function logs(dir) {
  let same = 0;
  let different = 0;
  for (const log of readdirSync(dir).filter((f) => /^stryker-.+\.log$/.test(f)).sort()) {
    const name = log.slice('stryker-'.length, -'.log'.length);
    const reportFile = join(dir, `mutation-${name}`, 'reports', 'mutation-report.json');
    if (!existsSync(reportFile)) continue;
    const text = readFileSync(join(dir, log), 'utf8');
    const summary = /Killed:\s+(\d+)\s+Survived:\s+(\d+)\s+Timeout:\s+(\d+)/.exec(text);
    const score = /The final mutation score is ([\d.]+|NaN) %/.exec(text)?.[1];
    const tested = /(\d+)\s+total mutants will be tested/.exec(text);
    if (!score || (!summary && !tested)) {
      console.log(`${name}: the log has no summary or score (the run did not finish); skipped`);
      continue;
    }
    // Newer logs print Killed/Survived/Timeout only in a wrapped table; compare their sum then.
    /** @type {Record<string, number>} */
    const logged = summary
      ? { killed: Number(summary[1]), survived: Number(summary[2]), timeout: Number(summary[3]), noCoverage: 0, ignored: 0, compileError: 0 }
      : { tested: Number(/** @type {RegExpExecArray} */ (tested)[1]), noCoverage: 0, ignored: 0, compileError: 0 };
    for (const m of text.matchAll(/(\d+)\s+mutants got status (\w+)\./g)) {
      const key = { Ignored: 'ignored', CompileError: 'compileError', NoCoverage: 'noCoverage' }[m[2]];
      if (key) logged[key] += Number(m[1]);
    }
    // With --mutate, Stryker logs ignored and compile-error counts over every mutant but leaves
    // the filtered ones out of the JSON report, so only the counts that decide the gate compare.
    const filtered = /mutants got status Ignored\.\s+Reason: Removed by mutate filter/.test(text);
    if (filtered) {
      delete logged.ignored;
      delete logged.compileError;
    }
    const counted = countMutants(Object.values(readReport(reportFile)).map((f) => f.mutants));
    if (typeof counted === 'string') throw new Error(`${name}: ${counted}`);
    /** @type {Record<string, number>} */
    const counts = { ...counted, tested: counted.killed + counted.survived + counted.timeout };
    const detected = counts.killed + counts.timeout;
    const valid = detected + counts.survived + counts.noCoverage;
    const ours = valid ? ((100 * detected) / valid).toFixed(2) : 'NaN';
    const diffs = Object.keys(logged).filter((k) => logged[k] !== counts[k]);
    if (score !== undefined && score !== ours) diffs.push(`score ${score} vs ${ours}`);
    if (diffs.length === 0) same++;
    else different++;
    const shown = Object.keys(logged).map((k) => `${k} ${counts[k]}`).join(', ');
    console.log(`${diffs.length ? 'DIFF' : 'same'}  ${name}: ${shown}, score ${ours}${filtered ? ' (--mutate run: ignored and compile errors not compared)' : ''}${diffs.length ? `  (log differs: ${diffs.map((k) => (k.startsWith('score') ? k : `${k} ${logged[k]}`)).join(', ')})` : ''}`);
  }
  console.log(`\n${same} run(s) match Stryker's own summary, ${different} differ`);
  process.exitCode = different ? 1 : 0;
}

/** @param {string} oldFile @param {string} newFile */
function runs(oldFile, newFile) {
  // Runs may come from different worktrees: match files by their path from src/ (or tests/) on.
  const byTail = (/** @type {Record<string, MutantFile>} */ files) =>
    Object.fromEntries(Object.entries(files).map(([p, f]) => [p.replaceAll('\\', '/').replace(/^.*\/(src|tests)\/(?=[^/]+\/)/, '$1/'), f]));
  const older = byTail(readReport(oldFile));
  const newer = byTail(readReport(newFile));
  const key = (/** @type {Mutant} */ m) => `${m.location.start.line}:${m.location.start.column}-${m.location.end.line}:${m.location.end.column} ${m.mutatorName} ${m.replacement ?? ''}`;
  let files = 0;
  let mutants = 0;
  let changed = 0;
  /** @type {string[]} */
  const differences = [];
  for (const [path, file] of Object.entries(newer)) {
    const before = older[path];
    if (!before) continue;
    if (before.source !== file.source) {
      changed++;
      continue;
    }
    files++;
    const was = new Map(before.mutants.map((m) => [key(m), m.status]));
    for (const m of file.mutants) {
      // Ignored mutants depend on each run's filters (--since vs --mutate), not on the tests.
      const old = was.get(key(m));
      if (m.status === 'Ignored' || old === 'Ignored' || old === undefined) continue;
      mutants++;
      if (old !== m.status) differences.push(`${path} ${key(m)}: ${old} -> ${m.status}`);
    }
  }
  console.log(`identical files ${files} (${changed} changed since), mutants compared ${mutants}, different status ${differences.length}`);
  for (const d of differences) console.log(`  ${d}`);
}

/** @param {unknown} p @returns {p is Position} */
function isPosition(p) {
  return isObject(p) && typeof p.line === 'number' && typeof p.column === 'number';
}

/** @param {unknown} m @returns {m is Mutant} */
function isMutant(m) {
  return (
    isObject(m) &&
    typeof m.status === 'string' &&
    typeof m.mutatorName === 'string' &&
    (m.replacement === undefined || typeof m.replacement === 'string') &&
    isObject(m.location) &&
    isPosition(m.location.start) &&
    isPosition(m.location.end)
  );
}

/**
 * A mutation-testing-elements report's files, checked: each with its source and mutants, each
 * mutant with its status, mutator and location.
 * @param {string} file
 * @returns {Record<string, MutantFile>}
 */
function readReport(file) {
  const raw = parseJson(readFileSync(file, 'utf8'));
  if (!isObject(raw) || !isObject(raw.files)) throw new Error(`${file}: the report has no files`);
  for (const [path, f] of Object.entries(raw.files)) {
    if (!isObject(f) || typeof f.source !== 'string' || !Array.isArray(f.mutants)) throw new Error(`${file}: ${path} has no source or mutants list`);
    /** @type {unknown[]} */
    const mutants = f.mutants;
    const bad = mutants.find((m) => !isMutant(m));
    if (bad !== undefined) throw new Error(`${file}: ${path} has a mutant without status, mutatorName or location: ${JSON.stringify(bad).slice(0, 200)}`);
  }
  return /** @type {Record<string, MutantFile>} */ (raw.files);
}
