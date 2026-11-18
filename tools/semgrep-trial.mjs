#!/usr/bin/env node
// Summarises a Semgrep JSON report for the C# trial (spec, phase 2): files scanned, the share
// parsed without errors, and each finding with its rule.
//
//   semgrep scan --config p/csharp --metrics=off --json --output report.json <paths>
//   node tools/semgrep-trial.mjs report.json

import { readFileSync } from 'node:fs';
import { errorType, readSemgrepReport } from '../runner/checks/semgrep.mjs';
import { errorMessage } from '../runner/exec.mjs';
import { isObject } from '../runner/json.mjs';

/** @typedef {import('../runner/checks/semgrep.mjs').SemgrepReport} SemgrepReport */

const file = process.argv[2];
if (!file) {
  console.error('usage: semgrep-trial.mjs <semgrep-report.json>');
  process.exit(2);
}
/** @type {SemgrepReport} */
let report;
try {
  report = readSemgrepReport(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`semgrep-trial: ${file} cannot be read: ${errorMessage(e)}`);
  process.exit(2);
}
const scanned = (report.paths?.scanned ?? []).filter((p) => p.endsWith('.cs'));
const kind = errorType;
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
