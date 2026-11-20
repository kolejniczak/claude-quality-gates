import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { USAGE } from '../runner/cli.mjs';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { anyOf, arrayContaining, matching, objectContaining } from './support/match.mjs';

const NOW = new Date('2026-11-17T12:00:00Z');

const GITLEAKS = {
  clean: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0);`,
  leak: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', File: 'app/src/Demo.Core/Keys.cs', StartLine: 3, Commit: '', Secret: 'REDACTED' }]));
process.exit(2);`,
  leakInDir: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
if (args[0] !== 'dir') { fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', File: args.at(-1), StartLine: 1, Commit: '', Fingerprint: args.at(-1) + ':aws-access-token:1' }]));
process.exit(2);`,
  swallowedError: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
console.error('\\x1b[90m7:01PM\\x1b[0m \\x1b[31mERR\\x1b[0m [git] warning: LF will be replaced by CRLF error="stderr is not empty"');
fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0);`,
  garbage: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), 'not json'); process.exit(0);`,
  noFile: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), JSON.stringify([{ RuleID: 'aws-access-token', Description: 'AWS key', Commit: '' }])); process.exit(2);`,
  slow: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
setTimeout(() => {}, 60000);`,
  old: `console.log('8.18.0');`,
  crash: `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
console.error('fatal: bad revision'); process.exit(1);`,
};

/**
 * A fake gitleaks that writes `report` verbatim as its report, prints `stdout` and exits `code`.
 * @param {string} report @param {number} code @param {string} [stdout]
 */
const gitleaksWrites = (report, code, stdout = '') => `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), ${JSON.stringify(report)}); process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${code};`;

/** A gitleaks report with one leak per field set, each with the fields a test changes. @param {Record<string, unknown>[]} fieldSets */
const leakReport = (...fieldSets) =>
  JSON.stringify(fieldSets.map((fields) => ({ RuleID: 'aws-access-token', Description: 'AWS key', File: 'app/src/Demo.Core/Keys.cs', StartLine: 3, Commit: '', ...fields })));

// Built at run time so this repository never contains the fake key itself.
const FAKE_AWS_KEY = ['AKIA', 'LALEMEL3', '3243OLIB'].join('');

/** @param {object} report @param {number} [code] */
const osvTool = (report, code = 0) => `if (args[0] === '--version') { console.log('osv-scanner version: 2.7.1'); process.exit(0); }
fs.writeFileSync(arg('--output-file'), ${JSON.stringify(JSON.stringify(report))}); process.exit(${code});`;

const VULNERABLE = {
  results: [
    {
      source: { path: 'app/src/Demo.Core/packages.lock.json', type: 'lockfile' },
      packages: [
        {
          package: { name: 'Newtonsoft.Json', version: '12.0.1', ecosystem: 'NuGet' },
          vulnerabilities: [{ id: 'GHSA-5crp-9r3c-p9vr' }],
          groups: [{ ids: ['GHSA-5crp-9r3c-p9vr'], aliases: ['GHSA-5crp-9r3c-p9vr'] }],
        },
      ],
    },
  ],
};

/** @param {object} report @param {number} code */
const jscpdTool = (report, code) => `if (args[0] === '--version') { console.log('jscpd 5.4.2'); process.exit(0); }
fs.mkdirSync(arg('--output'), { recursive: true });
fs.writeFileSync(path.join(arg('--output'), 'jscpd-report.json'), ${JSON.stringify(JSON.stringify(report))}); process.exit(${code});`;

const clone = (/** @type {boolean} */ isNew) => ({
  lines: 12,
  isNew,
  firstFile: { name: 'app/src/Demo.Core/Calc.cs', start: 10, end: 21 },
  secondFile: { name: 'app/src/Demo.Core/Other.cs', start: 3, end: 14 },
});

const COBERTURA = fileURLToPath(new URL('./fixtures/crap/core.cobertura.xml', import.meta.url));
/** A fake `dotnet` whose test run writes the hand-calculated fixture for <repo>/app. */
const dotnetTool = (exitCode = 0) => `if (args[0] === '--version') { console.log('10.0.400'); process.exit(0); }
const out = path.join(arg('--results-directory'), 'run-1');
fs.mkdirSync(out, { recursive: true });
const xml = fs.readFileSync(${JSON.stringify(COBERTURA)}, 'utf8').replaceAll('{ROOT}', path.join(process.cwd(), 'app'));
fs.writeFileSync(path.join(out, 'demo.cobertura.xml'), xml);
console.log(${exitCode} ? 'Failed CalcTests.Halves [12 ms]' : 'Passed!');
process.exit(${exitCode});`;

/** Branch `feature` off main with line `n` of Calc.cs changed and committed. @param {import('./support/gate-repo.mjs').GateRepo} repo @param {number} n */
function changeCalcLine(repo, n) {
  repo.git('checkout', '-q', '-b', 'feature');
  const text = Array.from({ length: 80 }, (_, i) => (i === n - 1 ? '// changed' : `// ${i + 1}`)).join('\n') + '\n';
  repo.write('app/src/Demo.Core/Calc.cs', text);
  repo.commitAll(`change line ${n}`);
}

const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

describe('result contract', () => {
  test('every result carries scope, state, config hash, duration, tool version, notes and report path', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    changeCalcLine(repo, 5);
    const { code, output, result, ran } = await repo.gate(only('gitleaks'));
    const report = ran();
    expect(code).toBe(0);
    const head = repo.git('rev-parse', 'HEAD');
    expect(output).toMatch(/^scope {3}manual: merge-base with main, [0-9a-f]{12}\.\.[0-9a-f]{12}, 1 commit, 1 file$/m);
    expect(result('gitleaks')).toMatchObject({
      status: 'PASS',
      required: true,
      kind: 'change-scoped',
      scope: report.scope,
      stateId: `commit:${head}`,
      configHash: matching(/^[0-9a-f]{64}$/),
      durationMs: anyOf(Number),
      toolVersion: 'gitleaks 8.30.1',
      findings: [],
      notes: [],
      skipReason: null,
      reportPath: matching(/^\.metrics\/quality-gates\/.+-manual\/gitleaks\/gitleaks\.json$/),
    });
  });

  test('a missing tool is ERROR naming the tool and how to install it, and blocks', async () => {
    const repo = gateRepo({ config: { tools: { gitleaks: { command: ['/no/such/dir/gitleaks'] } } } });
    changeCalcLine(repo, 5);
    const { code, result } = await repo.gate(only('gitleaks'));
    expect(code).toBe(1);
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/gitleaks is not installed.*go install/) });
  });

  test('a tool at a version other than the pinned one is ERROR', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.old } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/8\.18\.0 is installed; the plugin pins 8\.30\.1/) });
  });

  test('a timeout is ERROR', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.slow }, config: { checks: { gitleaks: { timeoutSeconds: 1 } } } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/timed out after 1s/) });
  });

  test('a report that cannot be read is ERROR', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.garbage } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/report cannot be read/) });
  });

  test('a leak without a file or line is ERROR, not a finding in ""', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.noFile } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/report cannot be read: a leak without RuleID, File or StartLine/) });
  });

  test('--report-only exits 0 even when a required check blocks', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.leak } });
    changeCalcLine(repo, 5);
    const blocked = await repo.gate(only('gitleaks'));
    const reported = await repo.gate([...only('gitleaks'), '--report-only']);
    expect(blocked.code).toBe(1);
    expect(reported.code).toBe(0);
    expect(reported.ran().verdict).toBe('BLOCK');
    expect(reported.output).toMatch(/^BLOCK/m);
  });

  test('an advisory check does not block', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.leak }, config: { checks: { gitleaks: { required: false } } } });
    changeCalcLine(repo, 5);
    const { code, result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks').status).toBe('FAIL');
    expect(code).toBe(0);
  });

  test('an unknown --only check is refused, not a run of nothing that passes', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const { code, output } = await repo.gate(only('gitleaks,gitleak'));
    expect(code).toBe(2);
    expect(output).toMatch(/unknown check: gitleak/);
  });

  test('lists Python folders as not gated (no recipe)', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean }, config: { stacks: { dotnet: { paths: ['app'], solution: 'app/Demo.slnx' }, python: { paths: ['tools'] } } } });
    changeCalcLine(repo, 5);
    const { output, ran } = await repo.gate(only('gitleaks'));
    const report = ran();
    expect(output).toContain('not gated (no recipe): tools');
    expect(report.notGated).toEqual(['tools']);
  });

  test('refuses to write reports into a folder git does not ignore', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean }, config: { outputDir: 'reports' } });
    const { code, output } = await repo.gate(only('gitleaks'));
    expect(code).toBe(1);
    expect(output).toMatch(/outputDir reports is not gitignored/);
  });

  test('a scope that cannot be computed blocks', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const { code, output } = await repo.gate(['--mode', 'manual', '--base', 'no-such-ref']);
    expect(code).toBe(1);
    expect(output).toMatch(/ERROR scope: --base no-such-ref names no commit/);
  });

  test('a commit with unstaged changes in gated paths is refused', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    repo.write('app/src/Demo.Core/Calc.cs', 'edited\n');
    const { code, output } = await repo.gate(['--mode', 'commit']);
    expect(code).toBe(1);
    expect(output).toMatch(/unstaged changes: app\/src\/Demo\.Core\/Calc\.cs/);
  });
});

describe('--require', () => {
  const notInstalledCs = { tools: { cs: { command: ['/no/such/dir/cs'] } } };
  const noScope = 'no commits and no uncommitted files in scope';
  const requiring = (/** @type {string} */ checks, /** @type {string} */ required) => [...only(checks), '--require', required];

  test.each([
    { name: 'a required SKIP blocks, naming the check and its reason', tool: GITLEAKS.clean, change: false, argv: requiring('gitleaks', 'gitleaks'), code: 1, line: `BLOCK gitleaks was required but SKIPped: ${noScope}`, required: ['gitleaks'], verdict: 'BLOCK' },
    { name: 'an unrequired SKIP passes, as before', tool: GITLEAKS.clean, change: false, argv: only('gitleaks'), code: 0, line: 'PASS  0 PASS, 0 FAIL, 0 ERROR, 1 SKIP', required: [], verdict: 'PASS' },
    {
      name: '--report-only exits 0 on a required SKIP, and the line still says BLOCK',
      tool: GITLEAKS.clean,
      change: false,
      argv: [...requiring('gitleaks', 'gitleaks'), '--report-only'],
      code: 0,
      line: `BLOCK gitleaks was required but SKIPped: ${noScope}`,
      required: ['gitleaks'],
      verdict: 'BLOCK',
    },
    { name: 'a required PASS passes', tool: GITLEAKS.clean, change: true, argv: requiring('gitleaks', 'gitleaks'), code: 0, line: 'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP', required: ['gitleaks'], verdict: 'PASS' },
    { name: 'a required FAIL still blocks', tool: GITLEAKS.leak, change: true, argv: requiring('gitleaks', 'gitleaks'), code: 1, line: 'BLOCK 0 PASS, 1 FAIL, 0 ERROR, 0 SKIP', required: ['gitleaks'], verdict: 'BLOCK' },
    {
      name: 'a comma-separated list with spaces requires each check',
      tool: GITLEAKS.clean,
      change: false,
      argv: requiring('gitleaks,codescene', ' gitleaks , codescene '),
      code: 1,
      line: `BLOCK gitleaks was required but SKIPped: ${noScope}; codescene was required but SKIPped: cs (CodeScene CLI) is not installed; Code Health not checked`,
      required: ['gitleaks', 'codescene'],
      verdict: 'BLOCK',
    },
    { name: 'a required check the stacks do not configure blocks', tool: GITLEAKS.clean, change: false, argv: requiring('tsc', 'tsc'), code: 1, line: "BLOCK tsc was required but did not run: not configured for this repo's stacks", required: ['tsc'], verdict: 'BLOCK' },
    { name: 'a required check the mode does not run blocks', tool: GITLEAKS.clean, change: false, argv: ['--mode', 'commit', '--only', 'crap', '--require', 'crap'], code: 1, line: 'BLOCK crap was required but did not run: not run in commit mode', required: ['crap'], verdict: 'BLOCK' },
    {
      name: 'a required check that did not run is named with a required SKIP',
      tool: GITLEAKS.clean,
      change: false,
      argv: requiring('gitleaks,tsc', 'gitleaks,tsc'),
      code: 1,
      line: `BLOCK gitleaks was required but SKIPped: ${noScope}; tsc was required but did not run: not configured for this repo's stacks`,
      required: ['gitleaks', 'tsc'],
      verdict: 'BLOCK',
    },
  ])('$name', async ({ tool, change, argv, code, line, required, verdict }) => {
    const repo = gateRepo({ tools: { gitleaks: tool }, config: notInstalledCs });
    if (change) changeCalcLine(repo, 5);
    const run = await repo.gate(argv);
    expect(run.code).toBe(code);
    expect(run.output.split('\n')).toContain(line);
    expect(run.ran()).toMatchObject({ required, verdict });
  });

  const checks = 'dotnet-tests, crap, tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene, semgrep, osv-scanner, stryker-net, stryker-js';
  test.each([
    { name: 'an unknown name', argv: requiring('gitleaks', 'gitleaks,gitleak'), message: `unknown check in --require: gitleak; checks are ${checks}` },
    { name: 'an empty list', argv: requiring('gitleaks', ' , '), message: `unknown check in --require: (none given); checks are ${checks}` },
    { name: 'a name outside --only', argv: requiring('gitleaks', 'gitleaks,jscpd'), message: '--require jscpd is outside the checks this run selects: gitleaks' },
    { name: 'a non-mutation check with mutate', argv: ['mutate', '--require', 'codescene'], message: '--require codescene is outside the checks this run selects: stryker-net, stryker-js' },
  ])('$name in --require is a usage error', async ({ argv, message }) => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const { code, output } = await repo.gate(argv);
    expect(code).toBe(2);
    expect(output).toBe(`${message}\n${USAGE}`);
  });
});

describe('gitleaks', () => {
  test('scans the staged changes at commit', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.leak } });
    repo.write('app/src/Demo.Core/Keys.cs', 'secret\n');
    repo.git('add', '-A');
    const { result } = await repo.gate(['--mode', 'commit', '--only', 'gitleaks']);
    expect(repo.calls('gitleaks').at(-1)).toEqual(arrayContaining(['git', '--pre-commit', '--staged', '--exit-code', '2']));
    expect(result('gitleaks')).toMatchObject({
      status: 'FAIL',
      stateId: `index:${repo.git('write-tree')}`,
      findings: [objectContaining({ file: 'app/src/Demo.Core/Keys.cs', line: 3, rule: 'aws-access-token' })],
    });
  });

  test('scans the pushed range at push', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const base = repo.git('rev-parse', 'HEAD');
    changeCalcLine(repo, 5);
    const head = repo.git('rev-parse', 'HEAD');
    await repo.gate(['--mode', 'push', '--only', 'gitleaks']);
    const call = repo.calls('gitleaks').at(-1) ?? [];
    expect(call[call.indexOf('--log-opts') + 1]).toBe(`${base}..${head}`);
  });

  test('is SKIP, with its reason, when the push scope has no commits', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const { result } = await repo.gate(['--mode', 'push', '--only', 'gitleaks']);
    expect(result('gitleaks')).toMatchObject({ status: 'SKIP', skipReason: 'no commits in the push scope' });
  });

  test('a missing gitleaks is ERROR even when the push scope has no commits', async () => {
    const repo = gateRepo({ config: { tools: { gitleaks: { command: ['/no/such/dir/gitleaks'] } } } });
    const { result } = await repo.gate(['--mode', 'push', '--only', 'gitleaks']);
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/not installed/) });
  });

  test('exit 1 is a gitleaks error, not a leak', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.crash } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/exited 1: fatal: bad revision/) });
  });

  test('a manual run scans uncommitted work: staged and unstaged edits, and each untracked file', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    changeCalcLine(repo, 5);
    repo.write('docs/readme.md', 'edited\n');
    repo.write('app/src/Demo.Core/New.cs', 'class New {}\n');
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'PASS', details: { scans: ['commits', 'staged', 'unstaged', 'untracked-1'] } });
    const scans = repo.calls('gitleaks').filter((c) => c[0] !== 'version');
    // Each scan's target comes last, after `--`.
    expect(scans.map((c) => [...c.slice(0, c.indexOf('--no-banner')), ...c.slice(-2)])).toEqual([
      ['git', '--log-opts', matching(/^[0-9a-f]{40}\.\.[0-9a-f]{40}$/), '--', repo.root],
      ['git', '--pre-commit', '--staged', '--', repo.root],
      ['git', '--pre-commit', '--', repo.root],
      ['dir', '--', 'app/src/Demo.Core/New.cs'],
    ]);
  });

  test('a manual run with no commits still scans an uncommitted file, and FAILs on its leak', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.leakInDir } });
    repo.write('app/src/Demo.Core/Keys.cs', 'secret\n');
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({
      status: 'FAIL',
      details: { scans: ['untracked-1'] },
      findings: [objectContaining({ file: 'app/src/Demo.Core/Keys.cs', message: matching(/\(uncommitted\)$/) })],
    });
  });

  test('is SKIP in a manual run with no commits and a clean working tree', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'SKIP', skipReason: 'no commits and no uncommitted files in scope' });
  });

  test('an ERR that gitleaks logs is ERROR even when it exits 0 with an empty report', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.swallowedError } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/logged an error.*stderr is not empty/) });
  });

  test.each([
    ['an exit code other than 0 or 2, with only stdout', '[]', 3, 'unknown flag --bogus', 'commits scan: gitleaks exited 3: unknown flag --bogus'],
    ['exit 0 with leaks in the report', leakReport({}), 0, '', 'commits scan: gitleaks exited 0 but its report lists 1 leak(s)'],
    ['exit 2 with no leaks in the report', '[]', 2, '', 'commits scan: gitleaks reported leaks but its report lists none'],
    ['a report that is not an array', '{}', 0, '', 'commits scan: gitleaks report cannot be read: report is not a JSON array'],
  ])('is ERROR on %s', async (_, report, code, stdout, error) => {
    const repo = gateRepo({ tools: { gitleaks: gitleaksWrites(report, code, stdout) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error, findings: [] });
  });

  const commit = '0123456789abcdef0123456789abcdef01234567';
  test.each([
    ['a leak at line 0 has no line', { StartLine: 0 }, { message: 'aws-access-token: AWS key (uncommitted)' }],
    ['a leak in a commit names the commit', { Commit: commit }, { line: 3, commit, message: 'aws-access-token: AWS key (commit 0123456789ab)' }],
    ['a leak with no description is a secret', { Description: undefined }, { line: 3, message: 'aws-access-token: secret (uncommitted)' }],
    ['a leak with an empty description is a secret', { Description: '' }, { line: 3, message: 'aws-access-token: secret (uncommitted)' }],
  ])('%s', async (_, fields, finding) => {
    const repo = gateRepo({ tools: { gitleaks: gitleaksWrites(leakReport(fields), 2) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'FAIL' });
    expect(result('gitleaks').findings).toEqual([{ file: 'app/src/Demo.Core/Keys.cs', rule: 'aws-access-token', ...finding }]);
  });

  test('leaks with an empty fingerprint are all reported, not merged into one', async () => {
    const files = ['app/src/Demo.Core/Keys.cs', 'docs/readme.md'];
    const report = leakReport(...files.map((File) => ({ File, Fingerprint: '' })));
    const repo = gateRepo({ tools: { gitleaks: gitleaksWrites(report, 2) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks').findings.map((f) => f.file)).toEqual(files);
    const written = parseJson(readFileSync(join(repo.root, result('gitleaks').reportPath ?? ''), 'utf8'));
    expect(written).toEqual(files.map((File) => objectContaining({ File })));
  });

  test('an untracked file named -… goes to gitleaks as a path, not a flag', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    repo.write('-secrets.env', 'hello\n');
    await repo.gate(only('gitleaks'));
    const call = repo.lastCall('gitleaks');
    expect([call[0], ...call.slice(-2)]).toEqual(['dir', '--', '-secrets.env']);
  });

  test('passes the repo .gitleaks.toml with --config', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    changeCalcLine(repo, 5);
    repo.write('.gitleaks.toml', '');
    repo.commitAll('add the gitleaks config');
    await repo.gate(only('gitleaks'));
    const call = repo.lastCall('gitleaks');
    expect(call[call.indexOf('--config') + 1]).toBe(join(repo.root, '.gitleaks.toml'));
  });

  test('scans the whole history up to HEAD when the range has no base commit', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    changeCalcLine(repo, 5);
    repo.git('branch', '-D', 'main');
    await repo.gate(only('gitleaks'));
    const call = repo.lastCall('gitleaks');
    expect(call[call.indexOf('--log-opts') + 1]).toBe(repo.git('rev-parse', 'HEAD'));
  });

  test.skipIf(!findOnPath('gitleaks'))('the real gitleaks finds uncommitted secrets in a manual run', async () => {
    const repo = gateRepo();
    repo.write('app/src/Demo.Core/Keys.cs', `class Keys { const string Id = "${FAKE_AWS_KEY}"; }\n`);
    repo.write('docs/readme.md', `hello\nkey = "${FAKE_AWS_KEY}"\n`);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks').status).toBe('FAIL');
    expect(result('gitleaks').findings.map((f) => f.file).sort()).toEqual(['app/src/Demo.Core/Keys.cs', 'docs/readme.md']);
  });

  test.skipIf(!findOnPath('gitleaks'))('the real gitleaks scans an untracked file named -… and reports its repo path', async () => {
    const repo = gateRepo();
    repo.write('-secrets.env', `key = "${FAKE_AWS_KEY}"\n`);
    const { result } = await repo.gate(only('gitleaks'));
    expect(result('gitleaks')).toMatchObject({ status: 'FAIL', findings: [objectContaining({ file: '-secrets.env' })] });
    // The fingerprint, which .gitleaksignore matches, holds the repo path too.
    const written = parseJson(readFileSync(join(repo.root, result('gitleaks').reportPath ?? ''), 'utf8'));
    expect(written).toEqual([objectContaining({ Fingerprint: '-secrets.env:aws-access-token:1' })]);
  });

  test.skipIf(!findOnPath('gitleaks'))('the real gitleaks fails a commit with a planted fake secret', async () => {
    const repo = gateRepo();
    repo.write('app/src/Demo.Core/Keys.cs', `class Keys { const string Id = "${FAKE_AWS_KEY}"; }\n`);
    repo.git('add', '-A');
    const { result } = await repo.gate(['--mode', 'commit', '--only', 'gitleaks']);
    expect(result('gitleaks')).toMatchObject({ status: 'FAIL', findings: [objectContaining({ rule: 'aws-access-token' })] });
  });
});

describe('osv-scanner', () => {
  test('fails on an advisory not in osv-scanner.toml and passes the config with --config', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool(VULNERABLE, 1) } });
    repo.write('osv-scanner.toml', '');
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    const call = repo.calls('osv-scanner').at(-1) ?? [];
    expect(call.slice(0, 4)).toEqual(['scan', 'source', '-r', '.']);
    expect(call[call.indexOf('--config') + 1]).toMatch(/osv-scanner\.toml$/);
    expect(result('osv-scanner')).toMatchObject({
      status: 'FAIL',
      kind: 'whole-area',
      findings: [objectContaining({ package: 'Newtonsoft.Json', advisories: ['GHSA-5crp-9r3c-p9vr'] })],
    });
  });

  test('passes with no advisory and lists the active exceptions', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write(
      'osv-scanner.toml',
      `[[IgnoredVulns]]
id = "GHSA-5crp-9r3c-p9vr"
# package: NuGet/Newtonsoft.Json
effectiveUntil = 2027-01-31
reason = "Only parses our own config; upgrade tracked"
`,
    );
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner')).toMatchObject({
      status: 'PASS',
      details: {
        exceptions: [
          { kind: 'IgnoredVulns', id: 'GHSA-5crp-9r3c-p9vr', package: 'NuGet/Newtonsoft.Json', effectiveUntil: '2027-01-31', reason: 'Only parses our own config; upgrade tracked' },
        ],
      },
    });
  });

  test('an exception without reason, package or effectiveUntil, or an expired one, fails', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write(
      'osv-scanner.toml',
      `[[IgnoredVulns]]
id = "GHSA-aaaa"
effectiveUntil = 2027-01-31

[[IgnoredVulns]]
id = "GHSA-bbbb"
# package: NuGet/Old
ignoreUntil = 2027-01-31
reason = "old key"

[[IgnoredVulns]]
id = "GHSA-cccc"
# package: NuGet/Lapsed
effectiveUntil = 2026-11-16
reason = "was temporary"

[[PackageOverrides]]
name = "Legacy.Lib"
ecosystem = "NuGet"
ignore = true
`,
    );
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    const messages = result('osv-scanner').findings.map((f) => f.message);
    expect(result('osv-scanner').status).toBe('FAIL');
    expect(messages).toEqual([
      'IgnoredVulns GHSA-aaaa: names no affected package (add a "# package: <name>" comment to the entry)',
      'IgnoredVulns GHSA-aaaa: missing reason',
      'IgnoredVulns GHSA-bbbb: uses ignoreUntil, deprecated in OSV-Scanner v2: use effectiveUntil',
      'IgnoredVulns GHSA-cccc: expired on 2026-11-16',
      'PackageOverrides Legacy.Lib: ignores every advisory of the package; list each advisory under [[IgnoredVulns]]',
    ]);
  });

  test('an IgnoredVulns entry that is not a table fails rather than going unaudited', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write('osv-scanner.toml', 'IgnoredVulns = ["GHSA-aaaa"]\n');
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner')).toMatchObject({
      status: 'FAIL',
      findings: [objectContaining({ message: 'IgnoredVulns: an entry is not a table (write each one as [[IgnoredVulns]])' })],
    });
  });

  test('a package-wide ignore fails: an exception names one advisory', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write(
      'osv-scanner.toml',
      `[[PackageOverrides]]\nname = "Legacy.Lib"\necosystem = "NuGet"\nignore = true\neffectiveUntil = 2027-01-31\nreason = "r"\n`,
    );
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner').findings.map((f) => f.message)).toEqual([
      'PackageOverrides Legacy.Lib: ignores every advisory of the package; list each advisory under [[IgnoredVulns]]',
    ]);
  });

  test('without a config file it still passes --config, so no nested config applies unaudited', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    const call = repo.calls('osv-scanner').at(-1) ?? [];
    expect(call[call.indexOf('--config') + 1]).toMatch(/empty-osv-scanner\.toml$/);
    expect(result('osv-scanner')).toMatchObject({ status: 'PASS', details: { config: null, exceptions: [] } });
  });

  test('an exception that runs until today is still active', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write('osv-scanner.toml', `[[IgnoredVulns]]\nid = "X"\n# package: NuGet/P\neffectiveUntil = 2026-11-17\nreason = "r"\n`);
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner').status).toBe('PASS');
  });

  test('no packages found is ERROR, not PASS', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }, 128) } });
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner')).toMatchObject({ status: 'ERROR', error: matching(/found no packages.*lock files/) });
  });

  test('a report with a malformed package is ERROR, not a finding about "undefined"', async () => {
    const report = { results: [{ source: { path: 'packages.lock.json' }, packages: [{ package: { name: 'P' }, vulnerabilities: [{ summary: 'no id' }] }] }] };
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool(report, 1) } });
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner')).toMatchObject({ status: 'ERROR', error: matching(/report cannot be read: a result with a malformed/) });
  });

  test('a config it cannot read is ERROR', async () => {
    const repo = gateRepo({ tools: { 'osv-scanner': osvTool({ results: [] }) } });
    repo.write('osv-scanner.toml', '[[IgnoredVulns]\nid = \n');
    const { result } = await repo.gate(only('osv-scanner'), { now: NOW });
    expect(result('osv-scanner')).toMatchObject({ status: 'ERROR', error: matching(/osv-scanner\.toml cannot be read/) });
  });
});

describe('jscpd', () => {
  test('fails on a clone that is new against the merge-base', async () => {
    const report = { duplicates: [clone(true), clone(false)], statistics: { total: { sources: 4, newClones: 1 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 1) } });
    const base = repo.git('rev-parse', 'HEAD');
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    const call = repo.calls('jscpd').at(-1) ?? [];
    expect(call[0]).toBe('app');
    expect(call[call.indexOf('--baseline-from-ref') + 1]).toBe(base);
    expect(call).toEqual(arrayContaining(['--fail-on-new-clones', '--fail-on-empty', '--ignore', '**/bin/**,**/obj/**,**/node_modules/**,**/dist/**,**/coverage/**']));
    expect(result('jscpd')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'jscpd 5.4.2',
      findings: [objectContaining({ file: 'app/src/Demo.Core/Calc.cs', line: 10 })],
    });
  });

  test('names files relative to the repo, though jscpd names them relative to the path it scanned', async () => {
    const relativeToPath = { ...clone(true), firstFile: { name: 'src\\Demo.Core\\Calc.cs', start: 10, end: 21 }, secondFile: { name: 'src\\Demo.Core\\Calc.cs', start: 40, end: 51 } };
    const report = { duplicates: [relativeToPath], statistics: { total: { sources: 4, newClones: 1 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 1) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    expect(result('jscpd').findings).toEqual([
      objectContaining({ file: 'app/src/Demo.Core/Calc.cs', line: 10, message: 'new clone of 12 lines: app/src/Demo.Core/Calc.cs:10-21 <-> app/src/Demo.Core/Calc.cs:40-51' }),
    ]);
  });

  test('passes when every clone already existed at the base', async () => {
    const report = { duplicates: [clone(false)], statistics: { total: { sources: 4, newClones: 0 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 0) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    expect(result('jscpd')).toMatchObject({ status: 'PASS', details: objectContaining({ clones: 1, newClones: 0 }) });
  });

  test('a scan that analysed no files is ERROR', async () => {
    const report = { duplicates: [], statistics: { total: { sources: 0, newClones: 0 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 1) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    expect(result('jscpd')).toMatchObject({ status: 'ERROR', error: matching(/analysed no files/) });
  });

  test('a report whose counts disagree is ERROR', async () => {
    const report = { duplicates: [clone(true)], statistics: { total: { sources: 4, newClones: 0 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 0) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    expect(result('jscpd').status).toBe('ERROR');
  });

  test('a new clone without its files is ERROR, not a finding about "undefined"', async () => {
    const report = { duplicates: [{ lines: 12, isNew: true }], statistics: { total: { sources: 4, newClones: 1 } } };
    const repo = gateRepo({ tools: { jscpd: jscpdTool(report, 1) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('jscpd'));
    expect(result('jscpd')).toMatchObject({ status: 'ERROR', error: matching(/jscpd report has a duplicate without lines, or files/) });
  });
});

describe('dotnet-tests and crap', () => {
  test('scores the changed methods from the coverage this run produced', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(0) } });
    changeCalcLine(repo, 21);
    const { result } = await repo.gate(only('dotnet-tests,crap'));
    const call = repo.calls('dotnet').at(-1) ?? [];
    expect(call).toEqual(arrayContaining(['test', '--collect', 'Code Coverage;Format=cobertura']));
    expect(result('dotnet-tests')).toMatchObject({ status: 'PASS', toolVersion: 'dotnet 10.0.400' });
    // The coverage folder reaches CRAP through the run, not through the public (machine-path-free) result.
    expect(result('dotnet-tests')).not.toHaveProperty('details.coverageDir');
    expect(result('crap')).toMatchObject({
      status: 'FAIL',
      findings: [objectContaining({ method: 'Untested', file: 'app/src/Demo.Core/Calc.cs', line: 20, crap: 30 })],
      details: objectContaining({ methodsScored: 1 }),
    });
  });

  test('a crap-allow marker in the source sets the ceiling', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(0) } });
    repo.git('checkout', '-q', '-b', 'feature');
    const text = Array.from({ length: 80 }, (_, i) =>
      i === 18 ? '// crap-allow: 30 — parser switch' : i === 20 ? '// changed' : `// ${i + 1}`,
    ).join('\n');
    repo.write('app/src/Demo.Core/Calc.cs', `${text}\n`);
    repo.commitAll('allow');
    const { result } = await repo.gate(only('dotnet-tests,crap'));
    expect(result('crap')).toMatchObject({
      status: 'PASS',
      details: objectContaining({ markers: [objectContaining({ line: 19, ceiling: 30, method: 'Untested' })] }),
    });
  });

  test('failing tests FAIL, and CRAP refuses their coverage', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(1) } });
    changeCalcLine(repo, 21);
    const { result } = await repo.gate(only('dotnet-tests,crap'));
    expect(result('dotnet-tests')).toMatchObject({ status: 'FAIL', findings: [{ message: 'Failed CalcTests.Halves [12 ms]' }] });
    expect(result('dotnet-tests')).not.toHaveProperty('details.coverageDir');
    expect(result('crap')).toMatchObject({ status: 'ERROR', error: matching(/not trusted/) });
  });

  test('both skip, with reasons, when nothing under the .NET paths changed', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(0) } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/readme.md', 'changed\n');
    repo.commitAll('docs');
    const { result } = await repo.gate(only('dotnet-tests,crap'));
    expect(result('dotnet-tests')).toMatchObject({ status: 'SKIP', skipReason: 'no change under app in scope' });
    expect(result('crap')).toMatchObject({ status: 'SKIP', skipReason: matching(/dotnet-tests skipped/) });
  });

  test('a push that only deletes a .NET file still runs the tests', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(0) } });
    repo.write('app/src/Demo.Core/Old.cs', 'class Old {}\n');
    repo.commitAll('old');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.git('rm', '-q', 'app/src/Demo.Core/Old.cs');
    repo.commitAll('delete Old.cs');
    const { result } = await repo.gate(only('dotnet-tests'));
    expect(result('dotnet-tests')).toMatchObject({ status: 'PASS' });
    expect(repo.calls('dotnet').some((c) => c[0] === 'test')).toBe(true);
  });

  test('a changed project missing from coverage is ERROR', async () => {
    const repo = gateRepo({ tools: { dotnet: dotnetTool(0) } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/src/Demo.Http/Demo.Http.csproj', '<Project />\n');
    repo.write('app/src/Demo.Http/Endpoint.cs', 'class Endpoint {}\n');
    repo.commitAll('new project');
    const { result } = await repo.gate(only('dotnet-tests,crap'));
    expect(result('crap')).toMatchObject({ status: 'ERROR', error: matching(/Demo\.Http.*missing from coverage/) });
  });
});
