import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { PINNED } from '../runner/exec.mjs';
import { gateRepo, TS_AT_ROOT } from './support/gate-repo.mjs';
import { matching } from './support/match.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';
import { canSymlink } from './support/symlinks.mjs';

/**
 * Exactly what a fake cs subcommand prints, and its exit code.
 * @typedef {{ stdout?: string, stderr?: string, exit: number }} Printed
 */

/**
 * A fake `cs review` per file: its score, a Printed for a review that fails, `{ raw }`:
 * exactly what `cs review` prints for it, or `{ hang: true }`: a review that never finishes.
 * @typedef {Record<string, number | null | Printed | { raw: unknown } | { hang: true }>} ReviewFake
 */

/** Exactly what cs 1.0.58 prints on stderr, exiting 1, for an invalid or expired CS_ACCESS_TOKEN. */
const LICENCE_401 = `License check failed: [401] The user must reauthorize.

  Run \`cs auth login\` to sign in, or set CS_ACCESS_TOKEN to a valid access token. Visit https://codescene.io/users/me/pat to manage Personal Access Tokens.

  See detailed information using \`cs docs license\`.

Run with --verbose for more information., {:status 401}`;

/**
 * A fake `cs`. `version` is the version it reports, or a Printed for `cs version`; `auth` is what
 * `cs auth status --output-format json` prints as JSON, a Printed, or null for a licence failure;
 * `delta` is the JSON `cs delta` prints (or a Printed); `review` is the per-file `cs review` fake
 * (see ReviewFake).
 * @param {{ version?: string | Printed, auth?: object | null, delta?: unknown, review?: ReviewFake }} o
 */
const cs = (o = {}) => `const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v));
const printed = (v) => v !== null && typeof v === 'object' && 'exit' in v;
const answer = (v) => { if (v.stdout) console.log(v.stdout); if (v.stderr) console.error(v.stderr); process.exit(v.exit); };
const version = ${JSON.stringify(typeof o.version === 'object' ? o.version : `cs version ${o.version ?? '1.0.58'} (b2580d71be8fbfd6a496d7a007062c0c81cd2b60)`)};
if (args[0] === 'version') { if (printed(version)) answer(version); out(version); process.exit(0); }
if (args[0] === 'auth') {
  const a = ${JSON.stringify(o.auth === null ? { stderr: LICENCE_401, exit: 1 } : (o.auth ?? { status: 'signed_in' }))};
  if (printed(a)) answer(a);
  out(a); process.exit(0);
}
if (args[0] === 'delta') {
  const d = ${JSON.stringify(o.delta ?? { metadata: { status: 'no-issues-found' }, results: [] })};
  if (printed(d)) answer(d);
  out(d); process.exit(0);
}
if (args[0] === 'review') {
  const scores = ${JSON.stringify(o.review ?? {})};
  const last = args.at(-1) ?? '';
  if (!last.startsWith('./')) { console.error('cs review wants ./<file>, got ' + last); process.exit(1); }
  const file = last.slice(2);
  const s = file in scores ? scores[file] : 10;
  if (printed(s)) answer(s);
  if (s && s.hang) setTimeout(() => {}, 60000);
  else { out(s !== null && typeof s === 'object' ? s.raw : { score: s, review: [], path: last }); process.exit(0); }
} else {
  process.exit(9);
}`;

/** @param {Record<string, string>} tools @param {Record<string, unknown>} [config] */
function csRepo(tools, config) {
  const repo = gateRepo({ tools, config });
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('app/src/Demo.Core/Calc.cs', 'class Calc { }\n');
  repo.write('app/src/Demo.Core/Money.cs', 'class Money { }\n');
  repo.commitAll('change');
  return repo;
}

const only = ['--mode', 'manual', '--only', 'codescene'];
const result = (/** @type {object} */ delta, /** @type {ReviewFake} */ review = {}) => cs({ delta, review });
const noIssues = { metadata: { status: 'no-issues-found' }, results: [] };
// A short timeout for a fake `cs review` that hangs.
const oneSecond = { checks: { codescene: { timeoutSeconds: 1 } } };
const CS = 'cs 1.0.58';
// What JSON.parse says of the line `not json` that a fake cs prints.
const NOT_JSON = `Unexpected token 'o', "not json\n" is not valid JSON`;
const calcFile = 'app/src/Demo.Core/Calc.cs';
const moneyFile = 'app/src/Demo.Core/Money.cs';

/** An argument as the runner writes it in a command line. @param {string} arg */
const quoted = (arg) => (/^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg}"`);

/**
 * What the runner says of a `cs review` of `file` that it killed after oneSecond.
 * @param {ReturnType<typeof gateRepo>} repo @param {string} file
 */
const timedOut = (repo, file) =>
  `codescene timed out after 1s: ${[process.execPath, join(repo.root, '.fake', 'cs.mjs'), 'review', '--output-format', 'json', `./${file}`].map(quoted).join(' ')}`;

/** The codescene outcome of a manual run in `repo`. @param {ReturnType<typeof gateRepo>} repo */
const checked = async (repo) => outcome((await repo.gate(only)).result('codescene'));

/**
 * The whole outcome of a run that ends after cs is resolved, before any file is scored.
 * @param {Record<string, unknown> & { status: 'ERROR' | 'SKIP' }} fields
 */
const early = (fields) => wholeOutcome({ toolVersion: CS, ...fields });

/**
 * The whole ERROR outcome of a run that scored the files: the scores, findings and notes it kept.
 * @param {string} error
 * @param {{ scores?: Record<string, number>, findings?: object[], notes?: unknown[], unscored?: string[] }} kept
 */
const scoredError = (error, { scores = {}, findings = [], notes = [], unscored = [] } = {}) =>
  wholeOutcome({ status: 'ERROR', toolVersion: CS, error, findings, notes, details: { target: 10, scores, unscored } });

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
    expect(outcome(r('codescene'))).toEqual(wholeOutcome({ status: 'SKIP', skipReason: 'cs (CodeScene CLI) is not installed; Code Health not checked' }));
    expect(code).toBe(0);
  });

  test.each([
    ['exiting 1 with no output, as cs 1.0.58 does when signed out', { exit: 1 }],
    // Not seen from cs 1.0.58; any status but signed_in is no login.
    ['printing a status other than signed_in', { status: 'signed_out', 'access-token': null }],
  ])('not logged in, cs auth status %s, is SKIP', async (_, auth) => {
    const repo = csRepo({ cs: cs({ auth }) });
    expect(await checked(repo)).toEqual(early({ status: 'SKIP', skipReason: 'cs is not logged in (cs auth login, or CS_ACCESS_TOKEN); Code Health not checked' }));
  });

  test('CS_ACCESS_TOKEN counts as a login: no auth status call, straight to delta', async () => {
    process.env.CS_ACCESS_TOKEN = 'token-for-test';
    const repo = csRepo({ cs: cs({ auth: { status: 'signed_out' } }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS' });
    expect(repo.calls('cs').map((c) => c[0])).not.toContain('auth');
  });

  test('an expired or invalid licence is SKIP, naming the licence', async () => {
    const atAuth = csRepo({ cs: cs({ auth: null }) });
    expect(await checked(atAuth)).toEqual(early({ status: 'SKIP', skipReason: 'cs has no valid licence (License check failed: [401] The user must reauthorize.); Code Health not checked' }));
    const atDelta = csRepo({ cs: result({ stderr: 'License check failed: [403] Trial expired.', exit: 1 }) });
    expect(await checked(atDelta)).toEqual(early({ status: 'SKIP', skipReason: 'cs has no valid licence (License check failed: [403] Trial expired.); Code Health not checked' }));
  });

  test('a licence server that cannot be reached is ERROR, not a skip', async () => {
    const repo = csRepo({ cs: result({ stderr: 'License check failed, could not reach CodeScene servers (https://x/api/v2/tool-license/cli)', exit: 1 }) });
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error: 'cs delta exited 1: License check failed, could not reach CodeScene servers (https://x/api/v2/tool-license/cli)' }));
  });

  test('any other cs error is ERROR', async () => {
    const repo = csRepo({ cs: result({ stderr: 'fatal: bad revision', exit: 1 }) });
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error: 'cs delta exited 1: fatal: bad revision' }));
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

  test('a file new in delta (old-score null) has no "was" in its finding', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Calc.cs', 'old-score': null, 'new-score': 9.1, findings: [] }] };
    const repo = csRepo({ cs: result(delta) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: 'app/src/Demo.Core/Calc.cs', message: 'Code Health 9.1 < 10' }] });
  });

  test('a changed file delta does not list is scored with cs review', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'no-issues-found' }, results: [] }, { 'app/src/Demo.Core/Money.cs': 8.5 }) });
    const { result: r } = await repo.gate(only);
    expect(r('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: 'app/src/Demo.Core/Money.cs', message: 'Code Health 8.5 < 10' }] });
    expect(repo.calls('cs')).toContainEqual(['review', '--output-format', 'json', './app/src/Demo.Core/Money.cs']);
  });

  test('a changed file cs cannot score is ERROR naming it, not a pass', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'issues-found' }, results: [] }, { 'app/src/Demo.Core/Money.cs': null }) });
    expect(await checked(repo)).toEqual(scoredError(`cs gave no Code Health score for ${moneyFile}`, { scores: { [calcFile]: 10 } }));
  });

  test('a file below target and a file without a score: ERROR naming the unscored one, with the finding kept', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Money.cs', 'new-score': 9.1 }] };
    const repo = csRepo({ cs: result(delta, { 'app/src/Demo.Core/Calc.cs': null }) });
    expect(await checked(repo)).toEqual(
      scoredError(`cs gave no Code Health score for ${calcFile}`, { scores: { [moneyFile]: 9.1 }, findings: [{ file: moneyFile, message: 'Code Health 9.1 < 10' }] }),
    );
  });

  test('two files without a score: the error names both', async () => {
    const repo = csRepo({ cs: result(noIssues, { 'app/src/Demo.Core/Calc.cs': null, 'app/src/Demo.Core/Money.cs': null }) });
    expect(await checked(repo)).toEqual(scoredError(`cs gave no Code Health score for ${calcFile}, ${moneyFile}`));
  });

  test('a cs review failure on one file is ERROR naming it, and the next file is still scored', async () => {
    const repo = csRepo({ cs: result(noIssues, { 'app/src/Demo.Core/Calc.cs': { stderr: 'parser crashed', exit: 2 }, 'app/src/Demo.Core/Money.cs': 8.5 }) });
    expect(await checked(repo)).toEqual(
      scoredError(`cs review ${calcFile} exited 2: parser crashed`, { scores: { [moneyFile]: 8.5 }, findings: [{ file: moneyFile, message: 'Code Health 8.5 < 10' }] }),
    );
  });

  test('a cs review that times out is ERROR naming the file, and the findings and scores collected before it are kept', async () => {
    const repo = csRepo({ cs: result(noIssues, { 'app/src/Demo.Core/Calc.cs': 8.5, 'app/src/Demo.Core/Money.cs': { hang: true } }) }, oneSecond);
    expect(await checked(repo)).toEqual(
      scoredError(`cs review ${moneyFile} could not run (${timedOut(repo, moneyFile)})`, { scores: { [calcFile]: 8.5 }, findings: [{ file: calcFile, message: 'Code Health 8.5 < 10' }] }),
    );
  }, 15000);

  test('after a cs review times out, a score delta gave is still used', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Money.cs', 'new-score': 9.1 }] };
    const repo = csRepo({ cs: result(delta, { 'app/src/Demo.Core/Calc.cs': { hang: true } }) }, oneSecond);
    expect(await checked(repo)).toEqual(
      scoredError(`cs review ${calcFile} could not run (${timedOut(repo, calcFile)})`, { scores: { [moneyFile]: 9.1 }, findings: [{ file: moneyFile, message: 'Code Health 9.1 < 10' }] }),
    );
  }, 15000);

  test('after a cs review that could not run, no other file is reviewed, and each is named as not scored', async () => {
    const repo = csRepo({ cs: result(noIssues, { 'app/src/Demo.Core/Calc.cs': { hang: true }, 'app/src/Demo.Core/Money.cs': 8.5 }) }, oneSecond);
    expect(await checked(repo)).toEqual(scoredError(`cs review ${calcFile} could not run (${timedOut(repo, calcFile)}); cs review stopped; not scored: ${moneyFile}`));
    expect(repo.calls('cs')).not.toContainEqual(['review', '--output-format', 'json', './app/src/Demo.Core/Money.cs']);
  }, 15000);

  test('a changed file named -… goes to cs review as ./-…, and is named plainly in the finding', async () => {
    const repo = gateRepo({ tools: { cs: result(noIssues, { '-app.ts': 8.5 }) }, config: TS_AT_ROOT });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('-app.ts', 'export const a = 1;\n');
    repo.commitAll('root file');
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: '-app.ts', message: 'Code Health 8.5 < 10' }] });
    expect(repo.calls('cs')).toContainEqual(['review', '--output-format', 'json', './-app.ts']);
  });

  test('a licence failure during cs review is still a whole-check SKIP', async () => {
    const repo = csRepo({ cs: result(noIssues, { 'app/src/Demo.Core/Calc.cs': 8.5, 'app/src/Demo.Core/Money.cs': { stderr: 'License check failed: [403] Trial expired.', exit: 1 } }) });
    expect(await checked(repo)).toEqual(early({ status: 'SKIP', skipReason: 'cs has no valid licence (License check failed: [403] Trial expired.); Code Health not checked' }));
  });

  test('a delta result without new-score is scored with cs review', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Money.cs', 'old-score': 9.8, findings: [] }] };
    const repo = csRepo({ cs: result(delta, { 'app/src/Demo.Core/Money.cs': 8.5 }) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: 'app/src/Demo.Core/Money.cs', message: 'Code Health 8.5 < 10' }] });
    expect(repo.calls('cs')).toContainEqual(['review', '--output-format', 'json', './app/src/Demo.Core/Money.cs']);
  });

  test('an explicit new-score null in delta is unscored, not sent to cs review', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Money.cs', 'new-score': null, findings: [] }] };
    const repo = csRepo({ cs: result(delta) });
    expect(await checked(repo)).toEqual(scoredError(`cs gave no Code Health score for ${moneyFile}`, { scores: { [calcFile]: 10 } }));
    expect(repo.calls('cs')).not.toContainEqual(['review', '--output-format', 'json', './app/src/Demo.Core/Money.cs']);
  });

  test('cs review output {"score":null,"review":[]} is unscored, not malformed', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'issues-found' }, results: [] }, { 'app/src/Demo.Core/Money.cs': { raw: { score: null, review: [] } } }) });
    expect(await checked(repo)).toEqual(scoredError(`cs gave no Code Health score for ${moneyFile}`, { scores: { [calcFile]: 10 } }));
  });

  test.each([
    ['without a score key', { review: [] }, '/score: is missing in {"review":[]}'],
    ['that is not an object', [{ score: 9 }], '(root): must be object in [{"score":9}]'],
    ['with a string score', { score: '9.5', review: [] }, '/score: must be number or null in "9.5"'],
    ['without a review list', { score: 9.5 }, '/review: is missing in {"score":9.5}'],
  ])('cs review output %s is ERROR naming the file, and other files are still scored', async (_, raw, failure) => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Money.cs', 'new-score': 9.1 }] };
    const repo = csRepo({ cs: result(delta, { 'app/src/Demo.Core/Calc.cs': { raw } }) });
    expect(await checked(repo)).toEqual(
      scoredError(`cs review ${calcFile} output cannot be read (${failure}): ${JSON.stringify(raw)}`, { scores: { [moneyFile]: 9.1 }, findings: [{ file: moneyFile, message: 'Code Health 9.1 < 10' }] }),
    );
  });

  describe('codescene.unscored', () => {
    const money = 'app/src/Demo.Core/Money.cs';
    // git's blob id of "class Money { }\n", the content csRepo commits.
    const moneyBlob = '853d8192a93c6e96975d09152455ce91515b92d8';
    const reason = 'constants only; reviewed';
    /** @param {string} [blob] */
    const waiving = (blob = moneyBlob) => ({ checks: { codescene: { unscored: [{ path: money, blob, reason }] } } });
    /** @param {...string} paths */
    const entries = (...paths) => ({ checks: { codescene: { unscored: paths.map((path) => ({ path, blob: moneyBlob, reason })) } } });

    test('a listed file with a matching blob and no score is PASS with a note, and listed in details.unscored', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, waiving());
      expect((await repo.gate(only)).result('codescene')).toMatchObject({
        status: 'PASS',
        findings: [],
        notes: [`CodeScene returned no score for ${money}; waived by codescene.unscored (${reason})`],
        details: { unscored: [money], scores: { 'app/src/Demo.Core/Calc.cs': 10 } },
      });
    });

    test('a waived file alongside a file below target is FAIL with the finding, plus the note', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null, 'app/src/Demo.Core/Calc.cs': 8.5 }) }, waiving());
      expect((await repo.gate(only)).result('codescene')).toMatchObject({
        status: 'FAIL',
        findings: [{ file: 'app/src/Demo.Core/Calc.cs', message: 'Code Health 8.5 < 10' }],
        notes: [matching(/^CodeScene returned no score for app\/src\/Demo\.Core\/Money\.cs; waived/)],
      });
    });

    test('a listed file whose blob changed is ERROR naming both ids in full, with other findings kept', async () => {
      const old = 'a'.repeat(40);
      const repo = csRepo({ cs: result(noIssues, { [money]: null, 'app/src/Demo.Core/Calc.cs': 8.5 }) }, waiving(old));
      expect(await checked(repo)).toEqual(
        scoredError(`CodeScene returned no score for ${money}; listed in codescene.unscored for blob ${old}, now ${moneyBlob}; review the file and update the entry`, {
          scores: { [calcFile]: 8.5 },
          findings: [{ file: calcFile, message: 'Code Health 8.5 < 10' }],
        }),
      );
    });

    test('an unlisted file with no score is still ERROR, though another file is waived', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null, 'app/src/Demo.Core/Calc.cs': null }) }, waiving());
      expect(await checked(repo)).toEqual(
        scoredError(`cs gave no Code Health score for ${calcFile}`, { unscored: [money], notes: [`CodeScene returned no score for ${money}; waived by codescene.unscored (${reason})`] }),
      );
    });

    describe('every file in scope waived', () => {
      const calc = 'app/src/Demo.Core/Calc.cs';
      // git's blob id of "class Calc { }\n", the content csRepo commits.
      const calcBlob = '5bcaf49b93142a1d9fe9265bee89935d9124412b';
      const both = { checks: { codescene: { unscored: [{ path: money, blob: moneyBlob, reason }, { path: calc, blob: calcBlob, reason }] } } };

      test('is SKIP saying CodeScene returned no scores, with the notes and details.unscored kept', async () => {
        const repo = csRepo({ cs: result(noIssues, { [money]: null, [calc]: null }) }, both);
        expect((await repo.gate(only)).result('codescene')).toMatchObject({
          status: 'SKIP',
          skipReason: 'CodeScene returned no scores (2 files, all listed in codescene.unscored)',
          findings: [],
          notes: [matching(/^CodeScene returned no score for app\/src\/Demo\.Core\/Calc\.cs; waived/), matching(/^CodeScene returned no score for app\/src\/Demo\.Core\/Money\.cs; waived/)],
          details: { unscored: [calc, money], scores: {} },
        });
      });

      test('the SKIP does not block, though codescene is required', async () => {
        const repo = csRepo({ cs: result(noIssues, { [money]: null, [calc]: null }) }, both);
        const { result: r, code } = await repo.gate(only);
        expect(r('codescene')).toMatchObject({ status: 'SKIP', required: true });
        expect(code).toBe(0);
      });

      test('one file waived and one file whose blob changed is ERROR, not SKIP', async () => {
        const changed = { checks: { codescene: { unscored: [{ path: money, blob: moneyBlob, reason }, { path: calc, blob: 'a'.repeat(40), reason }] } } };
        const repo = csRepo({ cs: result(noIssues, { [money]: null, [calc]: null }) }, changed);
        expect(await checked(repo)).toEqual(
          scoredError(`CodeScene returned no score for ${calc}; listed in codescene.unscored for blob ${'a'.repeat(40)}, now ${calcBlob}; review the file and update the entry`, {
            unscored: [money],
            notes: [`CodeScene returned no score for ${money}; waived by codescene.unscored (${reason})`],
          }),
        );
      });
    });

    test('one file waived and one file at 10.0 is PASS with the note, not SKIP', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, waiving());
      expect((await repo.gate(only)).result('codescene')).toMatchObject({
        status: 'PASS',
        notes: [matching(/; waived by codescene\.unscored/)],
        details: { unscored: [money], scores: { 'app/src/Demo.Core/Calc.cs': 10 } },
      });
    });

    test('the only changed file waived is SKIP naming 1 file', async () => {
      const repo = gateRepo({ tools: { cs: result(noIssues, { [money]: null }) }, config: waiving() });
      repo.git('checkout', '-q', '-b', 'feature');
      repo.write(money, 'class Money { }\n');
      repo.commitAll('money only');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'SKIP', skipReason: 'CodeScene returned no scores (1 file, all listed in codescene.unscored)' });
    });

    describe('a listed file that now gets a score', () => {
      const noLongerNeeded = (/** @type {number} */ score) => `codescene.unscored entry ${money} is no longer needed: CodeScene now scores it ${score}`;

      test('at 10.0 is PASS with a note that the entry is no longer needed', async () => {
        const repo = csRepo({ cs: result(noIssues, { [money]: 10 }) }, waiving());
        expect((await repo.gate(only)).result('codescene')).toMatchObject({
          status: 'PASS',
          notes: [noLongerNeeded(10)],
          details: { unscored: [], scores: { [money]: 10 } },
        });
      });

      test('below target is FAIL with the finding and the note', async () => {
        const repo = csRepo({ cs: result(noIssues, { [money]: 8.5 }) }, waiving());
        expect((await repo.gate(only)).result('codescene')).toMatchObject({
          status: 'FAIL',
          findings: [{ file: money, message: 'Code Health 8.5 < 10' }],
          notes: [noLongerNeeded(8.5)],
        });
      });
    });

    test('a listed file outside the change scope gets no note and no error', async () => {
      const outside = 'app/src/Demo.Core/Rates.cs';
      const config = { checks: { codescene: { unscored: [{ path: outside, blob: 'a'.repeat(40), reason }] } } };
      const repo = gateRepo({ tools: { cs: result(noIssues, { [outside]: null }) }, config });
      repo.write(outside, 'class Rates { }\n');
      repo.commitAll('rates, before the branch');
      repo.git('checkout', '-q', '-b', 'feature');
      repo.write('app/src/Demo.Core/Calc.cs', 'class Calc { }\n');
      repo.commitAll('change');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS', notes: [], details: { unscored: [], scores: { 'app/src/Demo.Core/Calc.cs': 10 } } });
    });

    // The test repo has core.autocrlf=false and no .gitattributes: the check normalizes regardless.
    test('the same content checked out with CRLF and with LF has the same blob id, so the waiver matches both', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, waiving());
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS', details: { unscored: [money] } });
      repo.write(money, 'class Money { }\r\n');
      repo.commitAll('CRLF');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS', details: { unscored: [money] } });
    });

    test('with core.safecrlf=true a CRLF file is still hashed, not an error', async () => {
      const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, waiving());
      repo.git('config', 'core.safecrlf', 'true');
      repo.write(money, 'class Money { }\r\n');
      repo.commitAll('CRLF');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS', details: { unscored: [money] } });
    });

    test('a repo that marks the file -text keeps its CRLF: the blob id is the bytes as committed', async () => {
      const crlfBlob = '4e39567a1a2ea81172c3b7651e66dc11ac5aefcd'; // git's blob id of "class Money { }\r\n"
      const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, waiving(crlfBlob));
      repo.write('.gitattributes', '*.cs -text\n');
      repo.write(money, 'class Money { }\r\n');
      repo.commitAll('CRLF kept');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS', details: { unscored: [money] } });
    });

    describe('an entry that cannot be used is ERROR naming it, before any cs delta or review', () => {
      /** @param {ReturnType<typeof csRepo>} repo @param {string} error */
      async function refused(repo, error) {
        expect(await checked(repo)).toEqual(wholeOutcome({ status: 'ERROR', error }));
        const subcommands = repo.calls('cs').map((c) => c[0]);
        expect(subcommands).not.toContain('delta');
        expect(subcommands).not.toContain('review');
      }

      test('two entries for the same path', async () => {
        const repo = csRepo({ cs: result(noIssues, { [money]: null }) }, entries(money, money));
        await refused(repo, `codescene.unscored lists ${money} more than once`);
      });

      // A wrong-case spelling opens on a case-insensitive file system, but never names a changed file.
      test.each(['app/src/Demo.Core/Mony.cs', 'app/src/demo.core/Money.cs'])('a path that does not exist: %s', async (path) => {
        const repo = csRepo({ cs: result(noIssues) }, entries(path));
        await refused(repo, `codescene.unscored entry ${path}: no such file in the working tree`);
      });

      test('a directory', async () => {
        const repo = csRepo({ cs: result(noIssues) }, entries('app/src/Demo.Core'));
        await refused(repo, 'codescene.unscored entry app/src/Demo.Core: not a regular file (a directory)');
      });

      // git hashes a link's text, cs reads its target: the blob id would describe something else.
      test.skipIf(!canSymlink())('a symlink to a valid source file', async () => {
        const repo = csRepo({ cs: result(noIssues) }, entries('app/src/Demo.Core/Alias.cs'));
        symlinkSync('Money.cs', join(repo.root, 'app/src/Demo.Core/Alias.cs'), 'file');
        await refused(repo, 'codescene.unscored entry app/src/Demo.Core/Alias.cs: not a regular file (a symbolic link)');
      });

      // A junction can be made without privileges on Windows; a link anywhere on the path is refused.
      test('a path through a linked directory', async () => {
        const repo = csRepo({ cs: result(noIssues) }, entries('app/src/Linked/Money.cs'));
        symlinkSync(join(repo.root, 'app/src/Demo.Core'), join(repo.root, 'app/src/Linked'), 'junction');
        await refused(repo, 'codescene.unscored entry app/src/Linked/Money.cs: not a regular file (app/src/Linked is a symbolic link)');
      });

      test.each([
        ['a config file inside a stack path', 'app/Directory.Build.props'],
        ['a test file inside a stack path', 'app/tests/Demo.Tests/CalcTests.cs'],
        ['a source-looking file outside every stack path', 'scripts/Tool.cs'],
      ])('%s', async (_, path) => {
        const repo = csRepo({ cs: result(noIssues) }, entries(path));
        repo.write(path, 'class X { }\n');
        repo.commitAll('add');
        await refused(repo, `codescene.unscored entry ${path}: not a .NET or TypeScript source file inside the stack paths`);
      });
    });

    test('an untracked source file inside a stack path is a usable entry', async () => {
      const repo = csRepo({ cs: result(noIssues) }, entries('app/src/Demo.Core/New.cs'));
      repo.write('app/src/Demo.Core/New.cs', 'class Money { }\n');
      expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'PASS' });
      expect(repo.calls('cs').map((c) => c[0])).toContain('delta');
    });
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

  // cs review reads the working tree, so at commit it would score content that is not committed.
  // The scope refuses that state first: neither cs delta nor cs review runs.
  test('at commit, a source file with a staged change and a different unstaged one is refused before cs runs', async () => {
    const repo = gateRepo({ tools: { cs: result(noIssues) } });
    repo.write('app/src/Demo.Core/Money.cs', 'class Money { int Staged() => 8; }\n');
    repo.git('add', '-A');
    repo.write('app/src/Demo.Core/Money.cs', 'class Money { }\n');
    const { code, output } = await repo.gate(['--mode', 'commit', '--only', 'codescene']);
    expect(code).toBe(1);
    expect(output).toMatch(/ERROR scope: .*unstaged changes: app\/src\/Demo\.Core\/Money\.cs/);
    expect(repo.calls('cs')).toEqual([]);
  });

  test('output it cannot read is ERROR', async () => {
    const repo = csRepo({ cs: cs({ delta: 'not json' }) });
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error: `cs delta output cannot be read (${NOT_JSON}): not json` }));
  });

  test('a delta result without a name is ERROR, not silently replaced by cs review', async () => {
    const repo = csRepo({ cs: result({ metadata: { status: 'issues-found' }, results: [{ 'new-score': 7.2, findings: [] }] }) });
    expect(await checked(repo)).toEqual(
      early({
        status: 'ERROR',
        error:
          'cs delta output cannot be read (/results/0/name: is missing in {"new-score":7.2,"findings":[]}): ' +
          '{"metadata":{"status":"issues-found"},"results":[{"new-score":7.2,"findings":[]}]}',
      }),
    );
  });

  test('a cs at a version other than the pinned one is ERROR', async () => {
    const repo = csRepo({ cs: cs({ version: '1.0.29' }) });
    expect(await checked(repo)).toEqual(wholeOutcome({ status: 'ERROR', error: `cs 1.0.29 is installed; the plugin pins 1.0.58. Install: ${PINNED.cs.install}` }));
  });

  test('a licence failure while reading the cs version is SKIP, naming the licence', async () => {
    const repo = csRepo({ cs: cs({ version: { stderr: 'License check failed: [401] The user must reauthorize.', exit: 1 } }) });
    expect(await checked(repo)).toEqual(wholeOutcome({ status: 'SKIP', skipReason: 'cs has no valid licence (License check failed: [401] The user must reauthorize.); Code Health not checked' }));
  });

  test.each([
    ['an exit without a licence message', { stderr: 'auth broke', exit: 3 }, 'cs auth status exited 3: auth broke'],
    // Only exit 1 with nothing printed is cs 1.0.58 signed out.
    ['exit 1 and a message', { stderr: 'auth broke', exit: 1 }, 'cs auth status exited 1: auth broke'],
    ['exit 2 and no output', { exit: 2 }, 'cs auth status exited 2: '],
    ['an exit with only stdout', { stdout: 'auth broke on stdout', exit: 3 }, 'cs auth status exited 3: auth broke on stdout'],
    ['JSON that is not an object', ['signed_in'], 'cs auth status output cannot be read: ["signed_in"]'],
    ['output that is not JSON', { stdout: 'signed in', exit: 0 }, 'cs auth status output cannot be read: signed in'],
    ['an exit with output on both streams', { stdout: 'checking', stderr: 'auth broke', exit: 3 }, 'cs auth status exited 3: checking\nauth broke'],
    ['output that is not JSON, and a warning on stderr', { stdout: 'signed in', stderr: 'warn', exit: 0 }, 'cs auth status output cannot be read: signed in\nwarn'],
  ])('cs auth status with %s is ERROR', async (_, auth, error) => {
    const repo = csRepo({ cs: cs({ auth }) });
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error }));
  });

  test.each([
    ['cs delta exiting with only stdout', { stdout: 'delta broke on stdout', exit: 2 }, 'cs delta exited 2: delta broke on stdout'],
    ['cs delta output without a results list', { metadata: {} }, 'cs delta output cannot be read (/results: is missing in {"metadata":{}}): {"metadata":{}}'],
    ['cs delta exiting with output on both streams', { stdout: 'comparing', stderr: 'delta broke', exit: 2 }, 'cs delta exited 2: comparing\ndelta broke'],
    ['cs delta output that is not JSON, and a warning on stderr', { stdout: 'not json', stderr: 'warn', exit: 0 }, `cs delta output cannot be read (${NOT_JSON}): not json\nwarn`],
  ])('%s is ERROR', async (_, delta, error) => {
    const repo = csRepo({ cs: result(delta) });
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error }));
  });

  test.each([
    ['exiting with only stdout', { stdout: 'review broke on stdout', exit: 2 }, 'exited 2: review broke on stdout'],
    ['exiting with output on both streams', { stdout: 'reviewing', stderr: 'review broke', exit: 2 }, 'exited 2: reviewing\nreview broke'],
    ['output that is not JSON, and a warning on stderr', { stdout: 'not json', stderr: 'warn', exit: 0 }, `output cannot be read (${NOT_JSON}): not json\nwarn`],
  ])('cs review %s is ERROR naming the file', async (_, printed, error) => {
    const repo = csRepo({ cs: result(noIssues, { [calcFile]: printed }) });
    expect(await checked(repo)).toEqual(scoredError(`cs review ${calcFile} ${error}`, { scores: { [moneyFile]: 10 } }));
  });

  test('a delta finding without a category is left out of the finding text', async () => {
    const delta = { metadata: { status: 'issues-found' }, results: [{ name: 'app/src/Demo.Core/Calc.cs', 'new-score': 9.1, findings: [{}, { category: 'Complex Method' }] }] };
    const repo = csRepo({ cs: result(delta) });
    expect((await repo.gate(only)).result('codescene')).toMatchObject({ status: 'FAIL', findings: [{ file: 'app/src/Demo.Core/Calc.cs', message: 'Code Health 9.1 < 10: Complex Method' }] });
  });

  test('no changed .NET or TypeScript source file is SKIP, and cs delta does not run', async () => {
    const repo = gateRepo({ tools: { cs: result(noIssues) } });
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/readme.md', 'changed\n');
    repo.commitAll('docs only');
    expect(await checked(repo)).toEqual(early({ status: 'SKIP', skipReason: 'no changed .NET or TypeScript source file in scope' }));
    expect(repo.calls('cs').map((c) => c[0])).not.toContain('delta');
  });

  test('a scope over the whole history has no base commit for cs delta: ERROR', async () => {
    const repo = gateRepo({ tools: { cs: result(noIssues) }, config: { baseBranch: 'no-such-branch' } });
    repo.write('app/src/Demo.Core/Money.cs', 'class Money { }\n');
    repo.commitAll('money');
    expect(await checked(repo)).toEqual(early({ status: 'ERROR', error: 'cs delta needs a base commit; this scope has none (whole history)' }));
    expect(repo.calls('cs').map((c) => c[0])).not.toContain('delta');
  });
});
