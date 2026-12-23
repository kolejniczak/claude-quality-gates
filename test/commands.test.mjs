import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { runCommand, runnerArgv } from '../runner/commands.mjs';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { entry, runLines } from './support/command-entry.mjs';
import { GITLEAKS, jscpdTool, osvTool } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { SHA, shaSettings } from './support/init-run.mjs';
import { matching } from './support/match.mjs';
import { pathEnv, pathTools } from './support/path-tools.mjs';

const CHECK_USAGE = 'usage: /quality-gates:check [--base <ref>] [--only <check,...>] [--require <check,...>]';
const MUTATE_USAGE = 'usage: /quality-gates:mutate [path | --all]';
const PRECHECK_USAGE = 'usage: /quality-gates:precheck [--base <ref>] [--only <check,...>] [--require <check,...>]';
const NO_MUTATION = 'dotnet-tests,crap,tsc,eslint,prettier,vitest,ts-crap,jscpd,gitleaks,codescene,semgrep,osv-scanner';
const INIT_USAGE = 'usage: /quality-gates:init [--ref <commit sha>] [--apply <id>]';

/**
 * Run /quality-gates:check on gitleaks alone in a fresh gate repo, with durations and the run
 * folder's timestamp blanked, as lines.
 * @param {string} gitleaks the fake gitleaks @param {(repo: ReturnType<typeof gateRepo>) => void} [change]
 */
function checkGitleaks(gitleaks, change = () => {}) {
  const repo = gateRepo({ tools: { gitleaks } });
  change(repo);
  const { status, stdout, stderr } = entry(repo.root, ['check', '--only', 'gitleaks']);
  const lines = runLines(stdout);
  const head = repo.git('rev-parse', 'HEAD');
  return { status, stderr, lines, head, short: head.slice(0, 12), top: resolve(repo.git('rev-parse', '--show-toplevel')) };
}

describe('what each command hands the runner', () => {
  test.each([
    { command: 'check', args: [], argv: ['--mode', 'manual', '--report-only'] },
    { command: 'check', args: ['--only', 'tsc'], argv: ['--mode', 'manual', '--report-only', '--only', 'tsc'] },
    { command: 'precheck', args: [], argv: ['--mode', 'manual', '--report-only', '--only', NO_MUTATION] },
    { command: 'precheck', args: ['--base', 'main'], argv: ['--mode', 'manual', '--report-only', '--base', 'main', '--only', NO_MUTATION] },
    { command: 'precheck', args: ['--only', 'tsc,eslint'], argv: ['--mode', 'manual', '--report-only', '--only', 'tsc,eslint'] },
    { command: 'precheck', args: ['--only=tsc'], argv: ['--mode', 'manual', '--report-only', '--only=tsc'] },
    { command: 'precheck', args: ['--only'], argv: ['--mode', 'manual', '--report-only', '--only'] },
    { command: 'mutate', args: [], argv: ['mutate', '--report-only'] },
    { command: 'mutate', args: ['src/app.ts'], argv: ['mutate', '--report-only', 'src/app.ts'] },
    { command: 'mutate', args: ['--all'], argv: ['mutate', '--report-only', '--all'] },
    { command: 'mutate', args: ['a', 'b'], argv: ['mutate', '--report-only', 'a', 'b'] },
  ])('$command $args -> $argv', ({ command, args, argv }) => {
    expect(runnerArgv(command, args)).toEqual(argv);
  });

  test.each(['audit', 'audit-after', 'init', 'doctor'])('%s is not a runner command', (command) => {
    expect(() => runnerArgv(command, [])).toThrow(new Error(`${command} is not a runner command`));
  });

  test('an unknown command is refused', () => {
    expect(() => runnerArgv('bogus', [])).toThrow(new Error('unknown command: bogus; commands are check, precheck, mutate, audit, audit-after, init, doctor'));
  });
});

describe('a command its arguments refuse, run in this process', () => {
  test.each([
    { command: 'check', args: ['--repo', '..'], lines: [`check runs in this repo on the push checks; it takes no --mode or --repo\n${CHECK_USAGE}`] },
    { command: 'precheck', args: ['--mode=push'], lines: [`precheck runs in this repo on the push checks but mutation; it takes no --mode or --repo\n${PRECHECK_USAGE}`] },
    { command: 'precheck', args: ['--only', 'stryker-js'], lines: [`precheck runs no mutation check; stryker-js runs with /quality-gates:mutate\n${PRECHECK_USAGE}`] },
  ])('$command $args logs the refusal with the usage, runs nothing, and exits 0', async ({ command, args, lines }) => {
    /** @type {string[]} */
    const logged = [];
    expect({ code: await runCommand(command, args, (line) => logged.push(line)), logged }).toEqual({ code: 0, logged: lines });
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
    { name: 'precheck with --mode', args: ['precheck', '--mode', 'push'], stdout: `precheck runs in this repo on the push checks but mutation; it takes no --mode or --repo\n${PRECHECK_USAGE}\n` },
    { name: 'precheck with --repo=', args: ['precheck', '--repo=..'], stdout: `precheck runs in this repo on the push checks but mutation; it takes no --mode or --repo\n${PRECHECK_USAGE}\n` },
    { name: 'precheck with a mutation check in --only', args: ['precheck', '--only', 'tsc,stryker-js'], stdout: `precheck runs no mutation check; stryker-js runs with /quality-gates:mutate\n${PRECHECK_USAGE}\n` },
    { name: 'precheck with a spaced mutation check in --only', args: ['precheck', '--only', 'tsc, stryker-net'], stdout: `precheck runs no mutation check; stryker-net runs with /quality-gates:mutate\n${PRECHECK_USAGE}\n` },
    { name: 'precheck with mutation checks in --only=', args: ['precheck', '--only=stryker-net,stryker-js'], stdout: `precheck runs no mutation check; stryker-net, stryker-js run with /quality-gates:mutate\n${PRECHECK_USAGE}\n` },
    { name: 'precheck with a mutation check in --require', args: ['precheck', '--require', 'stryker-net'], stdout: `--require stryker-net is outside the checks this run selects: ${NO_MUTATION.split(',').join(', ')}\n${PRECHECK_USAGE}\n` },
    { name: 'init with a stray argument', args: ['init', 'please'], stdout: `unexpected argument: please\n${INIT_USAGE}\n` },
    { name: 'init with an unknown flag', args: ['init', '--force'], stdout: `unexpected argument: --force\n${INIT_USAGE}\n` },
    { name: 'init with --apply and no id', args: ['init', '--apply'], stdout: `--apply needs the id the preview printed\n${INIT_USAGE}\n` },
    { name: 'init with two ids', args: ['init', '--apply', 'a', 'b'], stdout: `unexpected argument: b\n${INIT_USAGE}\n` },
    { name: 'init with --apply twice', args: ['init', '--apply', 'a', '--apply', 'b'], stdout: `--apply is given twice\n${INIT_USAGE}\n` },
    { name: 'init with --ref and no ref', args: ['init', '--ref'], stdout: `--ref needs a full commit SHA\n${INIT_USAGE}\n` },
    { name: 'init with --ref and a tag', args: ['init', '--ref', 'v1.0.0'], stdout: `--ref takes a full 40-character commit SHA, not v1.0.0; the plugin's own tag is the default\n${INIT_USAGE}\n` },
    { name: 'doctor with --repo', args: ['doctor', '--repo', '..'], stdout: 'doctor takes no arguments\nusage: /quality-gates:doctor\n' },
  ])('$name shows the usage error with the command usage, and exits 0', ({ args, stdout }) => {
    const repo = gateRepo();
    expect(entry(repo.root, args)).toEqual({ status: 0, stdout, stderr: '' });
  });

  test('an unknown command exits 2 with the message', () => {
    const repo = gateRepo();
    expect(entry(repo.root, ['bogus'])).toEqual({ status: 2, stdout: '', stderr: 'unknown command: bogus; commands are check, precheck, mutate, audit, audit-after, init, doctor\n' });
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

  test('precheck runs the push checks but mutation in the working directory', () => {
    // Every tool is a fake: the real ones start many processes, and in the full suite the run took
    // most of the test timeout.
    const repo = gateRepo({
      tools: {
        gitleaks: GITLEAKS.leak,
        jscpd: jscpdTool({ report: { duplicates: [], statistics: { total: { sources: 1, newClones: 0 } } } }),
        'osv-scanner': osvTool(),
        // Signed in, so the outcome is the same with and without CS_ACCESS_TOKEN.
        cs: `console.log(args[0] === 'auth' ? '{"status":"signed_in"}' : '1.0.58');`,
        dotnet: "console.log('11.0.100');",
      },
    });
    repo.write('docs/new.md', 'new\n');
    const { status, stdout, stderr } = entry(repo.root, ['precheck']);
    const lines = runLines(stdout);
    expect({
      status,
      stderr,
      first: lines[0],
      checks: lines.filter((line) => /^(PASS|FAIL|ERROR|SKIP) +[a-z-]+ \[/.test(line)).map((line) => line.replace(/ \[.*/, '')),
    }).toEqual({
      status: 0,
      stderr: '',
      first: `quality-gates manual (report-only: never blocks) in ${resolve(repo.git('rev-parse', '--show-toplevel'))}`,
      checks: ['SKIP  dotnet-tests', 'SKIP  crap', 'PASS  jscpd', 'FAIL  gitleaks', 'SKIP  codescene', 'PASS  osv-scanner'],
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

  test('init previews in the working directory, and --apply with the preview id writes there, with the --ref it was given', () => {
    const repo = gateRepo();
    const top = resolve(repo.git('rev-parse', '--show-toplevel'));
    const bin = pathTools({ 'osv-scanner': osvTool() });
    const env = pathEnv(bin, dirname(/** @type {string} */ (findOnPath('git'))));
    const preview = entry(join(repo.root, 'docs'), ['init', '--ref', SHA], env);
    const last = preview.stdout.trimEnd().split('\n').at(-1) ?? '';
    expect({ status: preview.status, stderr: preview.stderr, first: preview.stdout.split('\n')[0], last }).toEqual({
      status: 0,
      stderr: '',
      first: `quality-gates init in ${top} (preview: nothing is written)`,
      last: matching(new RegExp(`^To write these changes, run: /quality-gates:init --ref ${SHA} --apply [0-9a-f]{12}$`)),
    });

    expect(entry(join(repo.root, 'docs'), ['init', '--ref', SHA, '--apply', last.split(' ').at(-1) ?? ''], env)).toEqual({
      status: 0,
      stderr: '',
      stdout: [
        `quality-gates init in ${top}`,
        'wrote .claude/quality-gates.json',
        'wrote .gitignore',
        'wrote .editorconfig',
        'wrote app/.config/dotnet-tools.json',
        'wrote .claude/hooks/quality-gates-guard.mjs',
        'wrote .claude/settings.json',
        'wrote CLAUDE.md',
        'wrote .metrics/quality-gates/osv-adoption.txt',
        '',
      ].join('\n'),
    });
    expect(readFileSync(join(repo.root, '.claude', 'hooks', 'quality-gates-guard.mjs'), 'utf8')).toBe(readFileSync('guard/quality-gates-guard.mjs', 'utf8'));
    const { version } = /** @type {{ version: string }} */ (parseJson(readFileSync('.claude-plugin/plugin.json', 'utf8')));
    expect(readFileSync(join(repo.root, '.claude', 'settings.json'), 'utf8')).toBe(shaSettings(version));
  });
});
