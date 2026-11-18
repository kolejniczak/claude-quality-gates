import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { crapScore, displayNames, evaluateCrap } from '../runner/checks/crap.mjs';
import { matching } from './support/match.mjs';

const ROOT = 'C:\\repo';
/** @param {string} name */
const fixture = (name) =>
  readFileSync(new URL(`./fixtures/crap/${name}`, import.meta.url), 'utf8').replaceAll('{ROOT}', ROOT);

const CALC = 'src/Demo.Core/Calc.cs';
const PROJECTS = /** @type {Record<string, {dir: string, name: string}>} */ ({
  'src/Demo.Core': { dir: 'src/Demo.Core', name: 'Demo.Core' },
  'src/Demo.Http': { dir: 'src/Demo.Http', name: 'Demo.Http' },
  'tests/Demo.Core.Tests': { dir: 'tests/Demo.Core.Tests', name: 'Demo.Core.Tests' },
});
/** @param {string} file */
const projectOf = (file) => PROJECTS[file.split('/').slice(0, 2).join('/')] ?? null;

/**
 * Source text with the given lines (1-based) set; the rest blank.
 * @param {Record<number, string>} lines
 */
function source(lines) {
  const out = Array.from({ length: 80 }, () => '');
  for (const [n, text] of Object.entries(lines)) out[Number(n) - 1] = text;
  return out.join('\n');
}

/** @param {Partial<Parameters<typeof evaluateCrap>[0]>} overrides */
function run(overrides = {}) {
  return evaluateCrap({
    reports: [{ path: 'core.cobertura.xml', text: fixture('core.cobertura.xml') }],
    repoRoot: ROOT,
    changes: { [CALC]: 'all' },
    projectOf,
    readSource: () => source({}),
    limit: 10,
    excludeAssemblies: ['*.Tests'],
    ...overrides,
  });
}

/** @param {ReturnType<typeof run>} result @param {string} method */
const scored = (result, method) => result.methods.find((m) => m.method === method);

describe('crapScore', () => {
  test('is c^2 * (1 - cov)^3 + c', () => {
    expect(crapScore(4, 0.5)).toBe(6);
    expect(crapScore(5, 0)).toBe(30);
    expect(crapScore(1, 1)).toBe(1);
  });
});

describe('evaluateCrap: hand-calculated scores', () => {
  test('scores each method from its own complexity and line hits', () => {
    const result = run();
    expect(scored(result, 'ctor')).toMatchObject({ complexity: 1, coverage: 1, crap: 1, startLine: 5, endLine: 7 });
    expect(scored(result, 'Half')).toMatchObject({ complexity: 4, coverage: 0.5, crap: 6 });
    expect(scored(result, 'Untested')).toMatchObject({ complexity: 5, coverage: 0, crap: 30 });
  });

  test('names an async state machine MoveNext after its method, on the outer class', () => {
    const runAsync = scored(run(), 'RunAsync');
    expect(runAsync).toMatchObject({ className: 'Demo.Core.Calc', complexity: 12, startLine: 40, endLine: 65 });
    expect(runAsync?.crap).toBeCloseTo(12.008193, 6);
  });

  test('names a local function by its own name', () => {
    expect(scored(run(), 'Recorded')).toMatchObject({ className: 'Demo.Core.Calc', crap: 1 });
  });

  test('scores a lambda as an entry of its own, named after its method', () => {
    expect(scored(run(), 'Half (lambda 2_0)')).toMatchObject({ complexity: 3, coverage: 0.5, crap: 4.125 });
  });

  test('leaves out generated files and test assemblies', () => {
    const names = run({ changes: { [CALC]: 'all', 'src/Demo.Core/obj/Regex.g.cs': 'all' } }).methods.map(
      (m) => m.method,
    );
    expect(names).not.toContain('Match');
    expect(names).not.toContain('Helper');
  });

  test('merges line hits across reports before scoring', () => {
    const result = run({
      reports: [
        { path: 'core.cobertura.xml', text: fixture('core.cobertura.xml') },
        { path: 'http.cobertura.xml', text: fixture('http.cobertura.xml') },
      ],
    });
    expect(scored(result, 'Half')).toMatchObject({ coverage: 1, crap: 4 });
  });
});

describe('evaluateCrap: verdict', () => {
  test('fails a changed method at or above the limit', () => {
    const result = run();
    expect(result.status).toBe('FAIL');
    expect(result.findings.map((f) => f.method).sort()).toEqual(['RunAsync', 'Untested']);
    expect(result.findings.find((f) => f.method === 'Untested')).toMatchObject({
      file: CALC,
      line: 20,
      crap: 30,
      ceiling: 10,
    });
  });

  test('scores only methods that overlap changed lines', () => {
    const result = run({ changes: { [CALC]: [11] } });
    expect(result.methods.map((m) => m.method)).toEqual(['Half']);
    expect(result.status).toBe('PASS');
  });

  test('a score exactly at the limit fails: the limit is the first failing score', () => {
    // complexity 10, fully covered: CRAP = 10
    const report = coberturaWith({ name: 'Ten', complexity: 10, hits: [1, 1] });
    expect(run({ reports: [report] }).status).toBe('FAIL');
  });

  test('is SKIP, not PASS, when no changed line falls in a scored method', () => {
    const result = run({ changes: { [CALC]: [30] } });
    expect(result.status).toBe('SKIP');
    expect(result.skipReason).toMatch(/no changed method/i);
  });

  test('is SKIP when no production C# file changed', () => {
    const result = run({ changes: { 'tests/Demo.Core.Tests/CalcTests.cs': 'all' } });
    expect(result.status).toBe('SKIP');
  });

  test('is ERROR when a changed project is missing from coverage', () => {
    const result = run({ changes: { [CALC]: [11], 'src/Demo.Http/Endpoint.cs': [3] } });
    expect(result.status).toBe('ERROR');
    expect(result.error).toMatch(/Demo\.Http.*missing from coverage/);
  });

  test('is ERROR when a changed C# file belongs to no project', () => {
    const result = run({ changes: { 'loose/Thing.cs': [1] } });
    expect(result.status).toBe('ERROR');
    expect(result.error).toMatch(/loose\/Thing\.cs/);
  });

  test('is ERROR when there is no coverage report', () => {
    expect(run({ reports: [] })).toMatchObject({ status: 'ERROR', error: matching(/no coverage report/i) });
  });

  test('is ERROR when a report cannot be read', () => {
    const result = run({ reports: [{ path: 'broken.xml', text: '<coverage><packages>' }] });
    expect(result.status).toBe('ERROR');
    expect(result.error).toMatch(/broken\.xml/);
  });
});

describe('evaluateCrap: crap-allow markers', () => {
  test('a marker above a method raises its ceiling', () => {
    const readSource = () => source({ 19: '    // crap-allow: 31 — parser switch; splitting it hides the grammar' });
    const result = run({ changes: { [CALC]: [21] }, readSource });
    expect(result.status).toBe('PASS');
    expect(scored(result, 'Untested')).toMatchObject({ ceiling: 31 });
    expect(result.markers).toEqual([
      { file: CALC, line: 19, ceiling: 31, reason: 'parser switch; splitting it hides the grammar', method: 'Untested' },
    ]);
  });

  test('the ceiling is compared with the unrounded score: RunAsync 12.008 breaks crap-allow: 12', () => {
    const readSource = () => source({ 38: '    // crap-allow: 12 — compiler-generated branches of the await' });
    const result = run({ changes: { [CALC]: [45] }, readSource });
    expect(result.status).toBe('FAIL');
    expect(result.findings[0]).toMatchObject({ method: 'RunAsync', ceiling: 12 });
    expect(result.findings[0].message).toContain('12.01');
  });

  test('crap-allow: 12.01 admits RunAsync at 12.008: a ceiling is the highest allowed score', () => {
    const readSource = () => source({ 38: '    // crap-allow: 12.01 — compiler-generated branches of the await' });
    expect(run({ changes: { [CALC]: [45] }, readSource }).status).toBe('PASS');
  });

  test('a marker without a reason fails the gate', () => {
    const readSource = () => source({ 19: '    // crap-allow: 31' });
    const result = run({ changes: { [CALC]: [21] }, readSource });
    expect(result.status).toBe('FAIL');
    expect(result.findings[0].message).toMatch(/reason/);
  });

  test('lists markers of changed files even when their method is out of scope', () => {
    const readSource = () => source({ 19: '    // crap-allow: 31 — parser switch' });
    const result = run({ changes: { [CALC]: [11] }, readSource });
    expect(result.markers).toHaveLength(1);
  });
});

/**
 * One-method Cobertura report on Calc.cs, lines from 10.
 * @param {{ name: string, complexity: number, hits: number[] }} m
 */
function coberturaWith(m) {
  const lines = m.hits.map((h, i) => `<line number="${10 + i}" hits="${h}" branch="False" />`).join('');
  return {
    path: 'one.cobertura.xml',
    text: `<coverage><packages><package name="Demo.Core"><classes>
      <class name="Demo.Core.Calc" filename="${ROOT}\\src\\Demo.Core\\Calc.cs"><methods>
        <method name="${m.name}" signature="()" complexity="${m.complexity}"><lines>${lines}</lines></method>
      </methods></class></classes></package></packages></coverage>`,
  };
}

describe('displayNames', () => {
  test.each([
    ['Ns.Program', '<Main>$', 'Ns.Program', 'Main'],
    ['Ns.Program', '<<Main>$>b__0_1', 'Ns.Program', 'Main (lambda 0_1)'],
    ['Ns.Ext.<>c.<<ConfigureLeg>b__7_1>d', 'MoveNext', 'Ns.Ext', 'ConfigureLeg (lambda 7_1)'],
    ['Ns.Calc.<>c__DisplayClass4_0', '<RunAsync>b__1', 'Ns.Calc', 'RunAsync (lambda 1)'],
    ['Ns.Calc.<Items>d__3', 'MoveNext', 'Ns.Calc', 'Items'],
  ])('%s::%s is %s.%s', (rawClass, rawMethod, className, method) => {
    expect(displayNames(rawClass, rawMethod)).toEqual({ className, method });
  });
});
