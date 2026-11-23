import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { runnerArgv } from '../runner/commands.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';

const ENTRY = resolve('runner/commands.mjs');

/** Run the plugin's command entry the way a skill's shell line does: from the repo, with argv. @param {string} cwd @param {string[]} args */
function entry(cwd, args) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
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

  test('an unknown command is refused', () => {
    expect(() => runnerArgv('audit', [])).toThrow(new Error('unknown command: audit; commands are check, mutate'));
  });
});

describe('the entry, run from the repo Claude works in', () => {
  test.each([
    { name: 'mutate with a path outside the repo', args: ['mutate', '../elsewhere'], stdout: '../elsewhere is outside the repo\nusage: /quality-gates:mutate [path | --all]\n' },
    { name: 'mutate with two paths', args: ['mutate', 'a', 'b'], stdout: 'mutate takes one path or --all, not both\nusage: /quality-gates:mutate [path | --all]\n' },
    { name: 'check with a stray argument', args: ['check', 'please'], stdout: 'unexpected argument: please\nusage: /quality-gates:check\n' },
  ])('$name shows the runner usage error with the command usage, and exits 0', ({ args, stdout }) => {
    const repo = gateRepo();
    expect(entry(repo.root, args)).toEqual({ status: 0, stdout, stderr: '' });
  });

  test('an unknown command exits 2 with the message', () => {
    const repo = gateRepo();
    expect(entry(repo.root, ['audit'])).toEqual({ status: 2, stdout: '', stderr: 'unknown command: audit; commands are check, mutate\n' });
  });

  test.each([
    {
      name: 'a SKIP stays a SKIP, with its reason',
      gitleaks: GITLEAKS.clean,
      dirty: false,
      scope: (/** @type {string} */ head) => `manual: merge-base with main, ${head}..${head}, 0 commits, 0 files`,
      lines: ['SKIP  gitleaks [Ns, gitleaks 8.30.1]', '      skipped: no commits and no uncommitted files in scope', 'PASS  0 PASS, 0 FAIL, 0 ERROR, 1 SKIP'],
    },
    {
      name: 'a FAIL is BLOCK, though report-only exits 0',
      gitleaks: GITLEAKS.leak,
      dirty: true,
      scope: (/** @type {string} */ head) => `manual: merge-base with main, ${head}..${head}, 0 commits, 1 file; plus 1 uncommitted file (working tree checked)`,
      lines: [
        'FAIL  gitleaks [Ns, gitleaks 8.30.1]',
        '      app/src/Demo.Core/Keys.cs:3  aws-access-token: AWS key (uncommitted)',
        '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
        'BLOCK 0 PASS, 1 FAIL, 0 ERROR, 0 SKIP',
      ],
    },
  ])('check runs the manual scope in the working directory and shows each status and the verdict: $name', ({ gitleaks, dirty, scope, lines }) => {
    const repo = gateRepo({ tools: { gitleaks } });
    if (dirty) repo.write('docs/new.md', 'new\n');
    const top = resolve(repo.git('rev-parse', '--show-toplevel'));
    const head = repo.git('rev-parse', 'HEAD');
    const { status, stdout } = entry(repo.root, ['check', '--only', 'gitleaks']);
    const shown = stdout.replace(/\[\d+\.\ds,/g, '[Ns,').replace(/quality-gates\/[\w-]+-manual\//g, 'quality-gates/RUN/');
    expect({ status, shown }).toEqual({
      status: 0,
      shown: [
        `quality-gates manual (report-only: never blocks) in ${top}`,
        `scope   ${scope(head.slice(0, 12))}`,
        `state   ${dirty ? shown.split('\n')[2].slice(8) : `commit:${head}`}`,
        `config  ${shown.split('\n')[3].slice(8)}`,
        ...(dirty ? ['warning uncommitted: docs/new.md'] : []),
        ...lines,
        'report  .metrics/quality-gates/RUN/result.json',
        '',
      ].join('\n'),
    });
  });
});
