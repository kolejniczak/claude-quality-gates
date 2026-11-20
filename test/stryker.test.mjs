import { appendFileSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { gateRepo, tsPackage } from './support/gate-repo.mjs';
import { anyOf, arrayContaining, matching } from './support/match.mjs';

const MANIFEST = JSON.stringify({ version: 1, isRoot: true, tools: { 'dotnet-stryker': { version: '5.0.0', commands: ['dotnet-stryker'] } } });

/**
 * A fake Stryker.NET: prints its banner, then writes a mutation-testing-elements report with the
 * given mutants for every file it was asked to mutate (`-m **\/<path>`). `version: null` prints no
 * banner; `report` is written as the report's text in place of the report.
 * @param {{ mutants?: object[], exit?: number, thresholds?: object, files?: string[] | null, version?: string | null, extra?: Record<string, object[]>, report?: string }} o
 */
const strykerNet = (o = {}) => `${o.version === null ? '' : `console.log('Version: ${o.version ?? '5.0.0'}');`}
const globs = args.flatMap((a, i) => (args[i - 1] === '-m' ? [a] : []));
const files = ${JSON.stringify(o.files ?? null)} ?? globs.map((g) => g.replace(/^\\*\\*\\//, ''));
const report = { schemaVersion: '2', thresholds: ${JSON.stringify(o.thresholds ?? { high: 100, low: 100 })},
  files: Object.fromEntries([...files.map((f) => [f, ${JSON.stringify(o.mutants ?? [])}]), ...Object.entries(${JSON.stringify(o.extra ?? {})})]
    .map(([f, mutants]) => [path.join(process.cwd(), '..', f), { language: 'cs', source: '', mutants }])) };
const out = path.join(arg('-O'), 'reports');
fs.mkdirSync(out, { recursive: true });
${o.exit === 1 ? '' : `fs.writeFileSync(path.join(out, 'mutation-report.json'), ${o.report === undefined ? 'JSON.stringify(report)' : JSON.stringify(o.report)});`}
process.exit(${o.exit ?? 0});`;

const mutant = (/** @type {string} */ status, line = 12, mutatorName = 'Equality') => ({ id: `${line}${status}`, mutatorName, status, location: { start: { line, column: 4 }, end: { line, column: 9 } } });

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

  test('a Stryker error (exit 1, no report) is ERROR', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ exit: 1 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/exited 1/) });
  });

  test('a requested file that is not in the report is ERROR: wrong file selection', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], files: ['app/src/Demo.Core/Other.cs'] }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/app\/src\/Demo\.Core\/Calc\.cs is not in the report/) });
  });

  test('a file outside the plan with tested mutants is ERROR; one with only compile errors or ignored mutants is fine', async () => {
    const wide = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { 'app/src/Demo.Core/Other.cs': [mutant('Killed', 3)] } }) });
    expect((await wide.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/Other.cs has tested mutants but was not asked for/) });
    const filtered = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { 'app/src/Demo.Core/Other.cs': [mutant('CompileError', 3), mutant('Ignored', 4)] } }) });
    expect((await filtered.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({ status: 'PASS' });
  });

  test('a report whose thresholds are not 100 is ERROR: the config was not applied', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], thresholds: { high: 80, low: 60 } }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/thresholds high 80, low 60/) });
  });

  test('a survivor without a location is ERROR, not a finding at "undefined"', async () => {
    const noLocation = { id: '12Survived', mutatorName: 'Equality', status: 'Survived' };
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [noLocation], exit: 2 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/^Stryker\.NET's report is malformed: \/files\/.+\/mutants\/0\/location: is missing in \{"id":"12Survived","mutatorName":"Equality","status":"Survived"\}$/) });
  });

  test('exit 0 with a survivor is ERROR: the break threshold did not apply', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Survived')], exit: 0 }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/exited 0 with 1 survivor/) });
  });

  test('a banner version other than the manifest pin is ERROR', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], version: '4.8.0' }) });
    const { result } = await repo.gate(only('stryker-net'));
    expect(result('stryker-net')).toMatchObject({ status: 'ERROR', error: matching(/reports version 4\.8\.0.*pins 5\.0\.0/) });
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
    expect((await unpinned.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'ERROR',
      error: matching(/dotnet-stryker is not installed.*dotnet tool install dotnet-stryker --version 5\.0\.0/),
    });
  });

  test('no version banner is ERROR naming the version as (none)', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], version: null }) });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'ERROR',
      error: 'Stryker.NET reports version (none), but the tool manifest pins 5.0.0',
    });
  });

  test('a report that is not JSON is ERROR naming the exit code and the parse error', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ report: '' }) });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'ERROR',
      error: 'Stryker.NET report cannot be read (exit 0): Unexpected end of JSON input',
    });
  });

  test('a report file outside the repo keeps its own path in the error', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')], extra: { '../outside/Other.cs': [mutant('Killed', 3)] } }) });
    expect((await repo.gate(only('stryker-net'))).result('stryker-net')).toMatchObject({
      status: 'ERROR',
      error: `${join(repo.root, '..', 'outside', 'Other.cs')} has tested mutants but was not asked for: the file selection is wider than planned`,
    });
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
    expect(await unconfiguredResult({ dotnet: false })).toMatchObject({
      status: 'ERROR',
      error: 'dotnet is not installed (not found on PATH). Install: the .NET SDK: https://dotnet.microsoft.com/download',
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
    expect(one.ran().mode).toBe('manual');
    expect(one.ran().results.map((r) => r.check)).toEqual(['stryker-net']);
  });

  test('with no argument it mutates the critical-path files changed in scope', async () => {
    const repo = netRepo({ 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) });
    const { result } = await repo.gate(['mutate']);
    expect(result('stryker-net')).toMatchObject({ status: 'PASS', details: { files: ['app/src/Demo.Core/Calc.cs'], target: 'critical paths changed in scope' } });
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
 * that names the file in the report; `log` is printed first.
 * @param {{ mutants?: object[], exit?: number, key?: string, log?: string }} o
 */
const strykerJs = (o = {}) => `if (args.includes('--version')) { console.log('10.1.1'); process.exit(0); }
${o.log === undefined ? '' : `console.log(${JSON.stringify(o.log)});`}
const config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
const report = { schemaVersion: '2', thresholds: { high: config.thresholds.high, low: config.thresholds.low },
  files: Object.fromEntries(config.mutate.map((f) => [${o.key ?? 'f'}, { language: 'typescript', source: '', mutants: ${JSON.stringify(o.mutants ?? [])} }])) };
fs.mkdirSync(path.dirname(config.jsonReporter.fileName), { recursive: true });
fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify(report));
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
    return /** @type {{ ignorePatterns: string[] }} */ (parseJson(readFileSync(repo.lastCall('stryker')[1], 'utf8')));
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
    // The package sandbox copies only the package: nothing to leave out.
    expect(config).not.toHaveProperty('ignorePatterns');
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
    const written = parseJson(readFileSync(repo.lastCall('stryker')[1], 'utf8'));
    expect(written).toMatchObject({
      mutate: ['web/src/app.ts'],
      vitest: { configFile: 'web/vitest.mutation.config.ts' },
      plugins: [join(repo.root, 'web/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js').replaceAll('\\', '/')],
      // Stryker reads these as .gitignore lines: anchored, so only the folders at the repo root go.
      ignorePatterns: ['/app', '/tools', '/.metrics/quality-gates', '**/bin', '**/obj'],
    });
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
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'ERROR',
      error: matching(/@stryker-mutator\/vitest-runner's package\.json has no import or default entry for "\." in exports/),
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
      error: matching(/StrykerJS instrumented 1 of 2 planned files/),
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
      findings: [{ file: 'web/src/app.ts', line: 1, message: matching(/disables all mutators/) }],
    });
  });

  test('exit 1 with a survivor FAILs; exit 1 without one is ERROR', async () => {
    const survived = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1 }) });
    expect((await survived.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'FAIL', findings: [{ file: 'web/src/app.ts', line: 1 }] });
    const broken = jsRepo({ stryker: strykerJs({ mutants: [mutant('Killed', 1)], exit: 1 }) });
    expect((await broken.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({ status: 'ERROR', error: matching(/exited 1 without a survivor/) });
  });

  test('without the Vitest runner in the lock file it is ERROR naming the install', async () => {
    const repo = jsRepo({ stryker: strykerJs() }, { '@stryker-mutator/core': '10.1.1', vitest: '2.1.8' });
    expect((await repo.gate(only('stryker-js'))).result('stryker-js')).toMatchObject({
      status: 'ERROR',
      error: matching(/@stryker-mutator\/vitest-runner is not installed.*npm install --save-dev @stryker-mutator\/vitest-runner/),
    });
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
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({
      status: 'ERROR',
      findings: [],
      error: 'web: @stryker-mutator/vitest-runner 10.1.2 does not match @stryker-mutator/core 10.1.1',
    });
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

  test('an exit code other than 0 or 1 is ERROR with the output', async () => {
    const repo = jsRepo({ stryker: strykerJs({ exit: 2, log: 'boom' }) });
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({ status: 'ERROR', toolVersion: TOOL_VERSION, findings: [], error: 'web: StrykerJS exited 2: boom', details: { target: SCOPE } });
  });

  test('no report and no instrumenter line is ERROR saying the report cannot be read', async () => {
    const repo = jsRepo({ stryker: reportless('boom', 0) });
    const outcome = (await repo.gate(only('stryker-js'))).result('stryker-js');
    const report = join(repo.root, String(outcome.reportPath));
    expect(pinned(outcome)).toEqual({
      status: 'ERROR',
      toolVersion: TOOL_VERSION,
      findings: [],
      error: `web: StrykerJS report cannot be read (exit 0): ENOENT: no such file or directory, open '${report}'. boom`,
      details: { target: SCOPE },
    });
  });

  test('the zero-mutant SKIP counts the files and lists the new suppressions', async () => {
    const repo = packagesRepo({ stryker: ZERO_MUTANTS(2) }, { changes: ['web/src/app.ts', 'web/src/other.ts'] });
    repo.write('web/src/app.ts', '// Stryker disable next-line ArrowFunction: the factory runs once\nexport const one = () => 1;\n');
    repo.commitAll('suppress');
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({
      status: 'SKIP',
      toolVersion: TOOL_VERSION,
      findings: [],
      skipReason: '2 files in scope, but StrykerJS instrumented 0 mutants (0 evaluated)',
      details: {
        target: SCOPE,
        package: 'web',
        files: ['web/src/app.ts', 'web/src/other.ts'],
        newSuppressions: ['web/src/app.ts:1 ArrowFunction: the factory runs once'],
      },
    });
  });

  test.each([
    [
      'inside the repo is read as the repo file',
      'path.join(process.cwd(), f)',
      {
        status: 'FAIL',
        findings: [{ file: 'web/src/app.ts', line: 1, message: 'Survived: ArrowFunction mutant at 1:4', mutator: 'ArrowFunction' }],
        details: { target: SCOPE, ...ranDetails('web', { survived: 1 }) },
      },
    ],
    [
      'outside the repo is kept as it is',
      "path.join(path.parse(process.cwd()).root, 'elsewhere', f)",
      {
        status: 'ERROR',
        findings: [],
        error: 'web/src/app.ts is not in the report: wrong file selection, or the file belongs to nothing StrykerJS mutated',
        details: { target: SCOPE, package: 'web', widened: null },
      },
    ],
  ])('an absolute file key %s', async (_, key, expected) => {
    const repo = jsRepo({ stryker: strykerJs({ mutants: [mutant('Survived', 1, 'ArrowFunction')], exit: 1, key }) });
    expect(pinned((await repo.gate(only('stryker-js'))).result('stryker-js'))).toEqual({ toolVersion: TOOL_VERSION, ...expected });
  });

  test.each([
    ['exports as a string', { exports: './dist/main.js' }, 'dist/main.js'],
    ['an import condition for "."', { exports: { '.': { import: './esm/index.js', default: './lib/index.js' } } }, 'esm/index.js'],
    ['a default condition for "."', { exports: { '.': { require: './cjs/index.cjs', default: './lib/index.js' } } }, 'lib/index.js'],
    ['main, since package.json reading drops an exports that is neither a string nor an object', { exports: 5, main: 'lib/main.js' }, 'lib/main.js'],
    ['no exports and no main, so index.js', {}, 'index.js'],
  ])('sandbox "repo" loads the Vitest runner from %s', async (_, fields, entry) => {
    const { repo, result, runner } = await sandboxRun(fields, { [entry]: 'export const strykerPlugins = [];\n' });
    expect(result).toMatchObject({ status: 'PASS' });
    expect(parseJson(readFileSync(repo.lastCall('stryker')[1], 'utf8'))).toMatchObject({ plugins: [join(runner, entry).replaceAll('\\', '/')] });
  });

  test.each([
    ['an exports "." that names no entry (package.json reading drops a number)', { exports: { '.': 5 } }, (/** @type {string} */ runner) => `@stryker-mutator/vitest-runner's package.json has no import or default entry for "." in exports (${join(runner, 'package.json')})`],
    ['a main file that does not exist', { main: './gone.js' }, (/** @type {string} */ runner) => `@stryker-mutator/vitest-runner's entry ./gone.js does not exist in ${runner}. Run: npm ci`],
  ])('sandbox "repo" with %s is ERROR saying so', async (_, fields, error) => {
    const { result, runner } = await sandboxRun(fields);
    expect(pinned(result)).toEqual({ status: 'ERROR', findings: [], error: error(runner) });
  });
});
