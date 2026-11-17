#!/usr/bin/env node
// Summarises a Semgrep JSON report for the C# trial (spec, phase 2): files scanned, the share
// parsed without errors, and each finding with its rule.
//
//   semgrep scan --config p/csharp --metrics=off --json --output report.json <paths>
//   node tools/semgrep-trial.mjs report.json

import { readFileSync } from 'node:fs';
import { errorMessage } from '../runner/exec.mjs';
import { hasArrays, isObject, parseJson } from '../runner/json.mjs';

/**
 * The part of semgrep's JSON output the trial reads: the check's report plus the version.
 * @typedef {import('../runner/checks/semgrep.mjs').SemgrepResult} SemgrepResult
 * @typedef {import('../runner/checks/semgrep.mjs').SemgrepError} SemgrepError
 * @typedef {{ version?: string, results: SemgrepResult[], errors: SemgrepError[], paths?: { scanned?: string[] } }} TrialReport
 */

/** @param {unknown} v */
const optionalString = (v) => v === undefined || typeof v === 'string';

/** @param {unknown} r */
const isResult = (r) =>
  isObject(r) &&
  typeof r.check_id === 'string' &&
  typeof r.path === 'string' &&
  isObject(r.start) &&
  typeof r.start.line === 'number' &&
  (r.extra === undefined || (isObject(r.extra) && optionalString(r.extra.severity) && optionalString(r.extra.message)));

/** @param {unknown} e */
const isError = (e) =>
  isObject(e) &&
  (optionalString(e.type) || (Array.isArray(e.type) && typeof e.type[0] === 'string')) &&
  optionalString(e.path) &&
  optionalString(e.message);

/** @param {unknown} paths */
const isPaths = (paths) =>
  paths === undefined || (isObject(paths) && (paths.scanned === undefined || (Array.isArray(paths.scanned) && paths.scanned.every((p) => typeof p === 'string'))));

/**
 * Semgrep's report, checked: the results and errors lists, each result's id, path and line, and
 * the error fields and scanned paths the summary prints.
 * @param {string} text
 * @returns {TrialReport}
 */
function readReport(text) {
  const raw = parseJson(text);
  if (!hasArrays(raw, ['results', 'errors'])) throw new Error('no results or errors list');
  const result = raw.results.find((r) => !isResult(r));
  if (result !== undefined) throw new Error(`a result without check_id, path or start.line: ${JSON.stringify(result).slice(0, 200)}`);
  const error = raw.errors.find((e) => !isError(e));
  if (error !== undefined) throw new Error(`an error without a readable type, path or message: ${JSON.stringify(error).slice(0, 200)}`);
  if (!optionalString(raw.version) || !isPaths(raw.paths)) throw new Error('version or paths.scanned has the wrong type');
  return /** @type {TrialReport} */ (raw);
}

const file = process.argv[2];
if (!file) {
  console.error('usage: semgrep-trial.mjs <semgrep-report.json>');
  process.exit(2);
}
/** @type {TrialReport} */
let report;
try {
  report = readReport(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`semgrep-trial: ${file} cannot be read: ${errorMessage(e)}`);
  process.exit(2);
}
const scanned = (report.paths?.scanned ?? []).filter((p) => p.endsWith('.cs'));
const kind = (/** @type {SemgrepError} */ e) => (Array.isArray(e.type) ? e.type[0] : e.type);
/** Files with a parse problem: a syntax error, partial parsing, or a lexical error. */
const parseErrors = report.errors.filter((e) => /Syntax|Partial|Lexical|AST/i.test(String(kind(e))));
const badFiles = new Set(parseErrors.map((e) => (e.path ?? '').replaceAll('\\', '/')).filter(Boolean));
for (const e of parseErrors) {
  // PartialParsing comes as ["PartialParsing", locations], each location with its path.
  const locations = Array.isArray(e.type) && Array.isArray(e.type[1]) ? /** @type {unknown[]} */ (e.type[1]) : [];
  for (const s of locations) if (isObject(s) && typeof s.path === 'string' && s.path) badFiles.add(s.path.replaceAll('\\', '/'));
}
const clean = scanned.length - [...badFiles].filter((f) => scanned.some((s) => s.replaceAll('\\', '/') === f)).length;
console.log(`semgrep ${report.version}: ${scanned.length} C# files scanned, ${clean} parsed without errors (${scanned.length ? ((100 * clean) / scanned.length).toFixed(1) : '0'}%)`);
console.log(`errors by type: ${JSON.stringify(Object.fromEntries(Object.entries(Object.groupBy(report.errors, (e) => String(kind(e)))).map(([k, v]) => [k, v?.length])))}`);
console.log(`findings: ${report.results.length}`);
for (const r of report.results) {
  console.log(`  ${r.extra?.severity} ${r.check_id}  ${r.path.replaceAll('\\', '/')}:${r.start.line}  ${(r.extra?.message ?? '').split('\n')[0].slice(0, 140)}`);
}
for (const e of report.errors.slice(0, 15)) console.log(`  error ${kind(e)} ${e.path ?? ''} ${(e.message ?? '').split('\n')[0].slice(0, 160)}`);
