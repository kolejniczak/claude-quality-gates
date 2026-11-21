import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { gateRepo, TS_AT_ROOT } from './support/gate-repo.mjs';
import { anyOf, matching } from './support/match.mjs';

/**
 * A fake semgrep that writes `report` (with `{file}` and `{line}` filled in) to --output.
 * `paths: false` leaves the report's `paths` out. `text` is written in the report's place, and
 * `text: null` writes no report. `stdout` and `stderr` are written as they are.
 * @param {{ results?: unknown[], errors?: unknown[], scanned?: unknown, paths?: false, exit?: number, version?: string, text?: string | null, stdout?: string, stderr?: string }} o
 */
const semgrep = (o = {}) => `if (args[0] === '--version') { console.log('${o.version ?? '1.185.0'}'); process.exit(0); }
const files = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
const report = { version: '1.185.0', results: ${JSON.stringify(o.results ?? [])}, errors: ${JSON.stringify(o.errors ?? [])},
  paths: ${o.paths === false ? 'undefined' : `{ scanned: ${JSON.stringify(o.scanned ?? null)} ?? files }`} };
const text = ${o.text === undefined ? 'JSON.stringify(report)' : JSON.stringify(o.text)};
if (text !== null) fs.writeFileSync(arg('--output'), text);
process.stdout.write(${JSON.stringify(o.stdout ?? '')}); process.stderr.write(${JSON.stringify(o.stderr ?? '')});
process.exitCode = ${o.exit ?? 0};`;

const finding = (/** @type {number} */ line, severity = 'ERROR') => ({
  check_id: 'javascript.lang.security.audit.code-string-concat.code-string-concat',
  path: 'web/src/app.ts',
  start: { line, col: 3 },
  end: { line, col: 20 },
  extra: { message: 'Found data from an Express request flowing to eval', severity },
});

/** @param {Record<string, string>} tools */
function semgrepRepo(tools) {
  const repo = gateRepo({ tools, config: { stacks: { typescript: { paths: ['web'] } } } });
  repo.write('web/src/app.ts', 'a\nb\nc\nd\n');
  repo.commitAll('web');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('web/src/app.ts', 'a\nb\nCHANGED\nd\n');
  repo.write('web/src/app.test.ts', 'test\n');
  repo.commitAll('change');
  return repo;
}

const only = ['--mode', 'manual', '--only', 'semgrep'];

/**
 * The semgrep result of a manual run over `semgrepRepo`, with a fake built from `o`.
 * @param {Parameters<typeof semgrep>[0]} o
 * @param {(repo: ReturnType<typeof gateRepo>) => void} [setup] runs after the commits, before the gate
 */
async function semgrepCheck(o, setup) {
  const repo = semgrepRepo({ semgrep: semgrep(o) });
  setup?.(repo);
  return (await repo.gate(only)).result('semgrep');
}

/** Where a run writes semgrep's report, relative to the repo: the run folder is named from the clock. */
const REPORT_PATH = matching(/^\.metrics\/quality-gates\/[^/]+\/semgrep\/semgrep\.json$/);

/**
 * The parts of a semgrep ERROR a test pins: the run report writes a field the outcome left out as null.
 * @param {Record<string, unknown>} r
 */
const errorOutcome = (r) => ({ status: r.status, toolVersion: r.toolVersion, reportPath: r.reportPath, findings: r.findings, error: r.error });

/** A semgrep ERROR outcome as the run reports it. @param {string} error */
const semgrepError = (error) => ({ status: 'ERROR', toolVersion: 'semgrep 1.185.0', reportPath: REPORT_PATH, findings: [], error });

describe('semgrep', () => {
  test('a finding on a changed line FAILs; one on an unchanged line is only counted', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [finding(3), finding(1, 'WARNING')] }) });
    const { result } = await repo.gate(only);
    expect(result('semgrep')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'semgrep 1.185.0',
      findings: [{ file: 'web/src/app.ts', line: 3, message: 'ERROR javascript.lang.security.audit.code-string-concat.code-string-concat: Found data from an Express request flowing to eval' }],
      details: { files: ['web/src/app.ts'], onUnchangedLines: 1 },
    });
    const args = repo.calls('semgrep').at(-1);
    expect(args).toEqual(['scan', '--config', 'p/typescript', '--config', 'p/react', '--config', 'p/javascript', '--metrics=off', '--disable-version-check', '--json', '--output', anyOf(String), '--', 'web/src/app.ts']);
  });

  test('a changed file named -… goes to semgrep as a path, and its finding FAILs', async () => {
    const repo = gateRepo({ tools: { semgrep: semgrep({ results: [{ ...finding(2), path: '-app.ts' }] }) }, config: TS_AT_ROOT });
    repo.write('-app.ts', 'a\nb\n');
    repo.commitAll('root file');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('-app.ts', 'a\nCHANGED\n');
    repo.commitAll('change');
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'FAIL', findings: [{ file: '-app.ts', line: 2 }] });
    expect(repo.lastCall('semgrep').slice(-2)).toEqual(['--', '-app.ts']);
  });

  test('passes with no finding on a changed line', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [finding(1)] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'PASS' });
  });

  test('a file semgrep could not parse is ERROR: it was not looked at', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ errors: [{ code: 3, level: 'warn', type: 'Syntax error', path: 'web/src/app.ts', message: 'Syntax error at line 3' }] }) });
    expect(errorOutcome((await repo.gate(only)).result('semgrep'))).toEqual(semgrepError('semgrep reported 1 error(s): Syntax error in web/src/app.ts: Syntax error at line 3'));
  });

  test('a result without a path or line is ERROR, not a finding about "undefined"', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [{ check_id: 'x', extra: { message: 'm' } }] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: 'semgrep report cannot be read: /results/0/path: is missing in {"check_id":"x","extra":{"message":"m"}}' });
  });

  test('a result whose end line is not a number is ERROR, not a finding silently dropped', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [{ ...finding(3), end: { line: 'x' } }] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: 'semgrep report cannot be read: /results/0/end/line: must be number in "x"' });
  });

  test('an error entry or a scanned list of the wrong shape is ERROR', async () => {
    const badError = semgrepRepo({ semgrep: semgrep({ errors: [null] }) });
    expect((await badError.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: 'semgrep report cannot be read: /errors/0: must be object in null' });
    const badScanned = semgrepRepo({ semgrep: semgrep({ scanned: 'web/src/app.ts' }) });
    expect((await badScanned.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: 'semgrep report cannot be read: /paths/scanned: must be array in "web/src/app.ts"' });
  });

  test('a requested file semgrep did not scan is ERROR', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ scanned: [] }) });
    expect(errorOutcome((await repo.gate(only)).result('semgrep'))).toEqual(semgrepError('semgrep did not scan web/src/app.ts (ignored or too large?)'));
  });

  test.each([
    // The tool step's tail rule (ticket 04): stdout, then stderr. It quoted only stderr before.
    { name: 'quotes stdout, then stderr', o: { stdout: 'scanning\n', stderr: 'fatal: bad config\n' }, error: 'semgrep exited 7: scanning\nfatal: bad config' },
    { name: 'quotes stdout when stderr is empty', o: { stdout: 'scanning\nout of memory\n' }, error: 'semgrep exited 7: scanning\nout of memory' },
    { name: 'quotes stderr when stdout is empty', o: { stderr: 'fatal: bad config\n' }, error: 'semgrep exited 7: fatal: bad config' },
    { name: 'quotes nothing when there is no output', o: {}, error: 'semgrep exited 7: ' },
  ])('a semgrep failure exit is ERROR that $name', async ({ o, error }) => {
    expect(errorOutcome(await semgrepCheck({ ...o, exit: 7 }))).toEqual(semgrepError(error));
  });

  test('a failure exit is ERROR even when the report is fine', async () => {
    expect(errorOutcome(await semgrepCheck({ results: [finding(3)], exit: 2 }))).toEqual(semgrepError('semgrep exited 2: '));
  });

  test('a report that is not JSON is ERROR saying it cannot be read', async () => {
    expect(errorOutcome(await semgrepCheck({ text: 'not json' }))).toEqual(semgrepError(`semgrep report cannot be read: Unexpected token 'o', "not json" is not valid JSON`));
  });

  test('no report is ERROR naming the file it looked for', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ text: null }) });
    const { result, ran } = await repo.gate(only);
    const report = join(repo.root, String(ran().reportPath).replace(/result\.json$/, 'semgrep/semgrep.json'));
    // The run wrote no report, so the outcome does not point at one.
    expect(errorOutcome(result('semgrep'))).toEqual({
      ...semgrepError(`semgrep report cannot be read: ENOENT: no such file or directory, open '${report}'`),
      reportPath: null,
    });
  });

  test('a missing semgrep is ERROR naming the install, even with nothing to scan', async () => {
    const repo = gateRepo({ config: { stacks: { typescript: { paths: ['web'] } }, tools: { semgrep: { command: ['/no/such/dir/semgrep'] } } } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/x.md', 'x\n');
    repo.commitAll('docs');
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({
      status: 'ERROR',
      toolVersion: null,
      reportPath: null,
      error: 'semgrep is not installed (not found on PATH). Install: pipx install semgrep==1.185.0 (Windows: Python 3.10+, and set PYTHONUTF8=1); Docker image semgrep/semgrep:1.185.0 as a fallback',
    });
  });

  test('is SKIP, with its reason, when no TypeScript source file changed', async () => {
    const repo = gateRepo({ tools: { semgrep: semgrep() }, config: { stacks: { typescript: { paths: ['web'] } } } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('web/src/app.test.ts', 'x\n');
    repo.commitAll('test only');
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'SKIP', skipReason: 'no changed TypeScript source file in scope' });
  });

  test('an error names its path, else its rule, else "?", and may have no message', async () => {
    const errors = [
      { level: 'error', type: 'Rule parse error', rule_id: 'my.rule', message: 'bad pattern' },
      { level: 'warn', type: ['PartialParsing', []] },
    ];
    expect(await semgrepCheck({ errors })).toMatchObject({
      status: 'ERROR',
      error: 'semgrep reported 2 error(s): Rule parse error in my.rule: bad pattern; PartialParsing in ?:',
    });
  });

  test('a report with no scanned paths is ERROR: no requested file was scanned', async () => {
    expect(await semgrepCheck({ paths: false })).toMatchObject({ status: 'ERROR', error: 'semgrep did not scan web/src/app.ts (ignored or too large?)' });
  });

  test('a finding anywhere in a wholly changed (untracked) file FAILs', async () => {
    const results = [{ ...finding(40), path: 'web/src/new.ts' }];
    const result = await semgrepCheck({ results }, (repo) => repo.write('web/src/new.ts', 'x\n'));
    expect(result).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'web/src/new.ts', line: 40 }],
      details: { onUnchangedLines: 0 },
    });
  });

  test('a result with no end line covers only its start line', async () => {
    // JSON drops `end: undefined`, so the fake's report has no `end`.
    const results = [{ ...finding(2), end: undefined }, { ...finding(3), end: undefined }];
    expect(await semgrepCheck({ results })).toMatchObject({
      status: 'FAIL',
      findings: [{ line: 3 }],
      details: { onUnchangedLines: 1 },
    });
  });

  test('a result with no severity or message still FAILs, shown as "?" with an empty message', async () => {
    const results = [{ check_id: 'my.rule', path: 'web/src/app.ts', start: { line: 3 } }];
    expect(await semgrepCheck({ results })).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'web/src/app.ts', line: 3, rule: 'my.rule', message: '? my.rule: ' }],
    });
  });
});
