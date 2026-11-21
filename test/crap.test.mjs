import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { crapScore, evaluateCrap } from '../runner/checks/crap.mjs';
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

  // Characterisation tests: what is in scope, and the reasons and errors that report it.
  test.each([
    ['a file of an excluded assembly', { 'tests/Demo.Core.Tests/CalcTests.cs': 'all' }, 'no changed production C# file in scope'],
    ['a non-C# file and a generated file', { 'README.md': 'all', 'src/Demo.Core/obj/Regex.g.cs': 'all' }, 'no changed production C# file in scope'],
    ['a changed file with no changed method', { [CALC]: [30] }, 'no changed method in 1 changed C# file(s)'],
  ])('the SKIP reason for %s', (_, changes, skipReason) => {
    expect(run({ changes: /** @type {Record<string, import('../runner/checks/crap.mjs').FileChange>} */ (changes) })).toMatchObject({
      status: 'SKIP',
      skipReason,
    });
  });

  test('lists every scope problem in file order and reads no source', () => {
    /** @type {string[]} */
    const read = [];
    const readSource = (/** @type {string} */ file) => (read.push(file), source({}));
    const result = run({ changes: { 'z/B.cs': [1], 'a/A.cs': [1] }, readSource });
    expect(result).toMatchObject({
      status: 'ERROR',
      error: 'a/A.cs belongs to no project (no .csproj above it); z/B.cs belongs to no project (no .csproj above it)',
    });
    expect(read).toEqual([]);
  });

  test('leaves out the methods of an excluded assembly in a scored file', () => {
    const file = `${ROOT}\\src\\Demo.Core\\Calc.cs`;
    /** @param {string} pkg @param {string} name @param {number} line */
    const pkgXml = (pkg, name, line) =>
      `<package name="${pkg}"><classes><class name="Demo.Core.Calc" filename="${file}"><methods>` +
      `<method name="${name}" signature="()" complexity="1"><lines><line number="${line}" hits="1" /></lines></method>` +
      `</methods></class></classes></package>`;
    const text = `<coverage><packages>${pkgXml('Demo.Core', 'Half', 10)}${pkgXml('Demo.Core.Tests', 'Shim', 30)}</packages></coverage>`;
    const result = run({ reports: [{ path: 'r.cobertura.xml', text }] });
    expect(result.methods.map((m) => m.method)).toEqual(['Half']);
  });

  test('is ERROR when a changed project is missing from coverage', () => {
    const result = run({ changes: { [CALC]: [11], 'src/Demo.Http/Endpoint.cs': [3] } });
    expect(result.status).toBe('ERROR');
    expect(result.error).toMatch(/Demo\.Http.*missing from coverage/);
  });

  // Characterisation test: an ERROR from scoping still carries what the in-scope files scored.
  test('a scope ERROR keeps the methods, findings and markers of the files in scope', () => {
    /** @type {string[]} */
    const read = [];
    const readSource = (/** @type {string} */ file) => {
      read.push(file);
      return source({ 19: '    // crap-allow: 31' });
    };
    const result = run({ changes: { [CALC]: 'all', 'src/Demo.Http/Endpoint.cs': [3] }, readSource });
    expect(result).toMatchObject({
      status: 'ERROR',
      error: 'project Demo.Http (src/Demo.Http) is changed but missing from coverage',
    });
    expect(read).toEqual([CALC]);
    expect(result.methods.map((m) => [m.method, m.startLine])).toEqual([
      ['ctor', 5],
      ['Half', 10],
      ['Half (lambda 2_0)', 15],
      ['Untested', 20],
      ['RunAsync', 40],
      ['Recorded', 70],
    ]);
    expect(result.markers).toEqual([
      {
        file: CALC,
        line: 19,
        ceiling: 31,
        reason: '',
        method: 'Untested',
        problem: 'crap-allow marker gives no reason: use // crap-allow: <score> — <reason>',
      },
    ]);
    expect(result.findings.map((f) => [f.line, f.method, f.message])).toEqual([
      [19, 'Untested', 'crap-allow marker gives no reason: use // crap-allow: <score> — <reason>'],
      [20, 'Untested', 'CRAP 30.00 reaches the limit 10 (complexity 5, coverage 0%)'],
      [40, 'RunAsync', 'CRAP 12.01 reaches the limit 10 (complexity 12, coverage 96.15%)'],
    ]);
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

  // Characterisation tests: each marker problem, and how a marker's ceiling shows in a breach.
  test('a marker without a score fails the gate, keeping its text as the reason', () => {
    const readSource = () => source({ 19: '    // crap-allow: because ' });
    const result = run({ changes: { [CALC]: [21] }, readSource });
    const problem = 'crap-allow marker has no score: use // crap-allow: <score> — <reason>';
    expect(result.status).toBe('FAIL');
    expect(result.markers).toEqual([{ file: CALC, line: 19, ceiling: null, reason: 'because', method: 'Untested', problem }]);
    expect(result.findings[0]).toEqual({ file: CALC, line: 19, method: 'Untested', message: problem });
  });

  test('a marker after the last scored method fails the gate, naming no method', () => {
    const readSource = () => source({ 79: '// crap-allow: 50 — nothing follows' });
    const result = run({ changes: { [CALC]: [11] }, readSource });
    const problem = 'crap-allow marker is not followed by any scored method';
    expect(result.status).toBe('FAIL');
    expect(result.markers).toEqual([{ file: CALC, line: 79, ceiling: 50, reason: 'nothing follows', method: null, problem }]);
    expect(result.findings).toEqual([{ file: CALC, line: 79, method: '?', message: problem }]);
  });

  test('a method over its crap-allow ceiling is reported against the ceiling, not the limit', () => {
    const readSource = () => source({ 38: '    // crap-allow: 12 — compiler-generated branches  ' });
    const result = run({ changes: { [CALC]: [45] }, readSource });
    expect(result.markers[0].reason).toBe('compiler-generated branches');
    expect(scored(result, 'RunAsync')).toMatchObject({ ceiling: 12, allowed: true });
    expect(result.findings.map((f) => f.message)).toEqual([
      'CRAP 12.01 exceeds its crap-allow ceiling 12 (complexity 12, coverage 96.15%)',
    ]);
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

/**
 * @typedef {[number | string, number | string]} LineSpec  A <line>'s number and hits.
 * @typedef {{ name: string, signature?: string, complexity?: number, lines?: LineSpec[] }} MethodSpec
 *   An omitted complexity or lines leaves the attribute or element out.
 * @typedef {{ name?: string, filename?: string, methods: MethodSpec[] }} ClassSpec  name defaults to
 *   Demo.Core.Calc and filename to Calc.cs in the repo; names are written as XML text (escaped).
 */

/** `text` as an XML attribute value. @param {string} text */
const xmlText = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * A Demo.Core Cobertura report with the given classes.
 * @param {string} path
 * @param {ClassSpec[]} classes
 */
function cobertura(path, classes) {
  /** @param {MethodSpec} m */
  const method = (m) => {
    const complexity = m.complexity === undefined ? '' : ` complexity="${m.complexity}"`;
    const lines = m.lines?.map(([n, h]) => `<line number="${n}" hits="${h}" branch="False" />`).join('');
    const body = lines === undefined ? '' : `<lines>${lines}</lines>`;
    return `<method name="${xmlText(m.name)}" signature="${m.signature ?? '()'}"${complexity}>${body}</method>`;
  };
  const classXml = classes.map(
    (c) =>
      `<class name="${xmlText(c.name ?? 'Demo.Core.Calc')}" filename="${c.filename ?? `${ROOT}\\src\\Demo.Core\\Calc.cs`}"><methods>${c.methods.map(method).join('')}</methods></class>`,
  );
  return {
    path,
    text: `<coverage><packages><package name="Demo.Core"><classes>${classXml.join('')}</classes></package></packages></coverage>`,
  };
}

// Characterisation tests: they record how reports are merged today, so a restructuring of the
// merge cannot change a rule or reword an error unnoticed.
describe('evaluateCrap: merging reports', () => {
  const BAD = 'bad.cobertura.xml';
  /** @param {MethodSpec[]} methods */
  const onCalc = (methods) => [{ methods }];

  test('is ERROR, naming the report and the root it found, when the root is not <coverage>', () => {
    const result = run({ reports: [{ path: BAD, text: '<report><packages /></report>' }] });
    expect(result).toMatchObject({ status: 'ERROR', error: 'Coverage report bad.cobertura.xml is not Cobertura (root <report>)' });
  });

  test('is ERROR, naming the report and the method, when a method has no complexity', () => {
    const result = run({ reports: [cobertura(BAD, onCalc([{ name: 'Half', lines: [[10, 1]] }]))] });
    expect(result).toMatchObject({ status: 'ERROR', error: 'Coverage report bad.cobertura.xml: method Half has no complexity' });
  });

  test.each([
    ['number is not an integer', /** @type {LineSpec} */ (['10.5', 1])],
    ['hits is not a number', /** @type {LineSpec} */ ([10, 'x'])],
  ])('is ERROR, naming the report and the method, when a <line> %s', (_, line) => {
    const result = run({ reports: [cobertura(BAD, onCalc([{ name: 'Half', complexity: 2, lines: [line] }]))] });
    expect(result).toMatchObject({ status: 'ERROR', error: 'Coverage report bad.cobertura.xml: bad <line> in Half' });
  });

  test.each([
    ['first', [4, 2]],
    ['last', [2, 4]],
  ])('takes the highest complexity of a method seen in several reports (highest %s)', (_, complexities) => {
    const reports = complexities.map((complexity, i) =>
      cobertura(`r${i}.cobertura.xml`, onCalc([{ name: 'Half', complexity, lines: [[10, 1]] }])),
    );
    expect(run({ reports }).methods).toEqual([expect.objectContaining({ method: 'Half', complexity: 4 })]);
  });

  test('drops a class outside the repo root before reading its methods', () => {
    // The outside class's method has no complexity: it would be ERROR if the class were read.
    const report = cobertura('r.cobertura.xml', [
      { filename: 'D:\\elsewhere\\src\\Demo.Core\\Calc.cs', methods: [{ name: 'Outside', lines: [[10, 1]] }] },
      { methods: [{ name: 'Inside', complexity: 1, lines: [[20, 1]] }] },
    ]);
    const result = run({ reports: [report] });
    expect(result.status).toBe('PASS');
    expect(result.methods.map((m) => m.method)).toEqual(['Inside']);
  });

  test.each([
    ['an empty <lines>', []],
    ['no <lines>', undefined],
  ])('drops a method with %s: it has nothing to score', (_, lines) => {
    // Calc.cs keeps Demo.Core covered, so the changed Empty.cs is scored and holds no method.
    const report = cobertura('r.cobertura.xml', [
      { methods: [{ name: 'Half', complexity: 1, lines: [[10, 1]] }] },
      { filename: `${ROOT}\\src\\Demo.Core\\Empty.cs`, methods: [{ name: 'Nothing', complexity: 1, lines }] },
    ]);
    const result = run({ reports: [report], changes: { 'src/Demo.Core/Empty.cs': 'all' } });
    expect(result).toMatchObject({ status: 'SKIP', skipReason: 'no changed method in 1 changed C# file(s)', methods: [] });
  });

  test('a covered file that belongs to no project does not stop the scoring', () => {
    const report = cobertura('r.cobertura.xml', [
      { filename: `${ROOT}\\loose\\Thing.cs`, methods: [{ name: 'Loose', complexity: 1, lines: [[1, 1]] }] },
      { methods: [{ name: 'Half', complexity: 1, lines: [[10, 1]] }] },
    ]);
    expect(run({ reports: [report] })).toMatchObject({ status: 'PASS', methods: [expect.objectContaining({ method: 'Half' })] });
  });

  test('scores overloads, same name with different signatures, as separate methods', () => {
    const report = cobertura('r.cobertura.xml', onCalc([
      { name: 'Half', signature: '(int)', complexity: 1, lines: [[10, 1]] },
      { name: 'Half', signature: '(double)', complexity: 3, lines: [[20, 1]] },
    ]));
    expect(run({ reports: [report] }).methods.map((m) => [m.signature, m.complexity])).toEqual([
      ['(int)', 1],
      ['(double)', 3],
    ]);
  });

  test.each([
    ['in one report', [['Beta', 'Alpha']]],
    ['across reports, by first appearance', [['Beta'], ['Alpha']]],
  ])('keeps methods on the same start line in merge order %s', (_, reports) => {
    const result = run({
      reports: reports.map((names, i) =>
        cobertura(`r${i}.cobertura.xml`, onCalc(names.map((name) => ({ name, complexity: 1, lines: [[10, 1]] })))),
      ),
    });
    expect(result.methods.map((m) => m.method)).toEqual(['Beta', 'Alpha']);
  });
});

describe('evaluateCrap: compiler names become source names', () => {
  /**
   * The class and method names a scored method gets from its raw Cobertura names.
   * @param {string} rawClass @param {string} rawMethod
   */
  function displayed(rawClass, rawMethod) {
    const report = cobertura('names.cobertura.xml', [{ name: rawClass, methods: [{ name: rawMethod, complexity: 1, lines: [[10, 1]] }] }]);
    return run({ reports: [report] }).methods.map((m) => ({ className: m.className, method: m.method }));
  }

  test.each([
    ['Ns.Program', '<Main>$', 'Ns.Program', 'Main'],
    ['Ns.Program', '<<Main>$>b__0_1', 'Ns.Program', 'Main (lambda 0_1)'],
    ['Ns.Ext.<>c.<<ConfigureLeg>b__7_1>d', 'MoveNext', 'Ns.Ext', 'ConfigureLeg (lambda 7_1)'],
    ['Ns.Calc.<>c__DisplayClass4_0', '<RunAsync>b__1', 'Ns.Calc', 'RunAsync (lambda 1)'],
    ['Ns.Calc.<Items>d__3', 'MoveNext', 'Ns.Calc', 'Items'],
  ])('%s::%s is %s.%s', (rawClass, rawMethod, className, method) => {
    expect(displayed(rawClass, rawMethod)).toEqual([{ className, method }]);
  });

  test('does not split a class name on a dot inside generic arguments', () => {
    expect(displayed('Ns.Box<Ns.Item>.<Run>d__2', 'MoveNext')).toEqual([{ className: 'Ns.Box<Ns.Item>', method: 'Run' }]);
  });
});
