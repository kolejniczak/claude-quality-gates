import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';

const ENTRY = resolve('runner/hook.mjs');

/** Gitleaks is the one commit check left on, so a run is fast and its outcome is the fake's. */
const ONLY_GITLEAKS = { checks: { 'dotnet-tests': { runOn: ['push'] }, codescene: { runOn: ['push'] } } };

/** @param {string} command @param {string} cwd */
const bashInput = (command, cwd) =>
  JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'd' }, tool_use_id: 't' });

/** A fresh directory outside any repo. */
const elsewhere = () => mkdtempSync(join(tmpdir(), 'qg-elsewhere-'));

/**
 * The parts of the hook's output that change from run to run, blanked: durations, run folders,
 * the config hash (the config's own, not what this file tests) and stack frames.
 * @param {string} text
 */
const blank = (text) =>
  text
    .replace(/\[\d+\.\ds,/g, '[Ns,')
    .replace(/quality-gates([\\/])\d[\w-]*-commit/g, 'quality-gates$1RUN')
    .replace(/config {2}[0-9a-f]{12}/g, 'config  HASH')
    .replace(/^ {4}at .*\n/gm, '');

/**
 * Run the hook entry as Claude Code does: hook JSON on stdin, from a fresh directory.
 * @param {string} stdin
 */
function hook(stdin) {
  const r = spawnSync(process.execPath, [ENTRY], { cwd: elsewhere(), input: stdin, encoding: 'utf8' });
  return { status: r.status, stdout: blank(r.stdout), stderr: blank(r.stderr) };
}

/**
 * A gate repo with gitleaks as its only commit check and one staged file.
 * @param {string} gitleaks the fake gitleaks
 */
function stagedRepo(gitleaks) {
  const repo = gateRepo({ tools: { gitleaks }, config: ONLY_GITLEAKS });
  repo.write('app/src/Demo.Core/New.cs', 'class New {}\n');
  repo.git('add', 'app/src/Demo.Core/New.cs');
  const top = resolve(repo.git('rev-parse', '--show-toplevel'));
  const tree = repo.git('write-tree');
  return { repo, top, tree };
}

/** The runner's first lines for a commit run in `top` with one staged file. @param {{ top: string, tree: string }} r */
const runLines = ({ top, tree }) => [
  `quality-gates commit in ${top}`,
  `scope   commit: staged changes (index), 1 file, tree ${tree.slice(0, 12)}`,
  `state   index:${tree}`,
  'config  HASH',
];

/** What gitleaks, the one check, shows when it passes or fails, with the verdict. */
const GITLEAKS_LINES = {
  clean: ['PASS  gitleaks [Ns, gitleaks 8.30.1]', '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json', 'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP'],
  leak: [
    'FAIL  gitleaks [Ns, gitleaks 8.30.1]',
    '      app/src/Demo.Core/Keys.cs:3  aws-access-token: AWS key (uncommitted)',
    '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
    'BLOCK 0 PASS, 1 FAIL, 0 ERROR, 0 SKIP',
  ],
};

/**
 * The runner's whole output for a commit run of gitleaks in a staged repo.
 * @param {{ top: string, tree: string }} run @param {'clean' | 'leak'} outcome
 */
const runOutput = (run, outcome) => [...runLines(run), ...GITLEAKS_LINES[outcome], 'report  .metrics/quality-gates/RUN/result.json'];

/** The hook's whole answer when it blocks with these lines. @param {string[]} lines */
const blocked = (lines) => ({ status: 2, stdout: '', stderr: ['quality-gates blocked this commit.', ...lines, ''].join('\n') });

/** The scope error for a gated path that differs from the index. @param {string} what */
const differs = (what) => `Gated paths differ from the index, so the checks would not see what is committed. Stage or stash them first. ${what}`;

describe('a command that is not a commit', () => {
  test('passes straight through and runs nothing', () => {
    const { repo } = stagedRepo(GITLEAKS.leak);
    expect(hook(bashInput('npm test && git status', repo.root))).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(repo.calls('gitleaks')).toEqual([]);
  });
});

describe('a commit', () => {
  test('that passes the checks goes ahead, and the scope is shown', () => {
    const run = stagedRepo(GITLEAKS.clean);
    expect(hook(bashInput('git commit -m "add New"', run.repo.root))).toEqual({
      status: 0,
      stdout: `${JSON.stringify({ systemMessage: runOutput(run, 'clean').join('\n') })}\n`,
      stderr: '',
    });
    expect(run.repo.lastCall('gitleaks').slice(0, 3)).toEqual(['git', '--pre-commit', '--staged']);
  });

  test('that fails a check is blocked, with the scope and the failing check in the reason', () => {
    const run = stagedRepo(GITLEAKS.leak);
    expect(hook(bashInput('git commit -m "add New"', run.repo.root))).toEqual(blocked(runOutput(run, 'leak')));
  });

  test.each([
    { name: 'an unstaged change', file: 'Calc.cs', what: 'unstaged changes: app/src/Demo.Core/Calc.cs' },
    { name: 'an untracked file', file: 'Loose.cs', what: 'untracked files: app/src/Demo.Core/Loose.cs' },
  ])('with $name in a gated path is refused, and nothing is checked', ({ file, what }) => {
    const run = stagedRepo(GITLEAKS.clean);
    run.repo.write(`app/src/Demo.Core/${file}`, 'changed\n');
    expect(hook(bashInput('git commit -m x', run.repo.root))).toEqual(
      blocked([`quality-gates commit in ${run.top}`, `ERROR scope: ${differs(what)}`, `BLOCK ${differs(what)}`]),
    );
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('that would not commit the index as it is now is refused with the reason', () => {
    const run = stagedRepo(GITLEAKS.clean);
    expect(hook(bashInput('git add -A && git commit -m x', run.repo.root))).toEqual({
      status: 2,
      stdout: '',
      stderr:
        'quality-gates refused this commit: `git add` runs before `git commit` in this command, so the gate would check an index that is not the one committed. Run `git add` on its own first, then `git commit`.\n',
    });
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('in a line that cannot be read reliably is gated in the working directory anyway', () => {
    const run = stagedRepo(GITLEAKS.leak);
    expect(hook(bashInput('bash -c "git commit -m x"', run.repo.root))).toEqual(
      blocked(['quality-gates cannot read this command reliably (git run through bash), so it gates the working directory.', ...runOutput(run, 'leak')]),
    );
  });

  test.each([
    { name: 'git -C', command: (/** @type {string} */ dir) => `git -C "${dir}" commit -m x` },
    { name: 'cd … &&', command: (/** @type {string} */ dir) => `cd "${dir}" && git commit -m x` },
    { name: 'cd to a Git Bash path', command: (/** @type {string} */ dir) => `cd ${gitBashPath(dir)} && git commit -m x` },
  ])('after $name is gated in that repo, not the working directory', ({ command }) => {
    const run = stagedRepo(GITLEAKS.leak);
    expect(hook(bashInput(command(run.repo.root), elsewhere()))).toEqual(blocked(runOutput(run, 'leak')));
  });

  test('in two repos runs the gate in each, and one failing blocks', () => {
    const clean = stagedRepo(GITLEAKS.clean);
    const leaking = stagedRepo(GITLEAKS.leak);
    const command = `git -C "${clean.repo.root}" commit -m x && git -C "${leaking.repo.root}" commit -m y`;
    expect(hook(bashInput(command, elsewhere()))).toEqual(blocked([...runOutput(clean, 'clean'), ...runOutput(leaking, 'leak')]));
  });
});

describe('fails closed', () => {
  test.each([
    { name: 'input that is not JSON', stdin: 'not json', why: 'it is not JSON' },
    { name: 'empty input', stdin: '', why: 'it is not JSON' },
    { name: 'a JSON array', stdin: '[]', why: 'it is not an object' },
    { name: 'another event', stdin: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: '.', tool_input: { command: 'x' } }), why: 'hook_event_name is not PreToolUse' },
    { name: 'another tool', stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: '.', tool_input: { command: 'x' } }), why: 'tool_name is not Bash' },
    { name: 'no command', stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '.', tool_input: {} }), why: 'tool_input.command is not a string' },
    { name: 'no cwd', stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x' } }), why: 'cwd is not a string' },
  ])('$name blocks, naming the cause', ({ stdin, why }) => {
    expect(hook(stdin)).toEqual({ status: 2, stdout: '', stderr: `quality-gates cannot read the hook input, so it blocks: ${why}.\n` });
  });

  test('a commit outside any git repo blocks, naming the directory', () => {
    const dir = elsewhere();
    expect(hook(bashInput('git commit -m x', dir))).toEqual({
      status: 2,
      stdout: '',
      stderr: `quality-gates blocked this commit: ${dir} is not in a git work tree, so the gate cannot tell which repo it commits in.\n`,
    });
  });

  test('a repo with an unreadable quality-gates config blocks, naming the cause', () => {
    const run = stagedRepo(GITLEAKS.clean);
    writeFileSync(join(run.repo.root, '.claude', 'quality-gates.json'), '{ "stacks": ');
    const why = '.claude/quality-gates.json is not valid JSON: Unexpected end of JSON input';
    expect(hook(bashInput('git commit -m x', run.repo.root))).toEqual(blocked([`quality-gates commit in ${run.top}`, `ERROR config: ${why}`, `BLOCK ${why}`]));
  });

  test('a runner crash blocks, naming the error', () => {
    const run = stagedRepo(GITLEAKS.clean);
    run.repo.write('.metrics', 'a file where the output folder goes\n');
    expect(hook(bashInput('git commit -m x', run.repo.root))).toEqual(
      blocked([...runLines(run), `ERROR runner: Error: ENOTDIR: not a directory, mkdir '${join(run.repo.root, '.metrics', 'quality-gates', 'RUN')}'`]),
    );
  });
});

/** A Windows path as Git Bash writes it (C:\a\b -> /c/a/b); other paths as they are. @param {string} dir */
function gitBashPath(dir) {
  return process.platform === 'win32' ? dir.replace(/^([A-Za-z]):/, (/** @type {string} */ _, /** @type {string} */ d) => `/${d.toLowerCase()}`).replaceAll('\\', '/') : dir;
}
