#!/usr/bin/env node
// Compare the runner's .NET CRAP scores with ReportGenerator's per-class XML reports built from
// the same Cobertura files. Usage:
//   node tools/crap-parity.mjs <repoRoot> <coberturaDir> <reportGeneratorXmlDir> [--json out.json]
// Every method of every covered production file is scored (as if every line changed).
//
// Known naming differences, normalised before matching: ReportGenerator drops non-alphanumerics
// (System.Collections.IEnumerable.GetEnumerator), appends generic parameters (SumT), and names an
// async lambda's MoveNext after its outer method; the runner names it "Method (lambda n_m)".
// ReportGenerator leaves synchronous lambdas out; the runner scores them (listed as extra).

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { displayScore, evaluateCrap, relativeTo } from '../runner/checks/crap.mjs';
import { findProject } from '../runner/checks/dotnet-projects.mjs';

const [repoRoot, coverageDir, rgDir, flag, jsonOut] = process.argv.slice(2);
if (!repoRoot || !coverageDir || !rgDir) {
  console.error('usage: crap-parity.mjs <repoRoot> <coberturaDir> <reportGeneratorXmlDir> [--json out.json]');
  process.exit(2);
}

const reports = readdirSync(coverageDir, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.cobertura.xml'))
  .map((f) => ({ path: join(coverageDir, f), text: readFileSync(join(coverageDir, f), 'utf8') }));

/** @type {Set<string>} */
const files = new Set();
for (const r of reports) {
  for (const m of r.text.matchAll(/filename="([^"]+)"/g)) {
    const rel = relativeTo(repoRoot, m[1]);
    if (rel) files.add(rel);
  }
}
const result = evaluateCrap({
  reports,
  repoRoot,
  changes: Object.fromEntries([...files].map((f) => [f, /** @type {'all'} */ ('all')])),
  projectOf: (f) => findProject(repoRoot, f),
  readSource: (f) => (existsSync(join(repoRoot, f)) ? readFileSync(join(repoRoot, f), 'utf8') : ''),
  limit: 10,
  excludeAssemblies: ['*.Tests'],
});
if (result.status === 'ERROR') {
  console.error(`runner ERROR: ${result.error}`);
  process.exit(1);
}

const rgRows = [];
for (const f of readdirSync(rgDir).filter((x) => x.endsWith('.xml') && x !== 'Summary.xml')) {
  const t = readFileSync(join(rgDir, f), 'utf8');
  // AuditedToolCall&lt;TResult&gt; is ReportGenerator's copy of a generic method's state machine.
  const rgClass = (/<Class>([^<]*)<\/Class>/.exec(t)?.[1] ?? '').replace(/&lt;.*&gt;$/, '');
  const rgFiles = [...t.matchAll(/<File name="([^"]+)"/g)].map((m) => relativeTo(repoRoot, m[1]));
  const element =
    /<Element name="([^"]+)">\s*<CrapScore>([^<]*)<\/CrapScore>\s*<Cyclomaticcomplexity>([^<]*)<\/Cyclomaticcomplexity>\s*<Linecoverage>([^<]*)<\/Linecoverage>/g;
  for (const m of t.matchAll(element)) {
    rgRows.push({ report: f, className: rgClass, files: rgFiles, name: m[1], crap: Number(m[2]), complexity: Number(m[3]), coverage: Number(m[4]) });
  }
}

/** @param {string} s */
const alnum = (s) => s.replace(/[^A-Za-z0-9]/g, '');
/** @param {string} ours @param {string} rgName */
const sameName = (ours, rgName) => {
  const theirs = alnum(rgName);
  const base = alnum(ours.replace(/ \(lambda [\d_]+\)$/, ''));
  return theirs === base || (theirs.startsWith(base) && /^[A-Z][A-Za-z0-9]*$/.test(theirs.slice(base.length)));
};
/** @param {number} x */
const pct = (x) => Math.round(x * 10000) / 100;

const matched = [];
const differing = [];
const unmatched = [];
const used = new Set();
for (const row of rgRows) {
  // Same class first; ReportGenerator renames generic and nested classes, so fall back to the file.
  const inFile = result.methods.filter((m) => row.files.includes(m.file) && sameName(m.method, row.name));
  const sameClass = inFile.filter((m) => m.className === row.className);
  const candidates = [...sameClass, ...inFile.filter((m) => !sameClass.includes(m))];
  const same = (/** @type {typeof candidates[number]} */ m) =>
    m.complexity === row.complexity && Math.abs(pct(m.coverage) - row.coverage) < 0.011 && Math.round(m.crap) === row.crap;
  // An unused method first; ReportGenerator repeats a generic class's methods under a copy of it.
  const exact = candidates.find((m) => !used.has(m) && same(m)) ?? candidates.find(same);
  if (exact) {
    used.add(exact);
    matched.push({ row, ours: exact });
  } else if (candidates.length > 0) {
    differing.push({ row, ours: candidates });
  } else {
    unmatched.push(row);
  }
}
const extra = result.methods.filter((m) => !used.has(m));

console.log(`ReportGenerator methods: ${rgRows.length} (incl. duplicates of generic classes)`);
console.log(`runner methods:          ${result.methods.length}`);
console.log(`identical (complexity, line coverage to 0.01%, rounded CRAP): ${matched.length}`);
console.log(`same method, different numbers: ${differing.length}`);
for (const d of differing) {
  console.log(`  ${d.row.report} ${d.row.name}: RG c=${d.row.complexity} cov=${d.row.coverage} crap=${d.row.crap}; runner ${d.ours.map((m) => `c=${m.complexity} cov=${pct(m.coverage)} crap=${displayScore(m.crap)}`).join(' | ')}`);
}
console.log(`ReportGenerator methods the runner has not: ${unmatched.length}`);
for (const u of unmatched) console.log(`  ${u.report} ${u.name} crap=${u.crap}`);
const extraKinds = extra.filter((m) => !/ \(lambda /.test(m.method));
console.log(`runner methods ReportGenerator has not: ${extra.length} (${extra.length - extraKinds.length} synchronous lambdas)`);
for (const m of extraKinds) console.log(`  ${m.file} ${m.className}.${m.method} crap=${displayScore(m.crap)}`);
const over = result.methods.filter((m) => m.crap >= 10).sort((a, b) => b.crap - a.crap);
console.log(`runner methods at or above CRAP 10: ${over.length}`);
for (const m of over) console.log(`  ${displayScore(m.crap)}  ${m.className}.${m.method}  (${m.file}:${m.startLine})`);
const lambdasOver = extra.filter((m) => m.crap >= 10);
if (lambdasOver.length) console.log(`  of which ReportGenerator does not report: ${lambdasOver.map((m) => m.method).join(', ')}`);

if (flag === '--json' && jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ matched: matched.length, differing, unmatched, extra, over }, null, 2));
}
