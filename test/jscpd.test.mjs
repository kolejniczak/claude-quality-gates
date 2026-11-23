import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { EMPTY_TREE } from '../runner/git.mjs';
import { clone, jscpdTool } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';

// Characterisation tests for runner/checks/jscpd.mjs: each branch of the check, with its status,
// whole error text, tool version and report path pinned. The happy paths are in gates.test.mjs.

const MANUAL = ['--mode', 'manual', '--only', 'jscpd'];

/** A report with these duplicates and statistics.total. @param {unknown[]} duplicates @param {Record<string, unknown>} total */
const report = (duplicates, total) => JSON.stringify({ duplicates, statistics: { total } });

/**
 * Run the jscpd check on a feature branch that changes Calc.cs.
 * @param {{ text?: string | null, code?: number, stdout?: string, stderr?: string, argv?: string[],
 *   prepare?: (repo: ReturnType<typeof gateRepo>) => void }} options
 *   prepare: runs after the change is committed, before the gate
 */
async function runJscpd({ text = report([], { sources: 4, newClones: 0 }), code = 0, stdout = '', stderr = '', argv = MANUAL, prepare = () => {} }) {
  const repo = gateRepo({ tools: { jscpd: jscpdTool({ text, code, stdout, stderr }) } });
  const base = repo.git('rev-parse', 'HEAD');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('app/src/Demo.Core/Calc.cs', 'class Calc {}\n');
  repo.commitAll('change Calc');
  prepare(repo);
  const { result } = await repo.gate(argv);
  return { repo, base, result: result('jscpd') };
}

/** The jscpd folder of the repo's one run, from the repo root, with `/`. @param {string} root */
const jscpdDir = (root) => {
  const runs = readdirSync(join(root, '.metrics', 'quality-gates')).filter((n) => n.endsWith('-manual'));
  expect(runs).toHaveLength(1);
  return `.metrics/quality-gates/${runs[0]}/jscpd`;
};

describe('jscpd check: every way it ends in ERROR', () => {
  const BAD = 'jscpd report cannot be read: ';
  test.each([
    { name: 'a report that is not an object', text: 'null', error: `${BAD}(root): must be object in null` },
    { name: 'a report without statistics', text: JSON.stringify({ duplicates: [] }), error: `${BAD}/statistics: is missing in {"duplicates":[]}` },
    {
      name: 'a report without a duplicates list',
      text: JSON.stringify({ statistics: { total: { sources: 4, newClones: 0 } } }),
      error: `${BAD}/duplicates: is missing in {"statistics":{"total":{"sources":4,"newClones":0}}}`,
    },
    { name: 'a report without newClones', text: report([], { sources: 4 }), error: `${BAD}/statistics/total/newClones: is missing in {"sources":4}` },
    { name: 'sources that is not a number', text: report([], { sources: '4', newClones: 0 }), error: `${BAD}/statistics/total/sources: must be number in "4"` },
    { name: 'a report without sources', text: report([], { newClones: 0 }), error: 'jscpd analysed no files under app' },
    {
      name: 'a bad duplicate after a good one',
      text: report([clone(true), { lines: 9, isNew: true }], { sources: 4, newClones: 2 }),
      error: `${BAD}/duplicates/1/firstFile: is missing in {"lines":9,"isNew":true}`,
    },
    { name: 'a statistics.total that is not an object', text: JSON.stringify({ duplicates: [], statistics: { total: 5 } }), error: `${BAD}/statistics/total: must be object in 5` },
    { name: 'a duplicate that is not an object', text: report([5], { sources: 4, newClones: 0 }), error: `${BAD}/duplicates/0: must be object in 5` },
    { name: 'an isNew that is not a boolean', text: report([{ ...clone(true), isNew: 'yes' }], { sources: 4, newClones: 1 }), error: `${BAD}/duplicates/0/isNew: must be boolean in "yes"` },
    {
      name: 'a second file whose start is not a number',
      text: report([{ ...clone(true), secondFile: { name: 'b', start: '3', end: 14 } }], { sources: 4, newClones: 1 }),
      error: `${BAD}/duplicates/0/secondFile/start: must be number in "3"`,
    },
    {
      name: 'a bad duplicate, its snippet cut to 200 characters',
      text: report([{ lines: 9, firstFile: { name: 'x'.repeat(300) } }], { sources: 4, newClones: 0 }),
      error: `${BAD}/duplicates/0/firstFile/start: is missing in {"name":"${'x'.repeat(191)}`,
    },
    { name: 'an exit code other than 0 or 1', code: 2, stderr: 'boom\n', error: 'jscpd exited 2: boom' },
    { name: 'an exit code other than 0 or 1, output on both streams', code: 2, stdout: 'scanning\n', stderr: 'boom\n', error: 'jscpd exited 2: scanning\nboom' },
    { name: 'an exit code other than 0 or 1, output on stdout only', code: 2, stdout: 'out\n', error: 'jscpd exited 2: out' },
    { name: 'a report that is not JSON', text: 'not json', stderr: 'warn\n', error: `jscpd report cannot be read: Unexpected token 'o', "not json" is not valid JSON` },
    { name: 'counts that disagree', text: report([clone(true)], { sources: 4, newClones: 0 }), error: 'jscpd counts 0 new clone(s) but marks 1 duplicate(s) isNew' },
    { name: 'exit 1 without a new clone', text: report([clone(false)], { sources: 4, newClones: 0 }), code: 1, stderr: 'odd\n', error: 'jscpd exited 1 without a new clone: odd' },
    {
      name: 'exit 1 without a new clone, output on both streams',
      text: report([clone(false)], { sources: 4, newClones: 0 }),
      code: 1,
      stdout: 'scanned\n',
      stderr: 'odd\n',
      error: 'jscpd exited 1 without a new clone: scanned\nodd',
    },
    { name: 'exit 0 with a new clone', text: report([clone(true)], { sources: 4, newClones: 1 }), error: 'jscpd exited 0 with 1 new clone(s)' },
  ])('$name', async ({ text, code, stdout, stderr, error }) => {
    const { repo, result } = await runJscpd({ text, code, stdout, stderr });
    const reportPath = `${jscpdDir(repo.root)}/jscpd-report.json`;
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error, toolVersion: 'jscpd 5.4.2', reportPath }));
  });

  test.each([
    { name: 'no report, exit 1', text: null, code: 1, stdout: 'scanning\n', stderr: 'out of memory\n', error: 'jscpd wrote no report (exit 1): scanning\nout of memory' },
    { name: 'no report, exit 0', text: null, stderr: 'odd\n', error: 'jscpd wrote no report (exit 0): odd' },
  ])('$name: ERROR, and no reportPath to the report it did not write', async ({ text, code, stdout, stderr, error }) => {
    const { result } = await runJscpd({ text, code, stdout, stderr });
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error, toolVersion: 'jscpd 5.4.2' }));
  });

  test('a commit-mode run has no base commit to compare with', async () => {
    const { result } = await runJscpd({
      argv: ['--mode', 'commit', '--only', 'jscpd'],
      prepare: (repo) => {
        repo.configure((c) => {
          c.checks = { jscpd: { runOn: ['commit'] } };
        });
        repo.write('app/src/Demo.Core/Calc.cs', 'class Calc { }\n');
        repo.git('add', '-A');
      },
    });
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error: 'jscpd needs a base commit; it runs on push and manual scopes only' }));
  });
});

describe('jscpd check: the command it runs', () => {
  /** The folder jscpd writes its report to, as the check passes it. @param {string} root */
  const outDir = (root) => join(root, ...jscpdDir(root).split('/'));

  test('compares with the empty tree when the range has no base commit', async () => {
    const { repo, result } = await runJscpd({ prepare: (r) => r.git('branch', '-D', 'main') });
    expect(repo.lastCall('jscpd')).toEqual([
      'app',
      '--reporters',
      'json',
      '--output',
      outDir(repo.root),
      '--baseline-from-ref',
      EMPTY_TREE,
      '--fail-on-new-clones',
      '--fail-on-empty',
      '--ignore',
      '**/bin/**,**/obj/**,**/node_modules/**,**/dist/**,**/coverage/**',
    ]);
    expect(result).toMatchObject({ status: 'PASS', details: { baseline: EMPTY_TREE, clones: 0, newClones: 0, sources: 4 } });
  });

  test('passes format and minTokens, and no --ignore for an empty ignore list', async () => {
    const { repo, base } = await runJscpd({
      prepare: (r) =>
        r.configure((c) => {
          c.checks = { jscpd: { ignore: [], format: 'csharp', minTokens: 30 } };
        }),
    });
    expect(repo.lastCall('jscpd')).toEqual([
      'app',
      '--reporters',
      'json',
      '--output',
      outDir(repo.root),
      '--baseline-from-ref',
      base,
      '--fail-on-new-clones',
      '--fail-on-empty',
      '--format',
      'csharp',
      '--min-tokens',
      '30',
    ]);
  });
});
