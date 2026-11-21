import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { changeCalcLine } from './support/change-calc.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { arrayContaining, matching, objectContaining } from './support/match.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';

/**
 * A fake gitleaks that writes `report` verbatim as its report (none when null), prints `stdout` and `stderr` and
 * exits `code`.
 * @param {string | null} report @param {number} code @param {string} [stdout] @param {string} [stderr]
 */
const gitleaksWrites = (report, code, stdout = '', stderr = '') => `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
${report === null ? '' : `fs.writeFileSync(arg('--report-path'), ${JSON.stringify(report)});`} process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`;

/** A gitleaks report with one leak per field set, each with the fields a test changes. @param {Record<string, unknown>[]} fieldSets */
const leakReport = (...fieldSets) =>
  JSON.stringify(fieldSets.map((fields) => ({ RuleID: 'aws-access-token', Description: 'AWS key', File: 'app/src/Demo.Core/Keys.cs', StartLine: 3, Commit: '', ...fields })));

// Built at run time so this repository never contains the fake key itself.
const FAKE_AWS_KEY = ['AKIA', 'LALEMEL3', '3243OLIB'].join('');

const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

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
    expect(outcome(result('gitleaks'))).toEqual(wholeOutcome({ status: 'SKIP', toolVersion: 'gitleaks 8.30.1', skipReason: 'no commits in the push scope' }));
  });

  test('a missing gitleaks is ERROR even when the push scope has no commits', async () => {
    const repo = gateRepo({ config: { tools: { gitleaks: { command: ['/no/such/dir/gitleaks'] } } } });
    const { result } = await repo.gate(['--mode', 'push', '--only', 'gitleaks']);
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: matching(/not installed/) });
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

  const errorRuns = [
    { name: 'exit 1, a gitleaks error and not a leak', tool: GITLEAKS.crash, error: 'commits scan: gitleaks exited 1: fatal: bad revision' },
    {
      name: 'an ERR that gitleaks logs, though it exits 0 with an empty report',
      tool: GITLEAKS.swallowedError,
      error: 'commits scan: gitleaks logged an error, so its result is not trusted: [git] warning: LF will be replaced by CRLF error="stderr is not empty"',
    },
    {
      name: 'an exit code other than 0 or 2, with output on both streams',
      report: '[]',
      code: 3,
      stdout: 'scanning commits',
      stderr: 'unknown flag --bogus',
      // The tail rule of the tool step: stdout, then stderr.
      error: 'commits scan: gitleaks exited 3: scanning commits\nunknown flag --bogus',
    },
    { name: 'an exit code other than 0 or 2, with only stdout', report: '[]', code: 3, stdout: 'unknown flag --bogus', error: 'commits scan: gitleaks exited 3: unknown flag --bogus' },
    { name: 'exit 0 with leaks in the report', report: leakReport({}), code: 0, stdout: '', error: 'commits scan: gitleaks exited 0 but its report lists 1 leak(s)' },
    { name: 'exit 2 with no leaks in the report', report: '[]', code: 2, stdout: '', error: 'commits scan: gitleaks reported leaks but its report lists none' },
    { name: 'a report that is not an array', report: '{}', code: 0, stdout: '', error: 'commits scan: gitleaks report cannot be read: (root): must be array in {}' },
    {
      name: 'a leak without a File',
      report: leakReport({ File: undefined }),
      code: 2,
      stdout: '',
      error: 'commits scan: gitleaks report cannot be read: /0/File: is missing in {"RuleID":"aws-access-token","Description":"AWS key","StartLine":3,"Commit":""}',
    },
  ];
  // %s, not $name: vitest cuts a $name longer than 40 characters.
  // A run gives `tool`, a fake gitleaks, or what `gitleaksWrites` makes one from.
  test.each(errorRuns.map((run) => [run.name, run]))('is ERROR on %s', async (_, { tool, report = '[]', code = 0, stdout, stderr, error }) => {
    const repo = gateRepo({ tools: { gitleaks: tool ?? gitleaksWrites(report, code, stdout, stderr) } });
    changeCalcLine(repo, 5);
    const { result } = await repo.gate(only('gitleaks'));
    // The merged gitleaks.json is written only when every scan succeeds, so no ERROR points at it.
    expect(outcome(result('gitleaks'))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: 'gitleaks 8.30.1', error }));
  });

  test('is ERROR when a scan writes no report', async () => {
    const repo = gateRepo({ tools: { gitleaks: gitleaksWrites(null, 0, 'scanning commits\n', 'odd\n') } });
    changeCalcLine(repo, 5);
    const { result, ran } = await repo.gate(only('gitleaks'));
    const report = join(repo.root, String(ran().reportPath).replace(/result\.json$/, 'gitleaks/scans/commits.json'));
    const error = `commits scan: gitleaks report cannot be read: ENOENT: no such file or directory, open '${report}'`;
    expect(outcome(result('gitleaks'))).toEqual(wholeOutcome({ status: 'ERROR', toolVersion: 'gitleaks 8.30.1', error }));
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
