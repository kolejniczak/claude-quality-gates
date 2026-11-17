#!/usr/bin/env node
// Summarises a Semgrep JSON report for the C# trial (spec, phase 2): files scanned, the share
// parsed without errors, and each finding with its rule.
//
//   semgrep scan --config p/csharp --metrics=off --json --output report.json <paths>
//   node tools/semgrep-trial.mjs report.json

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: semgrep-trial.mjs <semgrep-report.json>');
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, 'utf8'));
const scanned = (report.paths?.scanned ?? []).filter((/** @type {string} */ p) => p.endsWith('.cs'));
const kind = (/** @type {any} */ e) => (Array.isArray(e.type) ? e.type[0] : e.type);
/** Files with a parse problem: a syntax error, partial parsing, or a lexical error. */
const parseErrors = report.errors.filter((/** @type {any} */ e) => /Syntax|Partial|Lexical|AST/i.test(String(kind(e))));
const badFiles = new Set(parseErrors.map((/** @type {any} */ e) => String(e.path ?? '').replaceAll('\\', '/')).filter(Boolean));
for (const e of parseErrors) {
  for (const s of Array.isArray(e.type) ? (e.type[1] ?? []) : []) if (s?.path) badFiles.add(String(s.path).replaceAll('\\', '/'));
}
const clean = scanned.length - [...badFiles].filter((f) => scanned.some((/** @type {string} */ s) => s.replaceAll('\\', '/') === f)).length;
console.log(`semgrep ${report.version}: ${scanned.length} C# files scanned, ${clean} parsed without errors (${scanned.length ? ((100 * clean) / scanned.length).toFixed(1) : '0'}%)`);
console.log(`errors by type: ${JSON.stringify(Object.fromEntries(Object.entries(Object.groupBy(report.errors, (/** @type {any} */ e) => String(kind(e)))).map(([k, v]) => [k, v?.length])))}`);
console.log(`findings: ${report.results.length}`);
for (const r of report.results) {
  console.log(`  ${r.extra?.severity} ${r.check_id}  ${String(r.path).replaceAll('\\', '/')}:${r.start?.line}  ${String(r.extra?.message ?? '').split('\n')[0].slice(0, 140)}`);
}
for (const e of report.errors.slice(0, 15)) console.log(`  error ${kind(e)} ${e.path ?? ''} ${String(e.message ?? '').split('\n')[0].slice(0, 160)}`);
