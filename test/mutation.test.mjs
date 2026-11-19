import { describe, expect, test } from 'vitest';
import { auditSuppressions } from '../runner/mutation/suppressions.mjs';
import { planMutation } from '../runner/mutation/plan.mjs';
import { evaluateMutation } from '../runner/mutation/report.mjs';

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
    'connector/src/App.Core/Calc.cs',
    'connector/src/App.Core/Money.cs',
    'connector/src/App.Core/App.Core.csproj',
    'connector/src/App.Http/Endpoints.cs',
    'connector/tests/App.Core.Tests/CalcTests.cs',
    'connector/Directory.Packages.props',
    'connector/README.md',
  ];
  const plan = (/** @type {Partial<Parameters<typeof planMutation>[0]>} */ o) =>
    planMutation({
      stack: 'dotnet',
      stackPaths: ['connector'],
      criticalPaths: ['connector/src/App.Core/**'],
      tracked: dotnetFiles,
      changed: ['connector/src/App.Core/Calc.cs', 'connector/src/App.Http/Endpoints.cs'],
      target: { kind: 'scope' },
      ...o,
    });

  test('mutates the changed source files under the critical paths', () => {
    expect(plan({})).toEqual({ files: ['connector/src/App.Core/Calc.cs'], widened: null });
  });

  test('a changed test, dependency or config file widens to every critical source file', () => {
    expect(plan({ changed: ['connector/tests/App.Core.Tests/CalcTests.cs'] })).toEqual({
      files: ['connector/src/App.Core/Calc.cs', 'connector/src/App.Core/Money.cs'],
      widened: 'test file changed: connector/tests/App.Core.Tests/CalcTests.cs',
    });
    expect(plan({ changed: ['connector/Directory.Packages.props'] }).widened).toBe('dependency file changed: connector/Directory.Packages.props');
    expect(plan({ changed: ['connector/src/App.Core/App.Core.csproj'] }).widened).toBe('dependency file changed: connector/src/App.Core/App.Core.csproj');
  });

  test('a dependency or config file in a folder above the stack widens too; one beside it does not', () => {
    const above = (/** @type {string} */ f) => plan({ stackPaths: ['connector/src', 'connector/tests'], changed: [f] }).widened;
    expect(above('Directory.Build.props')).toBe('config file changed: Directory.Build.props');
    expect(above('connector/dotnet-tools.json')).toBe('dependency file changed: connector/dotnet-tools.json');
    expect(above('PriceTracker.slnx')).toBe('config file changed: PriceTracker.slnx');
    expect(above('tools/Directory.Build.props')).toBeNull();
  });

  /** @type {{ rule: string, input: Partial<Parameters<typeof planMutation>[0]>, widened: string | null }[]} */
  const widening = [
    {
      rule: 'a change inside the stack names the widening before one above it, whatever the order',
      input: { stackPaths: ['connector/src', 'connector/tests'], changed: ['Directory.Build.props', 'connector/tests/App.Core.Tests/CalcTests.cs'] },
      widened: 'test file changed: connector/tests/App.Core.Tests/CalcTests.cs',
    },
    {
      rule: 'among changes inside the stack, the first one names the widening',
      input: { changed: ['connector/src/App.Core/App.Core.csproj', 'connector/tests/App.Core.Tests/CalcTests.cs'] },
      widened: 'dependency file changed: connector/src/App.Core/App.Core.csproj',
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
    expect(plan({ changed: ['connector/README.md'] })).toEqual({ files: [], widened: null });
  });

  test('--all takes every critical source file; a path takes the source files under it', () => {
    expect(plan({ target: { kind: 'all' } }).files).toEqual(['connector/src/App.Core/Calc.cs', 'connector/src/App.Core/Money.cs']);
    expect(plan({ target: { kind: 'path', path: 'connector/src/App.Http' } }).files).toEqual(['connector/src/App.Http/Endpoints.cs']);
  });

  test('default critical paths (**) cover every source file of the stack', () => {
    expect(plan({ criticalPaths: ['**'], target: { kind: 'all' } }).files).toEqual([
      'connector/src/App.Core/Calc.cs',
      'connector/src/App.Core/Money.cs',
      'connector/src/App.Http/Endpoints.cs',
    ]);
  });

  test('TypeScript: tests, setup and configs widen; source files under the critical paths are mutated', () => {
    const tracked = ['web/src/a.ts', 'web/src/b.tsx', 'web/src/a.test.ts', 'web/src/test/setup.ts', 'web/vitest.config.ts', 'web/package-lock.json', 'web/src/styles.css'];
    const ts = (/** @type {string[]} */ changed) => planMutation({ stack: 'typescript', stackPaths: ['web'], criticalPaths: ['**'], tracked, changed, target: { kind: 'scope' } });
    expect(ts(['web/src/b.tsx', 'web/src/styles.css'])).toEqual({ files: ['web/src/b.tsx'], widened: null });
    expect(ts(['web/src/a.test.ts']).widened).toBe('test file changed: web/src/a.test.ts');
    expect(ts(['web/src/test/setup.ts']).widened).toBe('test file changed: web/src/test/setup.ts');
    expect(ts(['web/vitest.config.ts']).widened).toBe('config file changed: web/vitest.config.ts');
    expect(ts(['web/package-lock.json'])).toEqual({ files: ['web/src/a.ts', 'web/src/b.tsx'], widened: 'dependency file changed: web/package-lock.json' });
  });
});

describe('evaluateMutation: a malformed report', () => {
  const evaluate = (/** @type {unknown} */ report) =>
    evaluateMutation({ tool: 'StrykerJS', report, requested: ['src/a.ts'], toRepo: (k) => k, exitCode: 0, breakExit: 1, audit: { suppressions: [], problems: [] } });
  const position = { line: 1, column: 1 };
  const thresholds = { high: 100, low: 100 };

  test('is ERROR naming the first bad field, with file keys escaped as JSON Pointer tokens', () => {
    const mutant = { id: '1', status: 'Survived', mutatorName: 'Equality', location: { start: position } };
    expect(evaluate({ thresholds, files: { 'src/a.ts': { mutants: [mutant] } } })).toEqual({
      status: 'ERROR',
      error: `StrykerJS's report is malformed: /files/src~1a.ts/mutants/0/location/end: is missing in {"start":{"line":1,"column":1}}`,
    });
  });

  test('is ERROR when it has no files or its thresholds are not numbers', () => {
    expect(evaluate({ thresholds })).toEqual({ status: 'ERROR', error: `StrykerJS's report is malformed: /files: is missing in {"thresholds":{"high":100,"low":100}}` });
    expect(evaluate({ thresholds: { high: '100' }, files: {} })).toEqual({ status: 'ERROR', error: `StrykerJS's report is malformed: /thresholds/high: must be number in "100"` });
  });
});
