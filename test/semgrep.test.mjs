import { describe, expect, test } from 'vitest';
import { gateRepo } from './support/gate-repo.mjs';

/**
 * A fake semgrep that writes `report` (with `{file}` and `{line}` filled in) to --output.
 * @param {{ results?: object[], errors?: object[], scanned?: string[] | null, exit?: number, version?: string }} o
 */
const semgrep = (o = {}) => `if (args[0] === '--version') { console.log('${o.version ?? '1.185.0'}'); process.exit(0); }
const files = args.filter((a, i) => i > 0 && !a.startsWith('--') && !args[i - 1].startsWith('--'));
const report = { version: '1.185.0', results: ${JSON.stringify(o.results ?? [])}, errors: ${JSON.stringify(o.errors ?? [])},
  paths: { scanned: ${JSON.stringify(o.scanned ?? null)} ?? files } };
fs.writeFileSync(arg('--output'), JSON.stringify(report));
process.exit(${o.exit ?? 0});`;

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
    expect(args).toEqual(['scan', '--config', 'p/typescript', '--config', 'p/react', '--config', 'p/javascript', '--metrics=off', '--disable-version-check', '--json', '--output', expect.any(String), 'web/src/app.ts']);
  });

  test('passes with no finding on a changed line', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [finding(1)] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'PASS' });
  });

  test('a file semgrep could not parse is ERROR: it was not looked at', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ errors: [{ code: 3, level: 'warn', type: 'Syntax error', path: 'web/src/app.ts', message: 'Syntax error at line 3' }] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/Syntax error.*web\/src\/app\.ts/) });
  });

  test('a result without a path or line is ERROR, not a finding about "undefined"', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [{ check_id: 'x', extra: { message: 'm' } }] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/report cannot be read: a result without check_id, path or start\.line/) });
  });

  test('a result whose end line is not a number is ERROR, not a finding silently dropped', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ results: [{ ...finding(3), end: { line: 'x' } }] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/report cannot be read: a result/) });
  });

  test('an error entry or a scanned list of the wrong shape is ERROR', async () => {
    const badError = semgrepRepo({ semgrep: semgrep({ errors: [null] }) });
    expect((await badError.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/report cannot be read: an error without/) });
    const badScanned = semgrepRepo({ semgrep: semgrep({ scanned: /** @type {any} */ ('web/src/app.ts') }) });
    expect((await badScanned.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/report cannot be read: .*paths\.scanned/) });
  });

  test('a requested file semgrep did not scan is ERROR', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ scanned: [] }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/did not scan web\/src\/app\.ts/) });
  });

  test('a semgrep failure exit is ERROR', async () => {
    const repo = semgrepRepo({ semgrep: semgrep({ exit: 7 }) });
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/semgrep exited 7/) });
  });

  test('a missing semgrep is ERROR naming the install, even with nothing to scan', async () => {
    const repo = gateRepo({ config: { stacks: { typescript: { paths: ['web'] } }, tools: { semgrep: { command: ['/no/such/dir/semgrep'] } } } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/x.md', 'x\n');
    repo.commitAll('docs');
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/semgrep is not installed.*pipx install semgrep==1\.185\.0/) });
  });

  test('is SKIP, with its reason, when no TypeScript source file changed', async () => {
    const repo = gateRepo({ tools: { semgrep: semgrep() }, config: { stacks: { typescript: { paths: ['web'] } } } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('web/src/app.test.ts', 'x\n');
    repo.commitAll('test only');
    expect((await repo.gate(only)).result('semgrep')).toMatchObject({ status: 'SKIP', skipReason: 'no changed TypeScript source file in scope' });
  });
});
