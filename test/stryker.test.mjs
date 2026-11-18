import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { gateRepo, tsPackage } from './support/gate-repo.mjs';

const MANIFEST = JSON.stringify({ version: 1, isRoot: true, tools: { 'dotnet-stryker': { version: '5.0.0', commands: ['dotnet-stryker'] } } });

/**
 * A fake Stryker.NET: prints its banner, then writes a mutation-testing-elements report with the
 * given mutants for every file it was asked to mutate (`-m **\/<path>`).
 * @param {{ mutants?: object[], exit?: number, thresholds?: object, files?: string[] | null, version?: string, extra?: Record<string, object[]> }} o
 */
const strykerNet = (o = {}) => `console.log('Version: ${o.version ?? '5.0.0'}');
const globs = args.flatMap((a, i) => (args[i - 1] === '-m' ? [a] : []));
const files = ${JSON.stringify(o.files ?? null)} ?? globs.map((g) => g.replace(/^\\*\\*\\//, ''));
const report = { schemaVersion: '2', thresholds: ${JSON.stringify(o.thresholds ?? { high: 100, low: 100 })},
  files: Object.fromEntries([...files.map((f) => [f, ${JSON.stringify(o.mutants ?? [])}]), ...Object.entries(${JSON.stringify(o.extra ?? {})})]
    .map(([f, mutants]) => [path.join(process.cwd(), '..', f), { language: 'cs', source: '', mutants }])) };
const out = path.join(arg('-O'), 'reports');
fs.mkdirSync(out, { recursive: true });
${o.exit === 1 ? '' : "fs.writeFileSync(path.join(out, 'mutation-report.json'), JSON.stringify(report));"}
process.exit(${o.exit ?? 0});`;

const mutant = (/** @type {string} */ status, line = 12, mutatorName = 'Equality') => ({ id: `${line}${status}`, mutatorName, status, location: { start: { line, column: 4 }, end: { line, column: 9 } } });

/** @param {Record<string, string>} tools @param {Record<string, any>} [config] */
function netRepo(tools, config = {}) {
  const repo = gateRepo({ tools, config });
  repo.write('app/dotnet-tools.json', MANIFEST);
  repo.commitAll('pin stryker');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('app/src/Demo.Core/Calc.cs', '// changed\n'.repeat(20));
  repo.commitAll('change calc');
  return repo;
}

const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

describe('stryker-net', () => {
  test('passes when every mutant is killed; mutates the changed file at 100% thresholds', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed'), mutant('Timeout', 14), mutant('Ignored', 15)] }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'PASS',
      toolVersion: 'dotnet-stryker 5.0.0',
      details: { files: ['app/src/Demo.Core/Calc.cs'], widened: null, counts: { killed: 1, survived: 0, noCoverage: 0, timeout: 1, ignored: 1 }, newSuppressions: [] },
    });
    const args = repo.calls('dotnet-stryker').at(-1);
    expect(args).toEqual(expect.arrayContaining(['--break-at', '100', '--threshold-high', '100', '--threshold-low', '100', '-r', 'json']));
    expect(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2)).toEqual(['-m', '**/app/src/Demo.Core/Calc.cs']);
  });

  test('a survivor or a no-coverage mutant FAILs, each with file, line and mutator', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed'), mutant('Survived', 7, 'Boolean'), mutant('NoCoverage', 9, 'String')], exit: 2 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'FAIL',
      findings: [
        { file: 'app/src/Demo.Core/Calc.cs', line: 7, message: 'Survived: Boolean mutant at 7:4' },
        { file: 'app/src/Demo.Core/Calc.cs', line: 9, message: 'NoCoverage: String mutant at 9:4' },
      ],
    });
  });

  test('zero mutants is SKIP with the file count, never PASS', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [] }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'SKIP', skipReason: '1 file in scope, but Stryker.NET produced no mutant to test (0 evaluated)' });
  });

  test('mutants that all fail to compile are SKIP, and the reason says so', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('CompileError'), mutant('CompileError', 13)] }) });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'SKIP',
      skipReason: '1 file in scope, but none of its 2 mutants could be tested (2 compile errors, 0 runtime errors)',
    });
  });

  test('a Stryker error (exit 1, no report) is ERROR', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ exit: 1 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/exited 1/) });
  });

  test('a requested file that is not in the report is ERROR: wrong file selection', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], files: ['app/src/Demo.Core/Other.cs'] }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/app\/src\/Demo\.Core\/Calc\.cs is not in the report/) });
  });

  test('a file outside the plan with tested mutants is ERROR; one with only compile errors or ignored mutants is fine', async () => {
    const wide = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { 'app/src/Demo.Core/Other.cs': [mutant('Killed', 3)] } }) });
    expect((await wide.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/Other.cs has tested mutants but was not asked for/) });
    const filtered = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { 'app/src/Demo.Core/Other.cs': [mutant('CompileError', 3), mutant('Ignored', 4)] } }) });
    expect((await filtered.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'PASS' });
  });

  test('a report whose thresholds are not 100 is ERROR: the config was not applied', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], thresholds: { high: 80, low: 60 } }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/thresholds high 80, low 60/) });
  });

  test('a survivor without a location is ERROR, not a finding at "undefined"', async () => {
    const noLocation = { id: '12Survived', mutatorName: 'Equality', status: 'Survived' };
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [noLocation], exit: 2 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/report has a mutant without id, status, mutatorName or location in/) });
  });

  test('exit 0 with a survivor is ERROR: the break threshold did not apply', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Survived')], exit: 0 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/exited 0 with 1 survivor/) });
  });

  test('a banner version other than the manifest pin is ERROR', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], version: '4.8.0' }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/reports version 4\.8\.0.*pins 5\.0\.0/) });
  });

  test('a suppression without a reason FAILs although every mutant is killed; new suppressions are listed', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    repo.write('app/src/Demo.Core/Calc.cs', '// Stryker disable once String : the message is never shown\nx();\n// Stryker disable once Boolean\ny();\n');
    repo.commitAll('suppress');
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'app/src/Demo.Core/Calc.cs', line: 3, message: expect.stringMatching(/gives no reason/) }],
      details: { newSuppressions: ['app/src/Demo.Core/Calc.cs:1 String: the message is never shown'] },
    });
  });

  test('no critical-path file changed is SKIP; a missing Stryker in the tool manifest is ERROR even then', async () => {
    const skipped = gateRepo({ tools: { 'dotnet-stryker': strykerNet() } });
    skipped.write('app/dotnet-tools.json', MANIFEST);
    skipped.commitAll('pin');
    skipped.git('checkout', '-q', '-b', 'feature');
    skipped.write('docs/readme.md', 'more\n');
    skipped.commitAll('docs');
    expect((await skipped.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'SKIP', skipReason: 'no critical-path source file changed in the .NET stack' });

    const unpinned = gateRepo({ tools: { 'dotnet-stryker': strykerNet() } });
    unpinned.git('checkout', '-q', '-b', 'feature');
    unpinned.write('docs/readme.md', 'more\n');
    unpinned.commitAll('docs');
    expect((await unpinned.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'ERROR',
      error: expect.stringMatching(/dotnet-stryker is not installed.*dotnet tool install dotnet-stryker --version 5\.0\.0/),
    });
  });

  test('a changed test file widens to every critical source file', async () => {
    const repo = gateRepo({ tools: { 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) } });
    repo.write('app/dotnet-tools.json', MANIFEST);
    repo.write('app/src/Demo.Core/Money.cs', '// money\n');
    repo.commitAll('pin');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/tests/Demo.Core.Tests/CalcTests.cs', '// test\n');
    repo.commitAll('test');
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'PASS',
      details: { files: ['app/src/Demo.Core/Calc.cs', 'app/src/Demo.Core/Money.cs'], widened: 'test file changed: app/tests/Demo.Core.Tests/CalcTests.cs' },
    });
  });
});

describe('the mutate entry point', () => {
  test('--all mutates every critical source file; a path mutates the files under it', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) }, { criticalPaths: ['app/src/**'] });
    repo.write('app/src/Demo.Core/Money.cs', '// money\n');
    repo.commitAll('money');
    const all = await repo.gate(['mutate', '--all']);
    expect(all.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs', 'app/src/Demo.Core/Money.cs'], target: 'all critical paths' } });
    const one = await repo.gate(['mutate', 'app/src/Demo.Core/Money.cs']);
    expect(one.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Money.cs'], target: 'app/src/Demo.Core/Money.cs' } });
    expect(one.report.mode).toBe('manual');
    expect(one.report.results.map((/** @type {any} */ r) => r.check)).toEqual(['stryker-net']);
  });

  test('with no argument it mutates the critical-path files changed in scope', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    const { result } = await repo.gate(['mutate']);
    expect(result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs'], target: 'critical paths changed in scope' } });
  });

  test('a path that holds no source file is a usage error, not a run of nothing', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet() });
    const { code, output } = await repo.gate(['mutate', 'docs']);
    expect(code).toBe(2);
    expect(output).toMatch(/docs holds no source file of a gated stack/);
  });
});

/**
 * A fake StrykerJS: `stryker run <config>` writes the JSON report named in the config, with the
 * given mutants for every file in `mutate`.
 * @param {{ mutants?: object[], exit?: number }} o
 */
const strykerJs = (o = {}) => `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
const config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
const report = { schemaVersion: '2', thresholds: { high: config.thresholds.high, low: config.thresholds.low },
  files: Object.fromEntries(config.mutate.map((f) => [f, { language: 'typescript', source: '', mutants: ${JSON.stringify(o.mutants ?? [])} }])) };
fs.mkdirSync(path.dirname(config.jsonReporter.fileName), { recursive: true });
fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify(report));
process.exit(${o.exit ?? 0});`;

describe('stryker-js', () => {
  const LOCKED = { '@stryker-mutator/core': '10.1.1', '@stryker-mutator/vitest-runner': '10.1.1', vitest: '2.1.8' };
  /** @param {Record<string, string>} tools @param {Record<string, string>} [locked] */
  function jsRepo(tools, locked = LOCKED) {
    const repo = gateRepo({ tools, config: { stacks: { typescript: { paths: ['web'] } } } });
    tsPackage(repo, 'web', locked);
    repo.commitAll('web');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('web/src/app.ts', 'export const one = () => 1;\n');
    repo.commitAll('change');
    return repo;
  }

  test('writes a Vitest-runner config at 100/100/100 for the changed files and passes when all are killed', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    const { result } = await repo.gate(only('stryker-js'));
    expect(result('stryker-js')).toMatchObject({
      status: 'PASS',
      toolVersion: '@stryker-mutator/core 10.1.1, @stryker-mutator/vitest-runner 10.1.1',
      details: { files: ['web/src/app.ts'], counts: { killed: 1, survived: 0 } },
    });
    const [run, configFile] = repo.calls('stryker').at(-1);
    expect(run).toBe('run');
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    expect(config).toMatchObject({ testRunner: 'vitest', mutate: ['src/app.ts'], thresholds: { high: 100, low: 100, break: 100 }, reporters: expect.arrayContaining(['json']) });
  });

  test('sandbox "repo" runs from the repo root, so tests may import files outside the package', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/package.json', JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', exports: { '.': './dist/src/index.js' } }));
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js', 'export const strykerPlugins = [];\n');
    const config = JSON.parse(readFileSync(join(repo.root, '.claude/quality-gates.json'), 'utf8'));
    config.checks = { 'stryker-js': { sandbox: 'repo', vitestConfig: 'vitest.mutation.config.ts' } };
    config.stacks.python = { paths: ['tools'] };
    config.stacks.dotnet = { paths: ['app'], solution: 'app/Demo.slnx' };
    repo.write('.claude/quality-gates.json', JSON.stringify(config));
    const { result } = await repo.gate(only('stryker-js'));
    expect(result('stryker-js')).toMatchObject({ status: 'PASS', details: { files: ['web/src/app.ts'] } });
    const written = JSON.parse(readFileSync(repo.calls('stryker').at(-1)[1], 'utf8'));
    expect(written).toMatchObject({
      mutate: ['web/src/app.ts'],
      vitest: { configFile: 'web/vitest.mutation.config.ts' },
      plugins: [join(repo.root, 'web/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js').replaceAll('\\', '/')],
      ignorePatterns: expect.arrayContaining(['app', 'tools', '.metrics/quality-gates', '**/bin', '**/obj']),
    });
  });

  test('sandbox "repo" with a Vitest runner whose package.json names no usable entry is ERROR saying so', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/package.json', JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', exports: { '.': { require: './dist/index.cjs' } } }));
    const config = JSON.parse(readFileSync(join(repo.root, '.claude/quality-gates.json'), 'utf8'));
    config.checks = { 'stryker-js': { sandbox: 'repo' } };
    repo.write('.claude/quality-gates.json', JSON.stringify(config));
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'ERROR',
      error: expect.stringMatching(/@stryker-mutator\/vitest-runner's package\.json has no import or default entry for "\." in exports/),
    });
  });

  test('zero mutants is SKIP even though StrykerJS then fails its dry run without a report', async () => {
    const repo = jsRepo({
      stryker: `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
console.log('16:03:20 (48280) INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)');
console.error('ERROR Stryker No tests were executed. Stryker will exit prematurely. Please check your configuration.');
process.exit(1);`,
    });
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'SKIP',
      skipReason: '1 file in scope, but StrykerJS instrumented 0 mutants (0 evaluated)',
    });
  });

  test('zero mutants over fewer files than planned is ERROR: the selection missed some', async () => {
    const repo = jsRepo({
      stryker: `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
console.log('INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)');
process.exit(1);`,
    });
    repo.write('web/src/other.ts', 'export const two = 2;\n');
    repo.commitAll('second file');
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'ERROR',
      error: expect.stringMatching(/StrykerJS instrumented 1 of 2 planned files/),
    });
  });

  test('the zero-mutant SKIP still audits suppressions', async () => {
    const repo = jsRepo({
      stryker: `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
console.log('INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)');
process.exit(1);`,
    });
    repo.write('web/src/app.ts', '// Stryker disable next-line all: lazy\nexport type T = string;\n');
    repo.commitAll('blanket');
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'web/src/app.ts', line: 1, message: expect.stringMatching(/disables all mutators/) }],
    });
  });

  test('exit 1 with a survivor FAILs; exit 1 without one is ERROR', async () => {
    const survived = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1 }) });
    expect((await survived.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'FAIL', findings: [{ file: 'web/src/app.ts', line: 1 }] });
    const broken = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1)], exit: 1 }) });
    expect((await broken.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/exited 1 without a survivor/) });
  });

  test('without the Vitest runner in the lock file it is ERROR naming the install', async () => {
    const repo = jsRepo({ stryker: strykerJs() }, { '@stryker-mutator/core': '10.1.1', vitest: '2.1.8' });
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'ERROR',
      error: expect.stringMatching(/@stryker-mutator\/vitest-runner is not installed.*npm install --save-dev @stryker-mutator\/vitest-runner/),
    });
  });
});
