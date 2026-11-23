import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { findOnPath } from '../runner/exec.mjs';
import { describe, expect, test } from 'vitest';
import { runnerArgv } from '../runner/commands.mjs';
import { GITLEAKS, osvTool } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { matching } from './support/match.mjs';
import { pathEnv, pathTools } from './support/path-tools.mjs';

const ENTRY = resolve('runner/commands.mjs');
const CHECK_USAGE = 'usage: /quality-gates:check [--base <ref>] [--only <check,...>] [--require <check,...>]';
const MUTATE_USAGE = 'usage: /quality-gates:mutate [path | --all]';
const INIT_USAGE = 'usage: /quality-gates:init [--apply <id>]';

/**
 * Run the plugin's command entry the way a skill's shell line does: from the repo, with argv.
 * @param {string} cwd @param {string[]} args @param {NodeJS.ProcessEnv} [env]
 */
function entry(cwd, args, env) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Run /quality-gates:check on gitleaks alone in a fresh gate repo, with durations and the run
 * folder's timestamp blanked, as lines.
 * @param {string} gitleaks the fake gitleaks @param {(repo: ReturnType<typeof gateRepo>) => void} [change]
 */
function checkGitleaks(gitleaks, change = () => {}) {
  const repo = gateRepo({ tools: { gitleaks } });
  change(repo);
  const { status, stdout, stderr } = entry(repo.root, ['check', '--only', 'gitleaks']);
  const lines = stdout.replace(/\[\d+\.\ds,/g, '[Ns,').replace(/quality-gates\/[\w-]+-manual\//g, 'quality-gates/RUN/').split('\n');
  const head = repo.git('rev-parse', 'HEAD');
  return { status, stderr, lines, head, short: head.slice(0, 12), top: resolve(repo.git('rev-parse', '--show-toplevel')) };
}

describe('what each command hands the runner', () => {
  test.each([
    { command: 'check', args: [], argv: ['--mode', 'manual', '--report-only'] },
    { command: 'check', args: ['--only', 'tsc'], argv: ['--mode', 'manual', '--report-only', '--only', 'tsc'] },
    { command: 'mutate', args: [], argv: ['mutate', '--report-only'] },
    { command: 'mutate', args: ['src/app.ts'], argv: ['mutate', '--report-only', 'src/app.ts'] },
    { command: 'mutate', args: ['--all'], argv: ['mutate', '--report-only', '--all'] },
    { command: 'mutate', args: ['a', 'b'], argv: ['mutate', '--report-only', 'a', 'b'] },
  ])('$command $args -> $argv', ({ command, args, argv }) => {
    expect(runnerArgv(command, args)).toEqual(argv);
  });

  test('init is not a runner command', () => {
    expect(() => runnerArgv('init', [])).toThrow(new Error('init runs init, not the runner'));
  });

  test('an unknown command is refused', () => {
    expect(() => runnerArgv('audit', [])).toThrow(new Error('unknown command: audit; commands are check, mutate, init'));
  });
});

describe('the entry, run from the repo Claude works in', () => {
  test.each([
    { name: 'mutate with a path outside the repo', args: ['mutate', '../elsewhere'], stdout: `../elsewhere is outside the repo\n${MUTATE_USAGE}\n` },
    { name: 'mutate with two paths', args: ['mutate', 'a', 'b'], stdout: `mutate takes one path or --all, not both\n${MUTATE_USAGE}\n` },
    { name: 'mutate with --repo', args: ['mutate', '--repo', '..'], stdout: `mutate runs in this repo; it takes no --repo\n${MUTATE_USAGE}\n` },
    { name: 'check with a stray argument', args: ['check', 'please'], stdout: `unexpected argument: please\n${CHECK_USAGE}\n` },
    { name: 'check with --mode', args: ['check', '--mode', 'commit'], stdout: `check runs in this repo on the push checks; it takes no --mode or --repo\n${CHECK_USAGE}\n` },
    { name: 'check with --mode=', args: ['check', '--mode=commit'], stdout: `check runs in this repo on the push checks; it takes no --mode or --repo\n${CHECK_USAGE}\n` },
    { name: 'check with --repo', args: ['check', '--repo', '..'], stdout: `check runs in this repo on the push checks; it takes no --mode or --repo\n${CHECK_USAGE}\n` },
    { name: 'init with a stray argument', args: ['init', 'please'], stdout: `unexpected argument: please\n${INIT_USAGE}\n` },
    { name: 'init with an unknown flag', args: ['init', '--force'], stdout: `unexpected argument: --force\n${INIT_USAGE}\n` },
    { name: 'init with --apply and no id', args: ['init', '--apply'], stdout: `--apply needs the id the preview printed\n${INIT_USAGE}\n` },
    { name: 'init with two ids', args: ['init', '--apply', 'a', 'b'], stdout: `unexpected argument: b\n${INIT_USAGE}\n` },
  ])('$name shows the usage error with the command usage, and exits 0', ({ args, stdout }) => {
    const repo = gateRepo();
    expect(entry(repo.root, args)).toEqual({ status: 0, stdout, stderr: '' });
  });

  test('an unknown command exits 2 with the message', () => {
    const repo = gateRepo();
    expect(entry(repo.root, ['audit'])).toEqual({ status: 2, stdout: '', stderr: 'unknown command: audit; commands are check, mutate, init\n' });
  });

  test('check runs the manual scope in the working directory, and a SKIP stays a SKIP with its reason', () => {
    const run = checkGitleaks(GITLEAKS.clean);
    expect(run).toMatchObject({
      status: 0,
      stderr: '',
      lines: [
        `quality-gates manual (report-only: never blocks) in ${run.top}`,
        `scope   manual: merge-base with main, ${run.short}..${run.short}, 0 commits, 0 files`,
        `state   commit:${run.head}`,
        matching(/^config {2}[0-9a-f]{12}$/),
        'SKIP  gitleaks [Ns, gitleaks 8.30.1]',
        '      skipped: no commits and no uncommitted files in scope',
        'PASS  0 PASS, 0 FAIL, 0 ERROR, 1 SKIP',
        'report  .metrics/quality-gates/RUN/result.json',
        '',
      ],
    });
  });

  test('check shows a FAIL and a BLOCK verdict, though report-only exits 0', () => {
    const run = checkGitleaks(GITLEAKS.leak, (repo) => repo.write('docs/new.md', 'new\n'));
    expect(run).toMatchObject({
      status: 0,
      stderr: '',
      lines: [
        `quality-gates manual (report-only: never blocks) in ${run.top}`,
        `scope   manual: merge-base with main, ${run.short}..${run.short}, 0 commits, 1 file; plus 1 uncommitted file (working tree checked)`,
        matching(new RegExp(`^state {3}commit:${run.head}\\+dirty:[0-9a-f]{12}$`)),
        matching(/^config {2}[0-9a-f]{12}$/),
        'warning uncommitted: docs/new.md',
        'FAIL  gitleaks [Ns, gitleaks 8.30.1]',
        '      app/src/Demo.Core/Keys.cs:3  aws-access-token: AWS key (uncommitted)',
        '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
        'BLOCK 0 PASS, 1 FAIL, 0 ERROR, 0 SKIP',
        'report  .metrics/quality-gates/RUN/result.json',
        '',
      ],
    });
  });


  test('init outside a git repo says so and runs nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-no-repo-'));
    expect(entry(dir, ['init'])).toEqual({ status: 0, stdout: `init runs in a git repo; ${dir} is in none\n${INIT_USAGE}\n`, stderr: '' });
  });

  test('init previews in the working directory, and --apply with the preview id writes there', () => {
    const repo = gateRepo();
    const top = resolve(repo.git('rev-parse', '--show-toplevel'));
    const bin = pathTools({ 'osv-scanner': osvTool() });
    const env = pathEnv(bin, dirname(/** @type {string} */ (findOnPath('git'))));
    const preview = entry(join(repo.root, 'docs'), ['init'], env);
    const last = preview.stdout.trimEnd().split('\n').at(-1) ?? '';
    expect({ status: preview.status, stderr: preview.stderr, first: preview.stdout.split('\n')[0], last }).toEqual({
      status: 0,
      stderr: '',
      first: `quality-gates init in ${top} (preview: nothing is written)`,
      last: matching(/^To write these changes, run: \/quality-gates:init --apply [0-9a-f]{12}$/),
    });

    expect(entry(join(repo.root, 'docs'), ['init', '--apply', last.split(' ').at(-1) ?? ''], env)).toEqual({
      status: 0,
      stderr: '',
      stdout: `quality-gates init in ${top}\nwrote .gitignore\nwrote .editorconfig\nwrote app/.config/dotnet-tools.json\nwrote .metrics/quality-gates/osv-adoption.txt\n`,
    });
  });
});
