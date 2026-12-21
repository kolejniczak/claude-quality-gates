import { appendFileSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { MANIFEST, mutant, strykerNet } from './support/fake-tools.mjs';
import { gateRepo, tsPackage } from './support/gate-repo.mjs';
import { anyOf, arrayContaining, matching } from './support/match.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';

/** A report file key as a JSON pointer names it (RFC 6901: ~ is ~0, / is ~1). @param {string} key */
const pointerKey = (key) => key.replaceAll('~', '~0').replaceAll('/', '~1');


/** @param {Record<string, string>} tools @param {Record<string, unknown>} [config] */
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

/**
 * A run whose mutation check reports no changed file left out by criticalPaths: no note, no list, no line.
 * @param {Awaited<ReturnType<import('./support/gate-repo.mjs').GateRepo['gate']>>} run @param {string} check
 */
function expectNothingNotMutated(run, check) {
  expect(run.result(check).notes).toEqual([]);
  expect(run.result(check).details).not.toHaveProperty('notMutated');
  expect(run.output).not.toContain('not mutated');
}

describe('stryker-net', () => {
  test('passes when every mutant is killed; mutates the changed file at 100% thresholds', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed'), mutant('Timeout', 14), mutant('Ignored', 15)] }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'PASS',
      toolVersion: 'dotnet-stryker 5.0.0',
      details: { files: ['app/src/Demo.Core/Calc.cs'], widened: null, counts: { killed: 1, survived: 0, noCoverage: 0, timeout: 1, ignored: 1 }, newSuppressions: [] },
    });
    const args = repo.lastCall('dotnet-stryker');
    expect(args).toEqual(arrayContaining(['--break-at', '100', '--threshold-high', '100', '--threshold-low', '100', '-r', 'json']));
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

  test('a file outside the plan with only compile errors or ignored mutants is fine', async () => {
    const filtered = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { 'app/src/Demo.Core/Other.cs': [mutant('CompileError', 3), mutant('Ignored', 4)] } }) });
    expect((await filtered.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'PASS' });
  });

  test('a suppression without a reason FAILs although every mutant is killed; new suppressions are listed', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    repo.write('app/src/Demo.Core/Calc.cs', '// Stryker disable once String : the message is never shown\nx();\n// Stryker disable once Boolean\ny();\n');
    repo.commitAll('suppress');
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'app/src/Demo.Core/Calc.cs', line: 3, message: matching(/gives no reason/) }],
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
    expect(outcome((await unpinned.gate(only('stryker-net'))).result('stryker-net'))).toEqual(
      wholeOutcome({
        status: 'ERROR',
        error:
          "dotnet-stryker is not installed (not in a dotnet-tools.json from the solution folder up). Install: dotnet tool install dotnet-stryker --version 5.0.0 (pins it in the repo's tool manifest), then dotnet tool restore",
      }),
    );
  });

  test('a tool manifest without tools, or without a dotnet-stryker version, is passed over for one further up', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], version: '5.0.1' }) });
    repo.write('app/dotnet-tools.json', JSON.stringify({ version: 1, isRoot: true }));
    repo.write('app/.config/dotnet-tools.json', JSON.stringify({ version: 1, tools: { 'dotnet-stryker': { commands: ['dotnet-stryker'] } } }));
    repo.write('.config/dotnet-tools.json', MANIFEST.replace('5.0.0', '5.0.1'));
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'PASS', toolVersion: 'dotnet-stryker 5.0.1' });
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

describe('stryker-net ERROR outcomes, whole', () => {
  const CALC = 'app/src/Demo.Core/Calc.cs';
  const REPORT = matching(/^\.metrics\/quality-gates\/[\d_-]+-manual\/stryker-net\/stryker\/reports\/mutation-report\.json$/);
  /** The details of a run over Calc.cs, with the evaluated fields the outcome adds. @param {Record<string, unknown>} [evaluated] */
  const planned = (evaluated = {}) => ({ target: 'critical paths changed in scope', widened: null, ...evaluated });
  const KILLED = [mutant('Killed')];
  // What the tool step's own ERRORs carry: the plan, with the files it asked for (errorDetails).
  const STEP = planned({ files: [CALC] });

  test.each([
    ['an exit code other than 0 or 2 quotes the output', { exit: 1, stderr: 'fatal: no project' }, { error: 'Stryker.NET exited 1: Version: 5.0.0\nfatal: no project', details: STEP, reportPath: null }],
    // The tool step's "wrote no report" (ticket 09, owner decision 2), which quotes the run.
    ['exit 0 with no report', { mutants: KILLED, report: null, stderr: 'odd' }, { error: 'Stryker.NET wrote no report (exit 0): Version: 5.0.0\nodd', details: STEP, reportPath: null }],
    ['exit 2 with no report', { mutants: KILLED, report: null, exit: 2 }, { error: 'Stryker.NET wrote no report (exit 2): Version: 5.0.0', details: STEP, reportPath: null }],
    ['a banner version other than the manifest pin', { mutants: KILLED, version: '4.8.0' }, { error: 'Stryker.NET reports version 4.8.0, but the tool manifest pins 5.0.0' }],
    ['no version banner names the version as (none)', { mutants: KILLED, version: null }, { error: 'Stryker.NET reports version (none), but the tool manifest pins 5.0.0' }],
    ['a report that is not JSON names the parse error', { report: '' }, { error: 'Stryker.NET report cannot be read: Unexpected end of JSON input', details: STEP }],
    ['a requested file that is not in the report', { mutants: KILLED, files: ['app/src/Demo.Core/Other.cs'] }, { error: `${CALC} is not in the report: wrong file selection, or the file belongs to nothing Stryker.NET mutated`, details: planned() }],
    ['a file outside the plan with tested mutants', { mutants: KILLED, extra: { 'app/src/Demo.Core/Other.cs': [mutant('Killed', 3)] } }, { error: 'app/src/Demo.Core/Other.cs has tested mutants but was not asked for: the file selection is wider than planned', details: planned() }],
    ['a report whose thresholds are not 100', { mutants: KILLED, thresholds: { high: 80, low: 60 } }, { error: "Stryker.NET's report has thresholds high 80, low 60, not 100/100: the gate's configuration was not applied", details: planned() }],
    ['a report without files', { report: '{"thresholds":{"high":100,"low":100}}' }, { error: 'Stryker.NET report cannot be read: /files: is missing in {"thresholds":{"high":100,"low":100}}', details: STEP }],
    ['a report whose thresholds are not numbers', { report: '{"thresholds":{"high":"100"},"files":{}}' }, { error: 'Stryker.NET report cannot be read: /thresholds/high: must be number in "100"', details: STEP }],
    ['exit 0 with a survivor: the break threshold did not apply', { mutants: [mutant('Survived')], exit: 0 }, { error: 'Stryker.NET exited 0 with 1 survivor(s): the break threshold did not apply', details: planned() }],
  ])('%s', async (_, fake, expected) => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet(fake) });
    expect(outcome((await repo.gate(only('stryker-net'))).result('stryker-net'))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: 'dotnet-stryker 5.0.0', reportPath: REPORT, ...expected }));
  });

  test('a survivor without a location: the error points at the file by its key in the report', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [{ id: '12Survived', mutatorName: 'Equality', status: 'Survived' }], exit: 2 }) });
    // The tool step decodes the report, so a malformed one is its "report cannot be read".
    const error = `Stryker.NET report cannot be read: /files/${pointerKey(join(repo.root, CALC))}/mutants/0/location: is missing in {"id":"12Survived","mutatorName":"Equality","status":"Survived"}`;
    expect(outcome((await repo.gate(only('stryker-net'))).result('stryker-net'))).toEqual(
      wholeOutcome({ status: 'ERROR', toolVersion: 'dotnet-stryker 5.0.0', reportPath: REPORT, error, details: STEP }),
    );
  });

  test('a report file outside the repo keeps its own path in the error', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: KILLED, extra: { '../outside/Other.cs': [mutant('Killed', 3)] } }) });
    expect(outcome((await repo.gate(only('stryker-net'))).result('stryker-net'))).toEqual(
      wholeOutcome({
        status: 'ERROR',
        toolVersion: 'dotnet-stryker 5.0.0',
        reportPath: REPORT,
        error: `${join(repo.root, '..', 'outside', 'Other.cs')} has tested mutants but was not asked for: the file selection is wider than planned`,
        details: planned(),
      }),
    );
  });
});

/**
 * A folder holding git and nothing else. Git's own folder can hold a real dotnet (/usr/bin on the
 * Ubuntu runner), so on POSIX git is reached through a wrapper in an empty temp folder.
 */
function gitOnlyDir() {
  const git = /** @type {string} */ (findOnPath('git'));
  if (process.platform === 'win32') return dirname(git);
  const dir = mkdtempSync(join(tmpdir(), 'qg-git-only-'));
  writeFileSync(join(dir, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`, { mode: 0o755 });
  return dir;
}

/**
 * A temp folder whose `dotnet` is node itself: a copy of node.exe on Windows (which spawns only an
 * .exe without a shell, and refuses a hard link into Program Files), a wrapper elsewhere.
 */
function nodeAsDotnetDir() {
  const dir = mkdtempSync(join(tmpdir(), 'qg-node-as-dotnet-'));
  if (process.platform === 'win32') copyFileSync(process.execPath, join(dir, 'dotnet.exe'));
  else writeFileSync(join(dir, 'dotnet'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  return dir;
}

/**
 * Make `dotnet stryker …` (node running app/stryker) log its arguments as the calls of a fake
 * `dotnet`, then hand over to the fake dotnet-stryker script gateRepo wrote. git ignores
 * app/stryker, so it is not in scope.
 * @param {import('./support/gate-repo.mjs').GateRepo} repo
 */
function strykerForNodeAsDotnet(repo) {
  const calls = join(repo.root, '.fake', 'dotnet.calls');
  const script = pathToFileURL(join(repo.root, '.fake', 'dotnet-stryker.mjs')).href;
  repo.write(
    'app/stryker',
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(['stryker', ...process.argv.slice(2)]) + '\\n');
await import(${JSON.stringify(script)});
`,
  );
  appendFileSync(join(repo.root, '.git', 'info', 'exclude'), 'app/stryker\n');
}

describe('stryker-net without a configured tool', () => {
  // PATH holds git (the gate needs it) and a folder that may hold a fake dotnet.
  const gitDir = gitOnlyDir();
  afterEach(() => vi.unstubAllEnvs());

  /**
   * The stryker-net result of a run where no .NET file changed, with no configured dotnet-stryker.
   * @param {{ dotnet: boolean }} o whether a dotnet sits on PATH
   */
  async function unconfiguredResult(o) {
    const repo = gateRepo();
    repo.write('app/dotnet-tools.json', MANIFEST);
    repo.commitAll('pin');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/readme.md', 'more\n');
    repo.commitAll('docs');
    if (o.dotnet) repo.write(`.fake/bin/dotnet${process.platform === 'win32' ? '.cmd' : ''}`, '');
    vi.stubEnv('PATH', [join(repo.root, '.fake', 'bin'), gitDir].join(delimiter));
    return (await repo.gate(only('stryker-net'))).result('stryker-net');
  }

  test('falls back to dotnet on PATH: the missing tool is not an error', async () => {
    expect(await unconfiguredResult({ dotnet: true })).toMatchObject({
      status: 'SKIP',
      toolVersion: 'dotnet-stryker 5.0.0',
      skipReason: 'no critical-path source file changed in the .NET stack',
    });
  });

  test('runs `dotnet stryker` with the dotnet on PATH when no dotnet-stryker command is configured', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    repo.configure((c) => {
      c.tools = {};
    });
    strykerForNodeAsDotnet(repo);
    const dotnetDir = nodeAsDotnetDir();
    onTestFinished(() => rmSync(dotnetDir, { recursive: true, force: true }));
    vi.stubEnv('PATH', [dotnetDir, gitDir].join(delimiter));
    const { result } = await repo.gate(only('stryker-net'));
    const runs = readdirSync(join(repo.root, '.metrics', 'quality-gates')).filter((n) => n.endsWith('-manual'));
    expect(runs).toHaveLength(1);
    const reports = `.metrics/quality-gates/${runs[0]}/stryker-net/stryker`;
    expect(repo.lastCall('dotnet')).toEqual([
      'stryker',
      '--solution', join(repo.root, 'app', 'Demo.slnx'),
      '-m', '**/app/src/Demo.Core/Calc.cs',
      '--break-at', '100', '--threshold-high', '100', '--threshold-low', '100',
      '-r', 'json', '-r', 'html', '-r', 'cleartext',
      '-O', join(repo.root, ...reports.split('/')),
    ]);
    const [base, head] = [repo.git('merge-base', 'main', 'HEAD'), repo.git('rev-parse', 'HEAD')];
    expect(result('stryker-net')).toEqual({
      check: 'stryker-net',
      status: 'PASS',
      required: true,
      kind: 'change-scoped',
      scope: `manual: merge-base with main, ${base.slice(0, 12)}..${head.slice(0, 12)}, 1 commit, 1 file`,
      stateId: `commit:${head}`,
      configHash: matching(/^[0-9a-f]{64}$/),
      durationMs: anyOf(Number),
      toolVersion: 'dotnet-stryker 5.0.0',
      findings: [],
      notes: [],
      skipReason: null,
      error: null,
      reportPath: `${reports}/reports/mutation-report.json`,
      details: {
        target: 'critical paths changed in scope',
        widened: null,
        files: ['app/src/Demo.Core/Calc.cs'],
        counts: { killed: 1, survived: 0, noCoverage: 0, timeout: 0, ignored: 0, compileError: 0, runtimeError: 0, pending: 0 },
        newSuppressions: [],
        suppressions: 0,
      },
    });
  });

  test('no dotnet on PATH is ERROR naming the .NET SDK, even with nothing to mutate', async () => {
    expect(outcome(await unconfiguredResult({ dotnet: false }))).toEqual(
      wholeOutcome({ status: 'ERROR', error: 'dotnet is not installed (not found on PATH). Install: the .NET SDK pinned by global.json: https://dotnet.microsoft.com/download' }),
    );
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
    expect(one.ran().mode).toBe('manual');
    expect(one.ran().results.map((r) => r.check)).toEqual(['stryker-net']);
  });

  test('! exclusions: an excluded file is not mutated, nothing left is SKIP, and a path still mutates it', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) }, { criticalPaths: ['app/src/**', '!**/Crud/**'] });
    repo.write('app/src/Demo.Core/Crud/Repo.cs', '// crud\n');
    repo.commitAll('crud');
    const scoped = await repo.gate(['mutate']);
    expect(scoped.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs'] } });
    const all = await repo.gate(['mutate', '--all']);
    expect(all.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs'] } });
    const path = await repo.gate(['mutate', 'app/src/Demo.Core/Crud']);
    expect(path.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Crud/Repo.cs'] } });
    for (const run of [all, path]) expectNothingNotMutated(run, 'stryker-net');

    repo.configure((config) => {
      config.criticalPaths = ['!**/Demo.Core/**'];
    });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'SKIP', skipReason: 'no critical-path source file changed in the .NET stack' });
  });

  test('with no argument it mutates the critical-path files changed in scope', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    const run = await repo.gate(['mutate']);
    expect(run.result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs'], target: 'critical paths changed in scope' } });
    expectNothingNotMutated(run, 'stryker-net');
  });

  test('changed source files outside criticalPaths: one note line with the count, listed in the result, status untouched', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Survived')], exit: 2 }) }, { criticalPaths: ['app/src/Demo.Core/Calc.cs'] });
    repo.write('app/src/Demo.Core/Crud/Repo.cs', '// crud\n');
    repo.write('app/src/Demo.Core/Crud/Dto.cs', '// dto\n');
    repo.write('app/src/Demo.Core/Crud/README.md', 'docs\n');
    repo.commitAll('crud');
    const run = await repo.gate(only('stryker-net'));
    expect(run.result('stryker-net')).toMatchObject({
      status: 'FAIL',
      notes: ['not mutated (outside criticalPaths): 2 files'],
      details: { files: ['app/src/Demo.Core/Calc.cs'], notMutated: ['app/src/Demo.Core/Crud/Dto.cs', 'app/src/Demo.Core/Crud/Repo.cs'] },
    });
    expect(run.output.split('\n').filter((l) => l.includes('not mutated'))).toEqual(['      note: not mutated (outside criticalPaths): 2 files']);

    repo.configure((config) => {
      config.criticalPaths = ['!**/Demo.Core/**'];
    });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'SKIP',
      notes: ['not mutated (outside criticalPaths): 3 files'],
      details: { notMutated: ['app/src/Demo.Core/Calc.cs', 'app/src/Demo.Core/Crud/Dto.cs', 'app/src/Demo.Core/Crud/Repo.cs'] },
    });
  });

  test('a path that holds source of another stack only is SKIP naming the path', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet() }, { stacks: { dotnet: { paths: ['app'], solution: 'app/Demo.slnx' }, typescript: { paths: ['web'] } } });
    repo.write('web/src/app.ts', 'export const one = 1;\n');
    expect((await repo.gate(['mutate', 'web/src/app.ts'])).result('stryker-net')).toMatchObject({
      status: 'SKIP',
      toolVersion: 'dotnet-stryker 5.0.0',
      skipReason: 'web/src/app.ts holds no .NET source file',
    });
  });

  test('--require blocks on a mutation check that SKIPs', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [] }) });
    const { code, output, ran } = await repo.gate(['mutate', '--require', 'stryker-net']);
    expect(code).toBe(1);
    expect(output.split('\n')).toContain('BLOCK stryker-net was required but SKIPped: 1 file in scope, but Stryker.NET produced no mutant to test (0 evaluated)');
    expect(ran().required).toEqual(['stryker-net']);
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
 * given mutants for every file in `mutate`. `key` is a JS expression of `f` (the mutate entry)
 * that names the file in the report; `log` (stdout, no newline) and `stderr` are printed first;
 * `report` is written as the report's text in place of the report.
 * @param {{ mutants?: object[], exit?: number, key?: string, log?: string, stderr?: string, report?: string }} o
 */
const strykerJs = (o = {}) => `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
${o.log === undefined ? '' : `process.stdout.write(${JSON.stringify(o.log)});`}
${o.stderr === undefined ? '' : `process.stderr.write(${JSON.stringify(o.stderr)});`}
const config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
const report = { schemaVersion: '2', thresholds: { high: config.thresholds.high, low: config.thresholds.low },
  files: Object.fromEntries(config.mutate.map((f) => [${o.key ?? 'f'}, { language: 'typescript', source: '', mutants: ${JSON.stringify(o.mutants ?? [])} }])) };
fs.mkdirSync(path.dirname(config.jsonReporter.fileName), { recursive: true });
fs.writeFileSync(config.jsonReporter.fileName, ${o.report === undefined ? 'JSON.stringify(report)' : JSON.stringify(o.report)});
process.exit(${o.exit ?? 0});`;

/**
 * A fake StrykerJS that writes no report: it prints `log` and exits with `exit`, as StrykerJS
 * does when its dry run finds nothing to test.
 * @param {string} log @param {number} [exit]
 */
const reportless = (log, exit = 1) => `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
console.log(${JSON.stringify(log)});
process.exit(${exit});`;

describe('stryker-js', () => {
  const LOCKED = { '@stryker-mutator/core': '10.1.1', '@stryker-mutator/vitest-runner': '10.1.1', vitest: '2.1.8' };
  /** @param {Record<string, string>} tools @param {Record<string, string>} [locked] @param {string} [pkg] */
  function jsRepo(tools, locked = LOCKED, pkg = 'web') {
    return packagesRepo(tools, { locked, packages: [pkg] });
  }

  /** The StrykerJS config the last stryker run was given. @param {ReturnType<typeof gateRepo>} repo */
  const writtenConfig = (repo) => parseJson(readFileSync(repo.lastCall('stryker')[1], 'utf8'));

  /**
   * A repo with a TypeScript package per entry of `packages`, on a feature branch that changes
   * `changes` (default: each package's src/app.ts).
   * @param {Record<string, string>} tools
   * @param {{ locked?: Record<string, string>, packages?: string[], changes?: string[] }} [o]
   */
  function packagesRepo(tools, o = {}) {
    const packages = o.packages ?? ['web'];
    const repo = gateRepo({ tools, config: { stacks: { typescript: { paths: packages } } } });
    for (const pkg of packages) tsPackage(repo, pkg, o.locked ?? LOCKED);
    repo.commitAll(packages.join(', '));
    repo.git('checkout', '-q', '-b', 'feature');
    for (const file of o.changes ?? packages.map((pkg) => `${pkg}/src/app.ts`)) repo.write(file, 'export const one = () => 1;\n');
    repo.commitAll('change');
    return repo;
  }

  /**
   * A web package run with sandbox "repo", whose installed Vitest runner has the given
   * package.json fields and files (path under the runner -> content).
   * @param {Record<string, unknown>} fields @param {Record<string, string>} [files]
   */
  async function sandboxRun(fields, files = {}) {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    const runner = 'web/node_modules/@stryker-mutator/vitest-runner';
    repo.write(`${runner}/package.json`, JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', ...fields }));
    for (const [file, content] of Object.entries(files)) repo.write(`${runner}/${file}`, content);
    repo.configure((config) => {
      config.checks = { 'stryker-js': { sandbox: 'repo' } };
    });
    const { result } = await repo.gate(only('stryker-js'));
    return { repo, result: result('stryker-js'), runner: join(repo.root, runner) };
  }

  /**
   * The StrykerJS config the runner writes for a sandbox "repo" run over the package, with the
   * given other stacks.
   * @param {{ pkg?: string, python?: string[], dotnet?: string[] }} o
   */
  async function repoSandboxConfig(o) {
    const pkg = o.pkg ?? 'web';
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) }, LOCKED, pkg);
    repo.write(`${pkg}/node_modules/@stryker-mutator/vitest-runner/package.json`, JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', main: 'index.js' }));
    repo.write(`${pkg}/node_modules/@stryker-mutator/vitest-runner/index.js`, 'export const strykerPlugins = [];\n');
    repo.configure((config) => {
      config.checks = { 'stryker-js': { sandbox: 'repo' } };
      if (o.python) config.stacks.python = { paths: o.python };
      if (o.dotnet) config.stacks.dotnet = { paths: o.dotnet, solution: 'Demo.slnx' };
    });
    const { result } = await repo.gate(only('stryker-js'));
    expect(result('stryker-js')).toMatchObject({ status: 'PASS' });
    return /** @type {{ ignorePatterns: string[] }} */ (writtenConfig(repo));
  }

  test('writes a Vitest-runner config at 100/100/100 for the changed files and passes when all are killed', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    const { result } = await repo.gate(only('stryker-js'));
    expect(result('stryker-js')).toMatchObject({
      status: 'PASS',
      toolVersion: '@stryker-mutator/core 10.1.1, @stryker-mutator/vitest-runner 10.1.1',
      details: { files: ['web/src/app.ts'], counts: { killed: 1, survived: 0 } },
    });
    const [run, configFile] = repo.lastCall('stryker');
    expect(run).toBe('run');
    const config = parseJson(readFileSync(configFile, 'utf8'));
    expect(config).toMatchObject({ testRunner: 'vitest', mutate: ['src/app.ts'], thresholds: { high: 100, low: 100, break: 100 }, reporters: arrayContaining(['json']) });
    // StrykerJS must not add // @ts-nocheck or remove // @ts-… directives in the sandbox copies.
    expect(config).toHaveProperty('disableTypeChecks', false);
    // Vitest in forks, as `vitest run` does, not StrykerJS's default threads (see vitestOption).
    expect(config).toHaveProperty('vitest', { pool: 'forks' });
    // The package sandbox copies only the package: nothing to leave out.
    expect(config).not.toHaveProperty('ignorePatterns');
    // The dry run may take the check's whole budget (7200 s by default), not StrykerJS's 5 minutes.
    expect(config).toHaveProperty('dryRunTimeoutMinutes', 120);
  });

  test.each([
    [600, 10],
    [90, 2],
  ])("with timeoutSeconds %i the dry run's timeout is %i minutes", async (timeoutSeconds, minutes) => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    repo.configure((config) => {
      config.checks = { 'stryker-js': { timeoutSeconds } };
    });
    await repo.gate(only('stryker-js'));
    expect(writtenConfig(repo)).toHaveProperty('dryRunTimeoutMinutes', minutes);
  });

  test("concurrency is passed to StrykerJS when the policy sets it, and left to StrykerJS's default otherwise", async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    await repo.gate(only('stryker-js'));
    expect(writtenConfig(repo)).not.toHaveProperty('concurrency');
    repo.configure((config) => {
      config.checks = { 'stryker-js': { concurrency: 4 } };
    });
    await repo.gate(only('stryker-js'));
    expect(writtenConfig(repo)).toHaveProperty('concurrency', 4);
  });

  test('sandbox "repo" runs from the repo root, so tests may import files outside the package', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/package.json', JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', exports: { '.': './dist/src/index.js' } }));
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js', 'export const strykerPlugins = [];\n');
    repo.configure((config) => {
      config.checks = { 'stryker-js': { sandbox: 'repo', vitestConfig: 'vitest.mutation.config.ts' } };
      config.stacks.python = { paths: ['tools'] };
      config.stacks.dotnet = { paths: ['app'], solution: 'app/Demo.slnx' };
    });
    const { result } = await repo.gate(only('stryker-js'));
    expect(result('stryker-js')).toMatchObject({ status: 'PASS', details: { files: ['web/src/app.ts'] } });
    const written = writtenConfig(repo);
    expect(written).toMatchObject({
      mutate: ['web/src/app.ts'],
      plugins: [join(repo.root, 'web/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js').replaceAll('\\', '/')],
      // Stryker reads these as .gitignore lines: anchored, so only the folders at the repo root go.
      ignorePatterns: ['/app', '/tools', '/.metrics/quality-gates', '**/bin', '**/obj'],
    });
    expect(written).toHaveProperty('vitest', { pool: 'forks', configFile: 'web/vitest.mutation.config.ts' });
    expect(written).toHaveProperty('dryRunTimeoutMinutes', 120);
  });

  test('sandbox "repo" keeps a stack at the root, or one holding the package, in the copy', async () => {
    const written = await repoSandboxConfig({ pkg: 'apps/web', python: ['.', 'tools'], dotnet: ['apps'] });
    expect(written.ignorePatterns).toEqual(['/tools', '/.metrics/quality-gates', '**/bin', '**/obj']);
  });

  test('sandbox "repo" excludes a stack path with .gitignore syntax in it as that literal name', async () => {
    const written = await repoSandboxConfig({ python: ['lib[1]', '!keep', '#notes', 'a{b,c}', '+(x)'] });
    expect(written.ignorePatterns).toEqual(['/lib\\[1\\]', '/\\!keep', '/\\#notes', '/a\\{b,c\\}', '/\\+\\(x\\)', '/.metrics/quality-gates', '**/bin', '**/obj']);
  });

  test('sandbox "repo" with a Vitest runner whose package.json names no usable entry is ERROR saying so', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] }) });
    repo.write('web/node_modules/@stryker-mutator/vitest-runner/package.json', JSON.stringify({ name: '@stryker-mutator/vitest-runner', version: '10.1.1', exports: { '.': { require: './dist/index.cjs' } } }));
    repo.configure((config) => {
      config.checks = { 'stryker-js': { sandbox: 'repo' } };
    });
    expect(outcome((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual(
      wholeOutcome({
        status: 'ERROR',
        error: `@stryker-mutator/vitest-runner's package.json has no import or default entry for "." in exports (${join(repo.root, 'web', 'node_modules', '@stryker-mutator', 'vitest-runner', 'package.json')})`,
      }),
    );
  });

  test('exit 1 with a survivor FAILs', async () => {
    const survived = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1 }) });
    expect((await survived.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'FAIL', findings: [{ file: 'web/src/app.ts', line: 1 }] });
  });

  test('without the Vitest runner in the lock file it is ERROR naming the install', async () => {
    const repo = jsRepo({ stryker: strykerJs() }, { '@stryker-mutator/core': '10.1.1', vitest: '2.1.8' });
    expect(outcome((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual(wholeOutcome({ status: 'ERROR', error: '@stryker-mutator/vitest-runner is not installed (not in the lock file). Install: add it to web (npm install --save-dev @stryker-mutator/vitest-runner) and commit the lock file' }));
  });

  const KILLED = strykerJs({ mutants: [mutant('Killed', 1, 'ArrowFunction')] });
  const ZERO_MUTANTS = (/** @type {number} */ n) => reportless(`INFO Instrumenter Instrumented ${n} source file(s) with 0 mutant(s)`);
  const TOOL_VERSION = '@stryker-mutator/core 10.1.1, @stryker-mutator/vitest-runner 10.1.1';
  const SCOPE = 'critical paths changed in scope';
  /** A package's details after a run with the given mutant counts. @param {string} pkg @param {Record<string, number>} counts */
  const ranDetails = (pkg, counts) => ({
    package: pkg,
    widened: null,
    files: [`${pkg}/src/app.ts`],
    counts: { killed: 0, survived: 0, noCoverage: 0, timeout: 0, compileError: 0, runtimeError: 0, ignored: 0, pending: 0, ...counts },
    newSuppressions: [],
    suppressions: 0,
  });
  /**
   * The parts of a check result a test pins; timings and the run folder vary per run. The run
   * report writes a field the outcome left out as null, so null fields are left out here.
   * @param {Record<string, unknown>} r
   */
  const pinned = (r) =>
    Object.fromEntries(['status', 'toolVersion', 'findings', 'error', 'skipReason', 'details'].flatMap((k) => (r[k] === null || r[k] === undefined ? [] : [[k, r[k]]])));
  /** The package folder and mutate list of each StrykerJS run, from the configs it was given. @param {import('./support/gate-repo.mjs').GateRepo} repo */
  const runs = (repo) =>
    repo
      .calls('stryker')
      .filter(([command]) => command === 'run')
      .map(([, configFile]) => ({ folder: basename(dirname(configFile)), mutate: /** @type {{ mutate: string[] }} */ (parseJson(readFileSync(configFile, 'utf8'))).mutate }));

  test('a Vitest runner at another version than core is ERROR naming both', async () => {
    const repo = jsRepo({ stryker: KILLED }, { ...LOCKED, '@stryker-mutator/vitest-runner': '10.1.2' });
    expect(outcome((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual(
      wholeOutcome({ status: 'ERROR', error: 'web: @stryker-mutator/vitest-runner 10.1.2 does not match @stryker-mutator/core 10.1.1' }),
    );
    expect(runs(repo)).toEqual([]);
  });

  test.each([
    ['a package with nothing to mutate is left out, and the one that ran gives the details', ['web/src/app.ts'], ['web'], ranDetails('web', { killed: 1 })],
    [
      'several packages combine into one outcome with each package in the details',
      undefined,
      ['web', 'api'],
      { packages: [{ status: 'PASS', ...ranDetails('web', { killed: 1 }) }, { status: 'PASS', ...ranDetails('api', { killed: 1 }) }] },
    ],
  ])('%s', async (_, changes, ran, details) => {
    const repo = packagesRepo({ stryker: KILLED }, { packages: ['web', 'api'], changes });
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({ status: 'PASS', toolVersion: TOOL_VERSION, findings: [], details: { target: SCOPE, ...details } });
    expect(runs(repo)).toEqual(ran.map((folder) => ({ folder, mutate: ['src/app.ts'] })));
  });

  test('several packages: the combined reportPath is a report that was written, not the report-less one', async () => {
    // web (listed first) instruments its file with no mutant and writes no report; api writes one.
    const webWritesNone = `if (args[0] === 'run' && path.basename(path.dirname(args[1])) === 'web') { console.log('INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)'); process.exit(0); }`;
    const repo = packagesRepo({ stryker: `${webWritesNone}\n${KILLED}` }, { packages: ['web', 'api'] });
    expect(await jsOutcome(repo)).toEqual(
      wholeOutcome({
        status: 'PASS',
        toolVersion: TOOL_VERSION,
        reportPath: matching(/^\.metrics\/quality-gates\/[\d_-]+-manual\/stryker-js\/api\/mutation-report\.json$/),
        details: { target: SCOPE, packages: [{ status: 'SKIP', ...ranDetails('web', {}) }, { status: 'PASS', ...ranDetails('api', { killed: 1 }) }] },
      }),
    );
  });

  test.each([
    ['nothing in the TypeScript stack changed in scope', ['--mode', 'manual', '--only', 'stryker-js'], 'no critical-path source file changed in the TypeScript stack'],
    ['the mutate path holds source of another stack only', ['mutate', 'app/src/Demo.Core/Calc.cs'], 'app/src/Demo.Core/Calc.cs holds no TypeScript source file'],
  ])('SKIP when %s', async (_, argv, skipReason) => {
    const repo = packagesRepo({ stryker: KILLED }, { changes: ['app/src/Demo.Core/Calc.cs'] });
    repo.configure((config) => {
      config.stacks.dotnet = { paths: ['app'], solution: 'app/Demo.slnx' };
    });
    expect(pinned((await repo.gate(argv)).result('stryker-js'))).toEqual({ status: 'SKIP', toolVersion: TOOL_VERSION, findings: [], skipReason });
    expect(runs(repo)).toEqual([]);
  });

  test('! exclusions: an excluded changed file is not mutated; a list that leaves nothing critical is SKIP', async () => {
    const repo = packagesRepo({ stryker: KILLED }, { changes: ['web/src/app.ts', 'web/src/crud/user.ts'] });
    repo.configure((config) => {
      config.criticalPaths = ['!**/crud/**'];
    });
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'PASS', details: { files: ['web/src/app.ts'] } });
    expect(runs(repo)).toEqual([{ folder: 'web', mutate: ['src/app.ts'] }]);

    repo.configure((config) => {
      config.criticalPaths = ['web/**', '!web/src/**'];
    });
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({
      status: 'SKIP',
      toolVersion: TOOL_VERSION,
      findings: [],
      skipReason: 'no critical-path source file changed in the TypeScript stack',
      details: { notMutated: ['web/src/app.ts', 'web/src/crud/user.ts'] },
    });
  });

  test('changed source files outside criticalPaths: a note with the count and the files in the result, across packages, widened or not', async () => {
    const changes = ['web/src/app.ts', 'web/src/crud/user.ts', 'api/src/app.ts', 'api/src/crud/order.ts', 'api/src/crud/order.test.ts'];
    const repo = packagesRepo({ stryker: KILLED }, { packages: ['web', 'api'], changes });
    repo.configure((config) => {
      config.criticalPaths = ['!**/crud/**'];
    });
    const run = await repo.gate(only('stryker-js'));
    expect(run.result('stryker-js')).toMatchObject({
      status: 'PASS',
      notes: ['not mutated (outside criticalPaths): 2 files'],
      details: {
        packages: [
          { package: 'web', widened: null },
          { package: 'api', widened: 'test file changed: api/src/crud/order.test.ts' },
        ],
        notMutated: ['api/src/crud/order.ts', 'web/src/crud/user.ts'],
      },
    });
    expect(run.output).toContain('      note: not mutated (outside criticalPaths): 2 files');

    repo.configure((config) => {
      config.criticalPaths = ['**'];
    });
    const none = await repo.gate(only('stryker-js'));
    expect(none.result('stryker-js').status).toBe('PASS');
    expectNothingNotMutated(none, 'stryker-js');
  });

  test('--all prints no not-mutated line', async () => {
    const repo = packagesRepo({ stryker: KILLED }, { changes: ['web/src/app.ts', 'web/src/crud/user.ts'] });
    repo.configure((config) => {
      config.criticalPaths = ['!**/crud/**'];
    });
    const run = await repo.gate(['mutate', '--all']);
    expect(run.result('stryker-js').status).toBe('PASS');
    expectNothingNotMutated(run, 'stryker-js');
  });

  const REPORT = matching(/^\.metrics\/quality-gates\/[\d_-]+-manual\/stryker-js\/web\/mutation-report\.json$/);
  /** The stryker-js outcome of a manual run. @param {import('./support/gate-repo.mjs').GateRepo} repo */
  const jsOutcome = async (repo) => outcome((await repo.gate(only('stryker-js'))).result('stryker-js'));

  test.each([
    ['an exit code other than 0 or 1 quotes the output', strykerJs({ exit: 2, log: 'boom', stderr: 'bad' }), { error: 'web: StrykerJS exited 2: boom\nbad', details: { target: SCOPE } }],
    ['exit 1 without a survivor', strykerJs({ mutants: [mutant('Killed', 1)], exit: 1 }), { error: 'StrykerJS exited 1 without a survivor; see command.log', details: { target: SCOPE, package: 'web', widened: null } }],
    ['a report that is not JSON', strykerJs({ report: '', log: 'boom' }), { error: 'web: StrykerJS report cannot be read: Unexpected end of JSON input', details: { target: SCOPE } }],
    ['no report and no instrumenter line', reportless('boom', 0), { error: 'web: StrykerJS wrote no report (exit 0): boom', details: { target: SCOPE }, reportPath: null }],
    [
      'a mutant without a location',
      strykerJs({ mutants: [{ id: '1Survived', mutatorName: 'ArrowFunction', status: 'Survived' }], exit: 1 }),
      { error: 'web: StrykerJS report cannot be read: /files/src~1app.ts/mutants/0/location: is missing in {"id":"1Survived","mutatorName":"ArrowFunction","status":"Survived"}', details: { target: SCOPE } },
    ],
  ])('%s is ERROR', async (_, stryker, expected) => {
    expect(await jsOutcome(jsRepo({ stryker }))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: TOOL_VERSION, reportPath: REPORT, ...expected }));
  });

  test('a report-less run passes the instrumented file count on to the mutation module, which judges it', async () => {
    const repo = packagesRepo({ stryker: ZERO_MUTANTS(1) }, { changes: ['web/src/app.ts', 'web/src/other.ts'] });
    expect(await jsOutcome(repo)).toEqual(
      wholeOutcome({
        status: 'ERROR',
        toolVersion: TOOL_VERSION,
        error: 'StrykerJS instrumented 1 of 2 planned files: the mutate selection missed some',
        details: { target: SCOPE, package: 'web', widened: null },
      }),
    );
  });

  test('a run that says it found no mutant and still writes a report is SKIP, pointing at the report', async () => {
    const stryker = strykerJs({ log: 'INFO Instrumenter Instrumented 1 source file(s) with 0 mutant(s)\n' });
    expect(await jsOutcome(jsRepo({ stryker }))).toEqual(
      wholeOutcome({
        status: 'SKIP',
        toolVersion: TOOL_VERSION,
        reportPath: REPORT,
        skipReason: '1 file in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { target: SCOPE, ...ranDetails('web', {}) },
      }),
    );
  });

  test('a report-less run that instrumented every planned file with no mutant is SKIP', async () => {
    expect(await jsOutcome(jsRepo({ stryker: ZERO_MUTANTS(1) }))).toEqual(
      wholeOutcome({
        status: 'SKIP',
        toolVersion: TOOL_VERSION,
        skipReason: '1 file in scope, but StrykerJS produced no mutant to test (0 evaluated)',
        details: { target: SCOPE, ...ranDetails('web', {}) },
      }),
    );
  });

  test('an absolute file key inside the repo is read as the repo file', async () => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1, key: 'path.join(process.cwd(), f)' }) });
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({
      status: 'FAIL',
      toolVersion: TOOL_VERSION,
      findings: [{ file: 'web/src/app.ts', line: 1, message: 'Survived: ArrowFunction mutant at 1:4', mutator: 'ArrowFunction' }],
      details: { target: SCOPE, ...ranDetails('web', { survived: 1 }) },
    });
  });

  test('an absolute file key outside the repo is kept as it is, so the requested file is not in the report', async () => {
    const key = "path.join(path.parse(process.cwd()).root, 'elsewhere', f)";
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1, key }) });
    expect(await jsOutcome(repo)).toEqual(
      wholeOutcome({
        status: 'ERROR',
        toolVersion: TOOL_VERSION,
        reportPath: REPORT,
        error: 'web/src/app.ts is not in the report: wrong file selection, or the file belongs to nothing StrykerJS mutated',
        details: { target: SCOPE, package: 'web', widened: null },
      }),
    );
  });

  test.each([
    ['exports as a string', { exports: './dist/main.js' }, 'dist/main.js'],
    ['an import condition for "."', { exports: { '.': { import: './esm/index.js', default: './lib/index.js' } } }, 'esm/index.js'],
    ['a default condition for "."', { exports: { '.': { require: './cjs/index.cjs', default: './lib/index.js' } } }, 'lib/index.js'],
    ['main, when there are no exports', { main: 'lib/main.js' }, 'lib/main.js'],
    ['no exports and no main, so index.js', {}, 'index.js'],
  ])('sandbox "repo" loads the Vitest runner from %s', async (_, fields, entry) => {
    const { repo, result, runner } = await sandboxRun(fields, { [entry]: 'export const strykerPlugins = [];\n' });
    expect(result).toMatchObject({ status: 'PASS' });
    expect(writtenConfig(repo)).toMatchObject({ plugins: [join(runner, entry).replaceAll('\\', '/')] });
  });

  test.each([
    ['an exports "." that names no entry (package.json reading drops a number)', { exports: { '.': 5 } }, (/** @type {string} */ runner) => `@stryker-mutator/vitest-runner's package.json has no import or default entry for "." in exports (${join(runner, 'package.json')})`],
    ['an exports that is neither a string nor an object, which package.json reading refuses', { exports: 5, main: 'lib/main.js' }, (/** @type {string} */ runner) => `${join(runner, 'package.json')} cannot be read: /exports: must be string or object in 5`],
    ['a main file that does not exist', { main: './gone.js' }, (/** @type {string} */ runner) => `@stryker-mutator/vitest-runner's entry ./gone.js does not exist in ${runner}. Run: npm ci`],
  ])('sandbox "repo" with %s is ERROR saying so', async (_, fields, error) => {
    const { result, runner } = await sandboxRun(fields);
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error: error(runner) }));
  });
});
