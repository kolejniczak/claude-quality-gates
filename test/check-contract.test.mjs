// The contract: no check hand-rolls the tool step. Every check that runs a tool runs it through
// runner/tool-step.mjs, which resolves it, runs it, quotes its output, reads its report and puts
// the tool's version on the outcome. This scans runner/checks/ (subfolders included) for the old
// protocol's pieces. runner/mutation/ is out of its scope: it runs no tool, it judges the report.
// Reading `run.exitCode` after `step.exec` without an exit-code table is allowed: a check whose
// verdict is its exit code read against its output (codescene, stryker-net, tsc, dotnet-tests,
// vitest, prettier) reads it itself.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { contractBreaches, moduleSources, unexempted } from './support/check-contract.mjs';

const CHECKS = fileURLToPath(new URL('../runner/checks/', import.meta.url));

/** Every module under runner/checks/, by its path there. */
const checkSources = () => moduleSources(CHECKS);

/**
 * The breaches a check may keep, each named with the code it is, where it is and why. Each one
 * covers one breach: a copy, or the same code somewhere else, still fails.
 * @type {import('./support/check-contract.mjs').Exemption[]}
 */
const EXEMPTIONS = [
  {
    file: 'osv-scanner.mjs',
    within: 'run',
    text: "'status' in audit",
    reason: 'the config audit\'s own union: the audit runs before the tool is resolved, so its ERROR has no toolVersion',
  },
  {
    file: 'codescene.mjs',
    within: 'record',
    text: "'error' in s",
    reason: "the tally's per-file FileScore union: a review error is collected with the other files, not an outcome (its 'notReviewed' in s is not an Outcome field)",
  },
  { file: 'codescene.mjs', within: 'waive', text: 'tail(hashed.stderr)', reason: 'quotes git hash-object, not a tool run' },
  {
    file: 'dotnet-tests.mjs',
    within: 'resolveDotnet',
    text: "ctx.exec(command, ['--version'])",
    reason: 'dotnet is not a pinned tool: its resolver asks its version before the tool step has the tool',
  },
  { file: 'ts-crap-check.mjs', within: 'scoreChanged', text: "'outcome' in upstream", reason: "runs no tool: the coverage handoff's union (coverage.mjs)" },
  { file: 'ts-crap-check.mjs', within: 'scoreChanged', text: "'error' in scored", reason: "runs no tool: scoreTsCrap's union" },
  { file: 'crap-check.mjs', within: 'crapOutcome', text: "'outcome' in upstream", reason: "runs no tool: the coverage handoff's union (coverage.mjs)" },
];

describe('no check hand-rolls the tool step', () => {
  test('no module under runner/checks/ breaches the contract, except the named exemptions, each of which is still there', () => {
    expect(unexempted(checkSources(), EXEMPTIONS)).toEqual({ breaches: [], stale: [] });
  });

  test.each([
    ['a base spread', 'function f(base) { return { ...base, status: "PASS" }; }', 'a base spread', '...base'],
    ['a tail call', 'function f(run) { return tail(run.stderr); }', 'a tail( call', 'tail(run.stderr)'],
    ['a try around a report read', 'function f(step) { try { return step.readReport(d); } catch { return null; } }', 'a try around a report read', 'step.readReport(d)'],
    ['a value-or-Outcome test', "function f(run) { return 'status' in run ? run : null; }", 'a value-or-Outcome union', "'status' in run"],
    ['ctx.exec called in a check', "async function f(ctx) { return ctx.exec(['x'], []); }", 'exec taken from the context', "ctx.exec(['x'], [])"],
  ])('finds %s', (_name, source, pattern, text) => {
    expect(contractBreaches('planted.mjs', source)).toEqual([{ file: 'planted.mjs', within: 'f', pattern, text }]);
  });

  const EXEC = 'exec taken from the context';
  const TAIL = 'a tail( call';
  const UNION = 'a value-or-Outcome union';
  // Each planted breach is in `f`, unless `within` names a check's run.
  test.each([
    { name: 'exec destructured from the context', source: 'async function f(ctx) { const { exec } = ctx; return exec([], []); }', pattern: EXEC, text: 'exec' },
    { name: 'exec destructured and renamed', source: 'async function f(ctx) { const { exec: run } = ctx; return run([], []); }', pattern: EXEC, text: 'exec: run' },
    { name: "exec destructured in a check's run parameter", source: 'const check = { async run({ exec }) { return exec([], []); } };', pattern: EXEC, within: 'run', text: 'exec' },
    { name: 'exec aliased from the context', source: 'async function f(ctx) { const e = ctx.exec; return e([], []); }', pattern: EXEC, text: 'ctx.exec' },
    { name: 'exec read by element access', source: "async function f(ctx) { return ctx['exec']([], []); }", pattern: EXEC, text: "ctx['exec']([], [])" },
    { name: "exec on a check's run parameter not named ctx", source: 'const check = { run: async (context) => context.exec([], []) };', pattern: EXEC, within: 'run', text: 'context.exec([], [])' },
    { name: 'exec on a parameter typed CheckContext', source: '/** @param {CheckContext} c */\nasync function f(c) { return c.exec([], []); }', pattern: EXEC, text: 'c.exec([], [])' },
    { name: 'tail imported under another name', source: "import { tail as cut } from '../exec.mjs';\nfunction f(run) { return cut(run.stderr); }", pattern: TAIL, text: 'cut(run.stderr)' },
    { name: 'tail called on a namespace', source: "import * as exec from '../exec.mjs';\nfunction f(run) { return exec.tail(run.stderr); }", pattern: TAIL, text: 'exec.tail(run.stderr)' },
    { name: 'tail called by element access', source: "function f(tools, run) { return tools['tail'](run.stderr); }", pattern: TAIL, text: "tools['tail'](run.stderr)" },
    { name: 'an in test whose key is a template literal', source: 'function f(run) { return `status` in run; }', pattern: UNION, text: '`status` in run' },
    { name: 'an in test whose key is a constant naming an Outcome field', source: "const KEY = 'error';\nfunction f(run) { return KEY in run; }", pattern: UNION, text: 'KEY in run' },
    { name: 'an in test whose key is a local constant', source: 'function f(run) { const key = `skipReason`; return key in run; }', pattern: UNION, text: 'key in run' },
  ])('finds $name', ({ source, pattern, within = 'f', text }) => {
    expect(contractBreaches('planted.mjs', source)).toEqual([{ file: 'planted.mjs', within, pattern, text }]);
  });

  test('allows reading the exit code after step.exec without a table, and an `in` test of another field', () => {
    const source = "async function f(step, manifest) { const run = await step.exec([]); return run.exitCode === 0 && 'prettier' in manifest; }";
    expect(contractBreaches('planted.mjs', source)).toEqual([]);
  });

  test("allows exec that is not the context's: the step's, a regex's, a wrapper's; and a constant naming another field", () => {
    const source = `const LINE = /^x$/;
const KEY = 'prettier';
async function f(step, cs, manifest, text) {
  const { exec } = step;
  await exec([]);
  await cs.exec([]);
  return [LINE.exec(text), /y/.exec(text), KEY in manifest];
}`;
    expect(contractBreaches('planted.mjs', source)).toEqual([]);
  });

  test('reads the modules in subfolders too, by their path, and nothing but modules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-contract-'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'a.mjs'), 'a');
    writeFileSync(join(dir, 'sub', 'b.mjs'), 'b');
    writeFileSync(join(dir, 'notes.md'), 'c');
    expect(moduleSources(dir)).toEqual({ 'a.mjs': 'a', 'sub/b.mjs': 'b' });
  });

  test('an exemption covers its own breach only: a copy of it, or the same code in another function, fails', () => {
    const sources = checkSources();
    const exempted = "if ('status' in audit) return audit;";
    const copied = { ...sources, 'osv-scanner.mjs': sources['osv-scanner.mjs'].replace(exempted, `${exempted}\n    ${exempted}`) };
    const elsewhere = { ...sources, 'semgrep.mjs': `${sources['semgrep.mjs']}\nfunction run(audit) { return 'status' in audit; }\n` };
    const breach = { file: 'osv-scanner.mjs', within: 'run', pattern: 'a value-or-Outcome union', text: "'status' in audit" };
    expect(unexempted(copied, EXEMPTIONS)).toEqual({ breaches: [breach], stale: [] });
    expect(unexempted(elsewhere, EXEMPTIONS)).toEqual({ breaches: [{ ...breach, file: 'semgrep.mjs' }], stale: [] });
  });

  test('an exemption whose code is gone is stale, and fails', () => {
    const sources = checkSources();
    const fixed = { ...sources, 'crap-check.mjs': sources['crap-check.mjs'].replace("if ('outcome' in upstream) return upstream.outcome;", '') };
    expect(unexempted(fixed, EXEMPTIONS).stale).toEqual([EXEMPTIONS.find((e) => e.file === 'crap-check.mjs')]);
  });
});
