import { describe, expect, test } from 'vitest';
import { auditSuppressions } from '../runner/mutation/suppressions.mjs';
import { planMutation } from '../runner/mutation/plan.mjs';
import { evaluateMutation, evaluateZeroMutants } from '../runner/mutation/report.mjs';

describe('auditSuppressions: Stryker.NET', () => {
  const audit = (/** @type {string} */ text, /** @type {'all' | number[]} */ changed = 'all') =>
    auditSuppressions({ file: 'src/Core/Calc.cs', text, stack: 'dotnet', changed });

  test('accepts a suppression that names its mutators and gives a reason, and lists it', () => {
    const text = 'class C {\n    // Stryker disable once Block,Statement : no test can kill these; the constructor runs once per host.\n}\n';
    expect(audit(text)).toEqual({
      suppressions: [{ file: 'src/Core/Calc.cs', line: 2, mutators: ['Block', 'Statement'], reason: 'no test can kill these; the constructor runs once per host.', isNew: true }],
      problems: [],
    });
  });

  test('a suppression without a reason, without a mutator, or with a blanket all fails', () => {
    const text = [
      '// Stryker disable once Statement',
      '// Stryker disable once : nothing here can be killed',
      '// Stryker disable once all : too hard',
      '/* Stryker disable once String :   */',
    ].join('\n');
    expect(audit(text).problems).toEqual([
      { file: 'src/Core/Calc.cs', line: 1, message: 'Stryker suppression gives no reason (// Stryker disable once <Mutator> : <reason>)' },
      { file: 'src/Core/Calc.cs', line: 2, message: 'Stryker suppression names no mutator' },
      { file: 'src/Core/Calc.cs', line: 3, message: 'Stryker suppression disables all mutators; name the ones that cannot be killed' },
      { file: 'src/Core/Calc.cs', line: 4, message: 'Stryker suppression gives no reason (// Stryker disable once <Mutator> : <reason>)' },
    ]);
  });

  test('an unknown mutator name fails: Stryker.NET would quietly read it as Statement', () => {
    expect(audit('// Stryker disable once Arithmatic : typo').problems).toEqual([
      { file: 'src/Core/Calc.cs', line: 1, message: 'Stryker suppression names an unknown mutator: Arithmatic' },
    ]);
  });

  test('restore comments are not suppressions; only suppressions on changed lines are new', () => {
    const text = '// Stryker disable once String : a\nx();\n// Stryker restore all\n// Stryker disable once Boolean : b\n';
    expect(audit(text, [4]).suppressions.map((s) => [s.line, s.isNew])).toEqual([[1, false], [4, true]]);
  });
});

describe('auditSuppressions: StrykerJS', () => {
  const audit = (/** @type {string} */ text) => auditSuppressions({ file: 'web/src/a.ts', text, stack: 'typescript', changed: 'all' });

  test('accepts next-line with a mutator and a reason', () => {
    expect(audit('// Stryker disable next-line StringLiteral: the label is not observable').suppressions).toEqual([
      { file: 'web/src/a.ts', line: 1, mutators: ['StringLiteral'], reason: 'the label is not observable', isNew: true },
    ]);
  });

  test('fails a blanket all and a missing reason', () => {
    expect(audit('// Stryker disable next-line all: x\n// Stryker disable next-line ConditionalExpression').problems.map((p) => p.line)).toEqual([1, 2]);
  });

  test('each problem has its exact text; an unknown-mutator problem lists only the unknown names', () => {
    const text = [
      '// Stryker disable next-line all: x',
      '// Stryker disable next-line ConditionalExpression',
      '// Stryker disable next-line : nothing named',
      '// Stryker disable next-line Arithmatic, BooleanLiteral Foo: typos',
    ].join('\n');
    expect(audit(text).problems).toEqual([
      { file: 'web/src/a.ts', line: 1, message: 'Stryker suppression disables all mutators; name the ones that cannot be killed' },
      { file: 'web/src/a.ts', line: 2, message: 'Stryker suppression gives no reason (// Stryker disable next-line <Mutator>: <reason>)' },
      { file: 'web/src/a.ts', line: 3, message: 'Stryker suppression names no mutator' },
      { file: 'web/src/a.ts', line: 4, message: 'Stryker suppression names an unknown mutator: Arithmatic, Foo' },
    ]);
  });
});

describe('planMutation', () => {
  const dotnetFiles = [
    'backend/src/App.Core/Calc.cs',
    'backend/src/App.Core/Money.cs',
    'backend/src/App.Core/App.Core.csproj',
    'backend/src/App.Http/Endpoints.cs',
    'backend/tests/App.Core.Tests/CalcTests.cs',
    'backend/Directory.Packages.props',
    'backend/README.md',
  ];
  const plan = (/** @type {Partial<Parameters<typeof planMutation>[0]>} */ o) =>
    planMutation({
      stack: 'dotnet',
      stackPaths: ['backend'],
      criticalPaths: ['backend/src/App.Core/**'],
      tracked: dotnetFiles,
      changed: ['backend/src/App.Core/Calc.cs', 'backend/src/App.Http/Endpoints.cs'],
      target: { kind: 'scope' },
      ...o,
    });

  test('mutates the changed source files under the critical paths', () => {
    expect(plan({})).toEqual({ files: ['backend/src/App.Core/Calc.cs'], widened: null, notMutated: ['backend/src/App.Http/Endpoints.cs'] });
  });

  test('a changed test, dependency or config file widens to every critical source file', () => {
    expect(plan({ changed: ['backend/tests/App.Core.Tests/CalcTests.cs'] })).toEqual({
      files: ['backend/src/App.Core/Calc.cs', 'backend/src/App.Core/Money.cs'],
      widened: 'test file changed: backend/tests/App.Core.Tests/CalcTests.cs',
      notMutated: [],
    });
    expect(plan({ changed: ['backend/Directory.Packages.props'] }).widened).toBe('dependency file changed: backend/Directory.Packages.props');
    expect(plan({ changed: ['backend/src/App.Core/App.Core.csproj'] }).widened).toBe('dependency file changed: backend/src/App.Core/App.Core.csproj');
  });

  test('a dependency or config file in a folder above the stack widens too; one beside it does not', () => {
    const above = (/** @type {string} */ f) => plan({ stackPaths: ['backend/src', 'backend/tests'], changed: [f] }).widened;
    expect(above('Directory.Build.props')).toBe('config file changed: Directory.Build.props');
    expect(above('backend/dotnet-tools.json')).toBe('dependency file changed: backend/dotnet-tools.json');
    expect(above('Shop.slnx')).toBe('config file changed: Shop.slnx');
    expect(above('tools/Directory.Build.props')).toBeNull();
  });

  /** @type {{ rule: string, input: Partial<Parameters<typeof planMutation>[0]>, widened: string | null }[]} */
  const widening = [
    {
      rule: 'a change inside the stack names the widening before one above it, whatever the order',
      input: { stackPaths: ['backend/src', 'backend/tests'], changed: ['Directory.Build.props', 'backend/tests/App.Core.Tests/CalcTests.cs'] },
      widened: 'test file changed: backend/tests/App.Core.Tests/CalcTests.cs',
    },
    {
      rule: 'among changes inside the stack, the first one names the widening',
      input: { changed: ['backend/src/App.Core/App.Core.csproj', 'backend/tests/App.Core.Tests/CalcTests.cs'] },
      widened: 'dependency file changed: backend/src/App.Core/App.Core.csproj',
    },
    { rule: 'a test file above the stack does not widen', input: { stackPaths: ['tests/Child'], changed: ['tests/Shared.cs'] }, widened: null },
    { rule: 'TypeScript: a test file above the stack does not widen', input: { stack: 'typescript', stackPaths: ['web/app'], changed: ['web/a.test.ts'] }, widened: null },
    {
      rule: 'TypeScript: a dependency file beside it, above the stack, does widen',
      input: { stack: 'typescript', stackPaths: ['web/app'], changed: ['web/package.json'] },
      widened: 'dependency file changed: web/package.json',
    },
  ];
  test.each(widening)('$rule', ({ input, widened }) => {
    expect(plan(input).widened).toBe(widened);
  });

  test('a docs change mutates nothing', () => {
    expect(plan({ changed: ['backend/README.md'] })).toEqual({ files: [], widened: null, notMutated: [] });
  });

  test('--all takes every critical source file; a path takes the source files under it', () => {
    expect(plan({ target: { kind: 'all' } }).files).toEqual(['backend/src/App.Core/Calc.cs', 'backend/src/App.Core/Money.cs']);
    expect(plan({ target: { kind: 'path', path: 'backend/src/App.Http' } }).files).toEqual(['backend/src/App.Http/Endpoints.cs']);
  });

  test('default critical paths (**) cover every source file of the stack', () => {
    expect(plan({ criticalPaths: ['**'], target: { kind: 'all' } }).files).toEqual([
      'backend/src/App.Core/Calc.cs',
      'backend/src/App.Core/Money.cs',
      'backend/src/App.Http/Endpoints.cs',
    ]);
  });

  describe('! exclusions in criticalPaths', () => {
    const tracked = ['src/core/a.cs', 'src/crud/y.cs', 'src/crud/rules/x.cs', 'src/Migrations/M1.cs', 'src/OrderDto.cs', 'tests/ATests.cs'];
    const planned = (/** @type {Partial<Parameters<typeof planMutation>[0]>} */ o) =>
      planMutation({ stack: 'dotnet', stackPaths: ['src', 'tests'], criticalPaths: ['!**/crud/**'], tracked, changed: [], target: { kind: 'all' }, ...o });
    const all = (/** @type {string[]} */ criticalPaths) => planned({ criticalPaths }).files;

    test('a file is critical when the last pattern that matches it is a positive one', () => {
      expect(all(['src/**', '!src/crud/**', 'src/crud/rules/**'])).toEqual(['src/Migrations/M1.cs', 'src/OrderDto.cs', 'src/core/a.cs', 'src/crud/rules/x.cs']);
      expect(all(['src/crud/rules/**', 'src/**', '!src/crud/**'])).toEqual(['src/Migrations/M1.cs', 'src/OrderDto.cs', 'src/core/a.cs']);
      expect(all(['src/**', '!**/Migrations/**', '!**/*Dto.cs'])).toEqual(['src/core/a.cs', 'src/crud/rules/x.cs', 'src/crud/y.cs']);
    });

    test('a list that starts with a negation is read as if it began with **', () => {
      expect(all(['!**/crud/**'])).toEqual(['src/Migrations/M1.cs', 'src/OrderDto.cs', 'src/core/a.cs']);
      expect(all(['!**/crud/**', 'src/crud/rules/**'])).toEqual(['src/Migrations/M1.cs', 'src/OrderDto.cs', 'src/core/a.cs', 'src/crud/rules/x.cs']);
    });

    test('a list that excludes everything leaves no critical file', () => {
      expect(all(['!src/**'])).toEqual([]);
      expect(all(['!**'])).toEqual([]);
    });

    test('scope mutates only the changed files still critical; a widened run widens to those only', () => {
      const scope = (/** @type {string[]} */ changed) => planned({ changed, target: { kind: 'scope' } });
      expect(scope(['src/core/a.cs', 'src/crud/y.cs'])).toEqual({ files: ['src/core/a.cs'], widened: null, notMutated: ['src/crud/y.cs'] });
      expect(scope(['tests/ATests.cs'])).toEqual({ files: ['src/Migrations/M1.cs', 'src/OrderDto.cs', 'src/core/a.cs'], widened: 'test file changed: tests/ATests.cs', notMutated: [] });
    });

    test('mutate <path> ignores criticalPaths, exclusions included', () => {
      expect(planned({ target: { kind: 'path', path: 'src/crud' } }).files).toEqual(['src/crud/rules/x.cs', 'src/crud/y.cs']);
    });

    describe('notMutated: the changed source files of the stack that criticalPaths leave out', () => {
      const notMutated = (/** @type {Partial<Parameters<typeof planMutation>[0]>} */ o) => planned({ target: { kind: 'scope' }, ...o }).notMutated;

      test('lists the changed files a negation excludes, sorted', () => {
        expect(notMutated({ changed: ['src/crud/y.cs', 'src/core/a.cs', 'src/Migrations/M1.cs'], criticalPaths: ['src/**', '!**/crud/**', '!**/Migrations/**'] })).toEqual([
          'src/Migrations/M1.cs',
          'src/crud/y.cs',
        ]);
      });

      test('lists the changed files outside a positive-only list', () => {
        expect(notMutated({ changed: ['src/core/a.cs', 'src/OrderDto.cs'], criticalPaths: ['src/core/**'] })).toEqual(['src/OrderDto.cs']);
      });

      test('is empty when every changed source file is critical', () => {
        expect(notMutated({ changed: ['src/core/a.cs'] })).toEqual([]);
      });

      test('a widened run still lists them', () => {
        expect(planned({ target: { kind: 'scope' }, changed: ['tests/ATests.cs', 'src/crud/y.cs'] })).toMatchObject({
          widened: 'test file changed: tests/ATests.cs',
          notMutated: ['src/crud/y.cs'],
        });
      });

      test('counts only the source files of the stack: not tests, docs, configs or files outside it', () => {
        expect(notMutated({ changed: ['tests/crud/CrudTests.cs', 'src/crud/README.md', 'src/crud/App.csproj', 'other/crud/z.cs', 'src/crud/z.ts'] })).toEqual([]);
      });

      test('--all and a path list none', () => {
        expect(notMutated({ changed: ['src/crud/y.cs'], target: { kind: 'all' } })).toEqual([]);
        expect(notMutated({ changed: ['src/crud/y.cs'], target: { kind: 'path', path: 'src/core' } })).toEqual([]);
      });
    });
  });

  test('TypeScript: tests, setup and configs widen; source files under the critical paths are mutated', () => {
    const tracked = ['web/src/a.ts', 'web/src/b.tsx', 'web/src/a.test.ts', 'web/src/test/setup.ts', 'web/vitest.config.ts', 'web/package-lock.json', 'web/src/styles.css'];
    const ts = (/** @type {string[]} */ changed) => planMutation({ stack: 'typescript', stackPaths: ['web'], criticalPaths: ['**'], tracked, changed, target: { kind: 'scope' } });
    expect(ts(['web/src/b.tsx', 'web/src/styles.css'])).toEqual({ files: ['web/src/b.tsx'], widened: null, notMutated: [] });
    expect(ts(['web/src/a.test.ts']).widened).toBe('test file changed: web/src/a.test.ts');
    expect(ts(['web/src/test/setup.ts']).widened).toBe('test file changed: web/src/test/setup.ts');
    expect(ts(['web/vitest.config.ts']).widened).toBe('config file changed: web/vitest.config.ts');
    expect(ts(['web/package-lock.json'])).toEqual({ files: ['web/src/a.ts', 'web/src/b.tsx'], widened: 'dependency file changed: web/package-lock.json', notMutated: [] });
  });
});

/** @typedef {import('../runner/mutation/report.mjs').MutationReport} MutationReport */

/**
 * StrykerJS's outcome for a report, with an identity toRepo, break exit 1 and an empty audit.
 * @param {MutationReport} report @param {string[]} requested @param {number} exitCode
 */
const evaluate = (report, requested = ['src/a.ts'], exitCode = 0) =>
  evaluateMutation({ tool: 'StrykerJS', report, requested, toRepo: (k) => k, exitCode, breakExit: 1, audit: { suppressions: [], problems: [] } });
const thresholds = { high: 100, low: 100 };
const zero = { killed: 0, survived: 0, noCoverage: 0, timeout: 0, ignored: 0, compileError: 0, runtimeError: 0, pending: 0 };

describe('evaluateMutation: the outcome of a well-formed report', () => {
  /** @param {string} id @param {string} status @param {number} line */
  const mutant = (id, status, line) =>
    ({ id, status, mutatorName: 'Equality', location: { start: { line, column: 7 }, end: { line, column: 9 } } });

  /** @type {{ name: string, report: MutationReport, requested: string[], exitCode: number, expected: unknown }[]} */
  const runs = [
    {
      name: 'a report without thresholds is ERROR, as the configuration was not applied',
      report: { files: { 'src/a.ts': { mutants: [] } } },
      requested: ['src/a.ts'],
      exitCode: 0,
      expected: { status: 'ERROR', error: `StrykerJS's report has thresholds high undefined, low undefined, not 100/100: the gate's configuration was not applied` },
    },
    {
      name: 'a file entry without mutants counts as no mutants, so one file is SKIP',
      report: { thresholds, files: { 'src/a.ts': {} } },
      requested: ['src/a.ts'],
      exitCode: 0,
      expected: {
        status: 'SKIP',
        skipReason: '1 file in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { files: ['src/a.ts'], counts: zero, newSuppressions: [], suppressions: 0 },
      },
    },
    {
      name: 'two files with no mutant are SKIP, counted as "files"',
      report: { thresholds, files: { 'src/a.ts': { mutants: [] }, 'src/b.ts': { mutants: [] } } },
      requested: ['src/a.ts', 'src/b.ts'],
      exitCode: 0,
      expected: {
        status: 'SKIP',
        skipReason: '2 files in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { files: ['src/a.ts', 'src/b.ts'], counts: zero, newSuppressions: [], suppressions: 0 },
      },
    },
    {
      name: 'a mutant with a status the schema does not know is ERROR',
      report: { thresholds, files: { 'src/a.ts': { mutants: [mutant('1', 'Killed', 1), mutant('2', 'Exploded', 2)] } } },
      requested: ['src/a.ts'],
      exitCode: 0,
      expected: { status: 'ERROR', error: 'mutant 2 has unknown status Exploded' },
    },
    {
      name: 'a pending mutant is ERROR, as the run did not finish',
      report: { thresholds, files: { 'src/a.ts': { mutants: [mutant('1', 'Survived', 1), mutant('2', 'Pending', 2)] } } },
      requested: ['src/a.ts'],
      exitCode: 1,
      expected: { status: 'ERROR', error: 'StrykerJS left 1 mutant(s) pending: the run did not finish' },
    },
    {
      name: 'findings in two files are FAIL, sorted by file and then by line',
      report: {
        thresholds,
        files: {
          'src/b.ts': { mutants: [mutant('1', 'Survived', 2)] },
          'src/a.ts': { mutants: [mutant('2', 'NoCoverage', 9), mutant('3', 'Killed', 1), mutant('4', 'Survived', 3)] },
        },
      },
      requested: ['src/b.ts', 'src/a.ts'],
      exitCode: 1,
      expected: {
        status: 'FAIL',
        findings: [
          { file: 'src/a.ts', line: 3, mutator: 'Equality', message: 'Survived: Equality mutant at 3:7' },
          { file: 'src/a.ts', line: 9, mutator: 'Equality', message: 'NoCoverage: Equality mutant at 9:7' },
          { file: 'src/b.ts', line: 2, mutator: 'Equality', message: 'Survived: Equality mutant at 2:7' },
        ],
        details: { files: ['src/b.ts', 'src/a.ts'], counts: { ...zero, killed: 1, survived: 2, noCoverage: 1 }, newSuppressions: [], suppressions: 0 },
      },
    },
  ];
  test.each(runs)('$name', ({ report, requested, exitCode, expected }) => {
    expect(evaluate(report, requested, exitCode)).toEqual(expected);
  });
});

describe('evaluateZeroMutants: a run with no report because it found no mutant', () => {
  const TWO = ['src/a.ts', 'src/b.ts'];
  const suppressions = [
    { file: 'src/a.ts', line: 1, mutators: ['ArrowFunction'], reason: 'the factory runs once', isNew: true },
    { file: 'src/b.ts', line: 4, mutators: ['StringLiteral', 'Regex'], reason: 'labels only', isNew: false },
  ];
  const problem = { file: 'src/b.ts', line: 2, message: 'Stryker suppression disables all mutators; name the ones that cannot be killed' };

  test.each([
    {
      name: 'every planned file instrumented, no suppression problem: SKIP, counting the files and listing the new suppressions',
      instrumented: 2,
      requested: TWO,
      audit: { suppressions, problems: [] },
      expected: {
        status: 'SKIP',
        skipReason: '2 files in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { files: TWO, counts: zero, newSuppressions: ['src/a.ts:1 ArrowFunction: the factory runs once'], suppressions: 2 },
      },
    },
    {
      name: 'one planned file instrumented: SKIP, counted as "file"',
      instrumented: 1,
      requested: ['src/a.ts'],
      audit: { suppressions: [], problems: [] },
      expected: {
        status: 'SKIP',
        skipReason: '1 file in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { files: ['src/a.ts'], counts: zero, newSuppressions: [], suppressions: 0 },
      },
    },
    {
      name: 'a suppression problem: FAIL with the problem as a finding',
      instrumented: 2,
      requested: TWO,
      audit: { suppressions: [suppressions[1]], problems: [problem] },
      expected: { status: 'FAIL', findings: [problem], details: { files: TWO, counts: zero, newSuppressions: [], suppressions: 1 } },
    },
    {
      name: 'fewer files instrumented than planned: ERROR, even with a suppression problem',
      instrumented: 1,
      requested: TWO,
      audit: { suppressions: [], problems: [problem] },
      expected: { status: 'ERROR', error: 'StrykerJS instrumented 1 of 2 planned files: the mutate selection missed some' },
    },
    {
      name: 'more files instrumented than planned: ERROR',
      instrumented: 3,
      requested: TWO,
      audit: { suppressions: [], problems: [] },
      expected: { status: 'ERROR', error: 'StrykerJS instrumented 3 of 2 planned files: the mutate selection missed some' },
    },
  ])('$name', ({ instrumented, requested, audit, expected }) => {
    expect(evaluateZeroMutants({ tool: 'StrykerJS', instrumented, requested, audit })).toEqual(expected);
  });
});
