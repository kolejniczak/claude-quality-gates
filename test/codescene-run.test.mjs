// The codescene check's paths that a run through the CLI cannot reach, called directly with a
// stub context: cs failing to start, an unexpected error, git failing to hash a file, and a
// special file named in codescene.unscored.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { codescene } from '../runner/checks/codescene.mjs';

// A FIFO or socket cannot be made on Windows: a file named Pipe.cs is listed as such a special file.
vi.mock('node:fs', async (importOriginal) => {
  const fs = /** @type {typeof import('node:fs')} */ (await importOriginal());
  /** @param {import('node:fs').Dirent} e @returns {import('node:fs').Dirent} */
  const special = (e) => (e.name === 'Pipe.cs' ? /** @type {import('node:fs').Dirent} */ (Object.assign(Object.create(e), { isFile: () => false })) : e);
  // The check under test lists directories only with file types.
  const readdirSync = (/** @type {string} */ dir) => fs.readdirSync(dir, { withFileTypes: true }).map(special);
  return { ...fs, readdirSync, default: { ...fs, readdirSync } };
});

const calc = 'app/src/Demo.Core/Calc.cs';
const money = 'app/src/Demo.Core/Money.cs';
const noIssues = JSON.stringify({ metadata: { status: 'no-issues-found' }, results: [] });

/**
 * A working tree holding `files`, each a small C# class.
 * @param {string[]} files
 */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'qg-codescene-run-'));
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), 'class X { }\n');
  }
  return root;
}

/** @param {string} stdout @returns {import('../runner/exec.mjs').ToolRun} */
const ran = (stdout) => ({ exitCode: 0, stdout, stderr: '', timedOut: false, survivors: [], durationMs: 0, commandLine: 'cs' });

/** A `cs review` that prints `stdout`. @param {string} stdout */
const reviewing = (stdout) => () => Promise.resolve(ran(stdout));

/**
 * A context for the check over `changed` in `root`. `review` answers each `cs review`; `cs delta`
 * prints `delta`. CS_ACCESS_TOKEN is set by the tests, so no `cs auth status` runs.
 * @param {{ root: string, changed: string[], review: (file: string) => Promise<import('../runner/exec.mjs').ToolRun>, delta?: string, unscored?: import('../runner/config.mjs').UnscoredWaiver[] }} o
 */
function context({ root, changed, review, delta = noIssues, unscored = [] }) {
  const exec = vi.fn((/** @type {string[]} */ _command, /** @type {string[]} */ args) => (args[0] === 'delta' ? Promise.resolve(ran(delta)) : review(args.at(-1) ?? '')));
  const ctx = /** @type {import('../runner/run.mjs').CheckContext} */ (/** @type {unknown} */ ({
    repoRoot: root,
    config: { stacks: { dotnet: { paths: ['app'], solution: 'app/Demo.slnx' } }, checks: { codescene: { target: 10, unscored } } },
    scope: { mode: 'push', commits: { base: 'a'.repeat(40), head: 'b'.repeat(40), count: 1 }, changes: Object.fromEntries(changed.map((f) => [f, 'M'])) },
    tool: () => Promise.resolve({ command: ['cs'], version: '1.0.58' }),
    exec,
  }));
  return { ctx, exec };
}

describe('codescene, run directly', () => {
  const saved = process.env.CS_ACCESS_TOKEN;
  beforeEach(() => {
    process.env.CS_ACCESS_TOKEN = 'token-for-test';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CS_ACCESS_TOKEN;
    else process.env.CS_ACCESS_TOKEN = saved;
  });

  test('cs failing to start a review is ERROR naming the file, and stops the reviews of the rest', async () => {
    const enoent = Object.assign(new Error('spawn cs ENOENT'), { code: 'ENOENT' });
    const { ctx, exec } = context({ root: tree([calc, money]), changed: [calc, money], review: () => Promise.reject(enoent) });
    expect(await codescene.run(ctx)).toEqual({
      status: 'ERROR',
      toolVersion: 'cs 1.0.58',
      error: `cs review ${calc} could not run (spawn cs ENOENT); cs review stopped; not scored: ${money}`,
      findings: [],
      notes: [],
      details: { target: 10, scores: {}, unscored: [] },
    });
    expect(exec.mock.calls.filter(([, args]) => args[0] === 'review')).toHaveLength(1);
  });

  test('any other error from a review is thrown, not reported', async () => {
    const bug = new Error('a bug');
    const { ctx } = context({ root: tree([calc]), changed: [calc], review: () => Promise.reject(bug) });
    await expect(codescene.run(ctx)).rejects.toBe(bug);
  });

  test('a waived file git cannot hash is ERROR naming it and git’s message', async () => {
    const root = tree([money]);
    // A .git file pointing nowhere: every git command in this tree fails.
    writeFileSync(join(root, '.git'), 'gitdir: nowhere\n');
    // Git words this failure differently from version to version: expect what this git says.
    const gitSays = spawnSync('git', ['hash-object', '--', money], { cwd: root, encoding: 'utf8' }).stderr.trim();
    expect(gitSays).toMatch(/^fatal: /);
    const { ctx } = context({ root, changed: [money], review: reviewing('{"score":null,"review":[]}'), unscored: [{ path: money, blob: 'a'.repeat(40), reason: 'constants only' }] });
    expect(await codescene.run(ctx)).toEqual({
      status: 'ERROR',
      toolVersion: 'cs 1.0.58',
      error: `CodeScene returned no score for ${money}; its blob id cannot be computed: ${gitSays}`,
      findings: [],
      notes: [],
      details: { target: 10, scores: {}, unscored: [] },
    });
  });

  test('a codescene.unscored entry that is a special file is ERROR before cs runs', async () => {
    const pipe = 'app/src/Demo.Core/Pipe.cs';
    const { ctx, exec } = context({ root: tree([pipe, calc]), changed: [calc], review: reviewing('{"score":10,"review":[]}'), unscored: [{ path: pipe, blob: 'a'.repeat(40), reason: 'special' }] });
    expect(await codescene.run(ctx)).toEqual({ status: 'ERROR', error: `codescene.unscored entry ${pipe}: not a regular file` });
    expect(exec).not.toHaveBeenCalled();
  });
});
