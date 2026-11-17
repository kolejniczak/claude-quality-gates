import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { gateRepo } from './support/gate-repo.mjs';

/**
 * A fake `cs`. `auth` is what `cs auth status --output-format json` prints; `delta` is the JSON
 * `cs delta` prints (or a stderr/exit pair); `review` maps a file to its `cs review` score.
 * @param {{ version?: string, auth?: object | null, delta?: object | { stderr: string, exit: number }, review?: Record<string, number | null> }} o
 */
const cs = (o = {}) => `const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v));
if (args[0] === 'version') { out('cs version ${o.version ?? '1.0.58'} (b2580d71be8fbfd6a496d7a007062c0c81cd2b60)'); process.exit(0); }
if (args[0] === 'auth') { ${o.auth === null ? "console.error('License check failed: [401] The user must reauthorize.'); process.exit(1);" : `out(${JSON.stringify(JSON.stringify(o.auth ?? { status: 'signed_in' }))}); process.exit(0);`} }
if (args[0] === 'delta') {
  const d = ${JSON.stringify(o.delta ?? { metadata: { status: 'no-issues-found' }, results: [] })};
  if (d.stderr) { console.error(d.stderr); process.exit(d.exit); }
  out(d); process.exit(0);
}
if (args[0] === 'review') { const scores = ${JSON.stringify(o.review ?? {})}; out([{ score: args.at(-1) in scores ? scores[args.at(-1)] : 10, review: [] }]); process.exit(0); }
process.exit(9);`;

/** @param {Record<string, string>} tools @param {Record<string, any>} [config] */
function csRepo(tools, config) {
  const repo = gateRepo({ tools, config });
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('app/src/Demo.Core/Calc.cs', 'class Calc { }\n');
  repo.write('app/src/Demo.Core/Money.cs', 'class Money { }\n');
  repo.commitAll('change');
  return repo;
}

const only = ['--mode', 'manual', '--only', 'codescene'];
const result = (/** @type {object} */ delta, /** @type {Record<string, number | null>} */ review = {}) => cs({ delta, review });

describe('codescene', () => {
  // The check reads CS_ACCESS_TOKEN; the machine running the tests may have one.
  const saved = process.env.CS_ACCESS_TOKEN;
  beforeEach(() => {
    delete process.env.CS_ACCESS_TOKEN;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CS_ACCESS_TOKEN;
    else process.env.CS_ACCESS_TOKEN = saved;
  });

  test('without cs it is SKIP with a one-line notice, never PASS', async () => {
    const repo = csRepo({}, { tools: { cs: { command: ['/no/such/dir/cs'] } } });
    const { result: r, code } = await repo.gate(only);
    expect(r('codescene')).toMatchObject({ status: 'SKIP', skipReason: 'cs (CodeScene CLI) is not installed; Code Health not checked' });
    expect(code).toBe(0);
  });

  test('not logged in is SKIP', async () => {
    const repo = csRepo({ cs: cs({ auth: { status: 'signed_out', 'access-token': null } }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'SKIP', skipReason: 'cs is not logged in (cs auth login, or CS_ACCESS_TOKEN); Code Health not checked' });
  });

  test('CS_ACCESS_TOKEN counts as a login: no auth status call, straight to delta', async () => {
    process.env.CS_ACCESS_TOKEN = 'token-for-test';
    const repo = csRepo({ cs: cs({ auth: { status: 'signed_out' } }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS' });
    expect(repo.calls('cs').map((c) => c[0])).not.toContain('auth');
  });

  test('an expired or invalid licence is SKIP, naming the licence', async () => {
    const atAuth = csRepo({ cs: cs({ auth: null }) });
    expect((await atAuth.gate(only)).result('codescene')).toMatchObject({ status: 'SKIP', skipReason: 'cs has no valid licence (License check failed: [401] The user must reauthorize.); Code Health not checked' });
    const atDelta = csRepo({ cs: result({ stderr: 'License check failed: [403] Trial expired.', exit: 1 }) });
    expect((await atDelta.gate(only)).result('codescene')).toMatchObject({ status: 'SKIP', skipReason: expect.stringMatching(/^cs has no valid licence \(License check failed: \[403\]/) });
  });

  test('a licence server that cannot be reached is ERROR, not a skip', async () => {
    const repo = csRepo({ cs: result({ stderr: 'License check failed, could not reach CodeScene servers (https://x/api/v2/tool-license/cli)', exit: 1 }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/could not reach/) });
  });

  test('any other cs error is ERROR', async () => {
    const repo = csRepo({ cs: result({ stderr: 'fatal: bad revision', exit: 1 }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/cs delta exited 1: fatal: bad revision/) });
  });

  test('logged in: a changed file below 10.0 FAILs; delta runs against the merge-base', async () => {
    const delta = {
      metadata: { status: 'issues-found' },
      results: [{ name: 'app/src/Demo.Core/Calc.cs', 'old-score': 9.8, 'new-score': 9.1, findings: [{ category: 'Complex Method' }, { category: 'Bumpy Road Ahead' }] }],
    };
    const repo = csRepo({ cs: result(delta) });
    const { result: r } = await repo.gate(only);
    expect(r('codescene')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'cs 1.0.58',
      findings: [{ file: 'app/src/Demo.Core/Calc.cs', message: 'Code Health 9.1 < 10 (was 9.8): Complex Method, Bumpy Road Ahead' }],
      details: { scores: { 'app/src/Demo.Core/Calc.cs': 9.1, 'app/src/Demo.Core/Money.cs': 10 } },
    });
    const base = repo.git('rev-parse', 'main');
    expect(repo.calls('cs')).toContainEqual(['delta', '--output-format', 'json', '--include-metadata', base]);
  });

  test('a changed file delta does not list is scored with cs review', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'no-issues-found' }, results: [] }, { 'app/src/Demo.Core/Money.cs': 8.5 }) });
    const { result: r } = await repo.gate(only);
    expect(r('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: 'app/src/Demo.Core/Money.cs', message: 'Code Health 8.5 < 10' }] });
    expect(repo.calls('cs')).toContainEqual(['review', '--output-format', 'json', 'app/src/Demo.Core/Money.cs']);
  });

  test('a changed file cs cannot score is ERROR, not a pass', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'issues-found' }, results: [] }, { 'app/src/Demo.Core/Money.cs': null }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/cs gave no Code Health score for app\/src\/Demo\.Core\/Money\.cs/) });
  });

  test('passes when every changed file is at 10.0', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'no-issues-found' }, results: [] }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS' });
  });

  test('at commit it checks the staged changes', async () => {
    const repo = gateRepo({ tools: { cs: result({ metadata: { status: 'no-files-modified' }, results: [] }) } });
    repo.write('app/src/Demo.Core/Calc.cs', 'class Calc { }\n');
    repo.git('add', '-A');
    await repo.gate(['--mode', 'commit', '--only', 'codescene']);
    expect(repo.calls('cs')).toContainEqual(['delta', '--output-format', 'json', '--include-metadata', '--staged']);
  });

  test('output it cannot read is ERROR', async () => {
    const repo = csRepo({ cs: cs({ delta: /** @type {any} */ ('not json') }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/cs delta output cannot be read/) });
  });

  test('a delta result without a name is ERROR, not silently replaced by cs review', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'issues-found' }, results: [{ 'new-score': 7.2, findings: [] }] }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/cs delta output cannot be read \(a result without a name/) });
  });

  test('a cs at a version other than the pinned one is ERROR', async () => {
    const repo = csRepo({ cs: cs({ version: '1.0.29' }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/1\.0\.29 is installed; the plugin pins 1\.0\.58/) });
  });
});
