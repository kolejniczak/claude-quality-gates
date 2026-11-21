import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { onPlatform, restorePlatform } from './support/platform.mjs';

// Tests for runner/exec.mjs with spawn, the process-tree kill and the platform faked: the PATH lookup
// on each platform, and every path through runTool without a real process. The kill itself is
// tested in test/process-tree-kill.test.mjs; test/exec.test.mjs runs the timeout against real processes.

const spawn = vi.hoisted(() => vi.fn());
const killProcessTree = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  .../** @type {typeof import('node:child_process')} */ (await importOriginal()),
  spawn,
}));
vi.mock('../runner/process-tree.mjs', async (importOriginal) => ({
  .../** @type {typeof import('../runner/process-tree.mjs')} */ (await importOriginal()),
  killProcessTree,
}));

const { KILL_GRACE_MS, findOnPath, runTool } = await import('../runner/exec.mjs');
const { KILL_SETTLE_MS } = await import('../runner/process-tree.mjs');

afterEach(() => {
  restorePlatform();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('findOnPath', () => {
  /** A fresh directory holding an empty file for each of `files`. @param {string[]} files */
  const dirWith = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-path-'));
    for (const f of files) writeFileSync(join(dir, f), '');
    return dir;
  };

  test.each([
    { name: 'Windows: PATHEXT defaults to .COM;.EXE;.BAT;.CMD', platform: 'win32', files: ['tool.cmd'], env: {}, found: 'tool.cmd' },
    { name: 'Windows: an extension from PATHEXT is lower-cased', platform: 'win32', files: ['tool.exe'], env: { PATHEXT: '.EXE' }, found: 'tool.exe' },
    { name: 'Windows: a bare name without an extension is not a match', platform: 'win32', files: ['tool'], env: { PATHEXT: '.EXE' }, found: null },
    { name: 'Windows: an empty PATHEXT entry does not match the bare name', platform: 'win32', files: ['tool'], env: { PATHEXT: ';.EXE;' }, found: null },
    { name: 'POSIX: the bare name matches', platform: 'linux', files: ['tool'], env: { PATHEXT: '.EXE' }, found: 'tool' },
    { name: 'POSIX: PATHEXT is ignored', platform: 'linux', files: ['tool.exe'], env: { PATHEXT: '.EXE' }, found: null },
    { name: 'a name that is nowhere is null', platform: 'win32', files: ['other.exe'], env: {}, found: null },
  ])('$name', ({ platform, files, env, found }) => {
    const dir = dirWith(files);
    onPlatform(/** @type {NodeJS.Platform} */ (platform));
    expect(findOnPath('tool', { PATH: dir, ...env })).toBe(found && join(dir, found));
  });

  test('falls back to Path when PATH is unset, and searches the directories in order', () => {
    const first = dirWith([]);
    const second = dirWith(['tool.exe']);
    mkdirSync(join(first, 'tool.exe')); // a directory, not a file: skipped
    onPlatform('win32');
    expect(findOnPath('tool', { Path: [first, '', second].join(delimiter) })).toBe(join(second, 'tool.exe'));
  });

  test('with neither PATH nor Path, finds nothing', () => {
    expect(findOnPath('node', {})).toBeNull();
  });

  test('an absolute name is itself when it is a file, and null otherwise', () => {
    const dir = dirWith(['tool.exe']);
    expect(findOnPath(join(dir, 'tool.exe'), {})).toBe(join(dir, 'tool.exe'));
    expect(findOnPath(join(dir, 'missing.exe'), {})).toBeNull();
    expect(findOnPath(dir, {})).toBeNull();
  });
});

/** A stream stand-in: setEncoding chains, data is emitted by hand. */
class FakeStream extends EventEmitter {
  setEncoding = vi.fn(() => this);
  destroy = vi.fn();
}

/** A spawned child that does nothing until the test emits its events. */
class FakeChild extends EventEmitter {
  /** @param {number | undefined} pid */
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.unref = vi.fn();
  }
}

const OPTIONS = { cwd: 'C:\\work', timeoutMs: 1000, env: { A: '1' } };

/**
 * Start runTool against a fake child, on fake timers.
 * @param {{ pid?: number, command?: string[], platform?: NodeJS.Platform }} [setup] an explicit
 *   `pid: undefined` is a child with no pid, as when the spawn failed
 */
function start(setup = {}) {
  const { command = ['C:\\bin\\tool.exe', '--lead'], platform = 'win32' } = setup;
  onPlatform(platform);
  const child = new FakeChild('pid' in setup ? setup.pid : 42);
  spawn.mockReturnValue(child);
  const run = runTool(command, ['a b', 'c'], OPTIONS);
  return { child, run };
}

/** A ToolRun with the defaults of a run that exits at once with code 0. @param {Partial<import('../runner/exec.mjs').ToolRun>} fields */
const toolRun = (fields) => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  survivors: [],
  durationMs: 0,
  commandLine: 'C:\\bin\\tool.exe --lead "a b" c',
  ...fields,
});

/**
 * The process-tree kill answers with these notes at once, and settles with these survivors and
 * notes `settleMs` later, or without a timer when that is 0.
 * @param {{ notes?: string[], survivors?: number[], settleNotes?: string[], settleMs?: number }} outcome
 */
const fakeKill = ({ notes = [], survivors = [], settleNotes = [], settleMs = 0 }) => {
  const outcome = { survivors, notes: settleNotes };
  /** @param {(value: typeof outcome) => void} resolve */
  const settle = (resolve) => (settleMs ? setTimeout(() => resolve(outcome), settleMs) : resolve(outcome));
  killProcessTree.mockReturnValue({ notes, settled: () => new Promise(settle) });
};

describe('runTool, faked', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    // By default the kill has nothing to say, and every process exits at once.
    fakeKill({});
  });

  test('spawns an executable directly, collects its output, and settles on close', async () => {
    const { child, run } = start();
    child.stdout.emit('data', 'out 1 ');
    child.stdout.emit('data', 'out 2');
    child.stderr.emit('data', 'err');
    await vi.advanceTimersByTimeAsync(250);
    child.emit('close', 3);
    expect(await run).toEqual(toolRun({ exitCode: 3, stdout: 'out 1 out 2', stderr: 'err', durationMs: 250 }));
    expect(spawn.mock.calls).toEqual([['C:\\bin\\tool.exe', ['--lead', 'a b', 'c'], { cwd: 'C:\\work', env: { A: '1' }, windowsHide: true, detached: false }]]);
    expect(child.stdout.setEncoding).toHaveBeenCalledWith('utf8');
  });

  test.each(['C:\\bin\\tool.cmd', 'C:\\bin\\TOOL.BAT'])('Windows: spawns %s through a shell, as one quoted command line', async (exe) => {
    const { child, run } = start({ command: [exe, '--lead'] });
    child.emit('close', 0);
    const commandLine = `${exe} --lead "a b" c`;
    expect(await run).toEqual(toolRun({ commandLine }));
    expect(spawn.mock.calls).toEqual([[commandLine, { cwd: 'C:\\work', env: { A: '1' }, shell: true, windowsHide: true }]]);
  });

  test('POSIX: a .cmd file is spawned directly, detached into its own process group', async () => {
    const { child, run } = start({ command: ['/bin/tool.cmd'], platform: 'linux' });
    child.emit('close', 0);
    expect(await run).toEqual(toolRun({ commandLine: '/bin/tool.cmd "a b" c' }));
    expect(spawn.mock.calls).toEqual([['/bin/tool.cmd', ['a b', 'c'], { cwd: 'C:\\work', env: { A: '1' }, windowsHide: true, detached: true }]]);
  });

  test('settles once: a second close, and an error after it, are ignored', async () => {
    const { child, run } = start();
    child.emit('close', 0);
    child.emit('close', 1);
    child.emit('error', new Error('late'));
    expect(await run).toEqual(toolRun({}));
  });

  test('a spawn error rejects with that error, and a close after it is ignored', async () => {
    const { child, run } = start();
    const error = new Error('spawn C:\bin\tool.exe ENOENT');
    child.emit('error', error);
    child.emit('close', 0);
    child.emit('error', new Error('second'));
    await expect(run).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs + KILL_GRACE_MS);
    expect(killProcessTree).not.toHaveBeenCalled();
  });

  test('a timeout kills the process tree of the root pid, once', async () => {
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    expect(await run).toEqual(toolRun({ exitCode: null, timedOut: true, durationMs: 1000 }));
    expect(killProcessTree.mock.calls).toEqual([[42]]);
  });

  test('a timeout without a pid hands the kill an undefined root', async () => {
    const { child, run } = start({ pid: undefined });
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    expect(await run).toEqual(toolRun({ exitCode: null, timedOut: true, durationMs: 1000 }));
    expect(killProcessTree.mock.calls).toEqual([[undefined]]);
  });

  test.each([
    {
      name: 'an unreadable table and a failed tree kill',
      notes: [
        'could not list the descendants of pid 42; they may outlive the kill unreported',
        'could not kill the process tree of pid 42; killing its 1 processes one by one',
      ],
    },
    { name: 'a failed tree kill over a listed tree', notes: ['could not kill the process tree of pid 42; killing its 3 processes one by one'] },
  ])('the notes of the kill go to stderr at the timeout: $name', async ({ notes }) => {
    fakeKill({ notes });
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', 1);
    const stderr = notes.map((note) => `\n[quality-gates] ${note}`).join('');
    expect(await run).toEqual(toolRun({ exitCode: 1, timedOut: true, durationMs: 1000, stderr }));
  });

  test('a child that does not close within the grace period is abandoned, and a late close is ignored', async () => {
    const { child, run } = start();
    child.stdout.emit('data', 'partial');
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs + KILL_GRACE_MS);
    child.emit('close', 0);
    expect(await run).toEqual(
      toolRun({
        exitCode: null,
        stdout: 'partial',
        timedOut: true,
        durationMs: 4000,
        stderr: '\n[quality-gates] pid 42 did not close 3000ms after the kill; abandoned',
      }),
    );
    expect(child.stdout.destroy).toHaveBeenCalledOnce();
    expect(child.stderr.destroy).toHaveBeenCalledOnce();
    expect(child.unref).toHaveBeenCalledOnce();
  });

  test('a close before the timeout cancels it', async () => {
    const { child, run } = start();
    child.emit('close', 0);
    await run;
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs + KILL_GRACE_MS);
    expect(killProcessTree).not.toHaveBeenCalled();
  });

  test.each([
    { survivors: [43], settleMs: KILL_SETTLE_MS, durationMs: 2000 },
    { survivors: [], settleMs: 40, durationMs: 1040 },
  ])('the run settles with the survivors of the kill, $settleMs ms after the close: $survivors', async ({ survivors, settleMs, durationMs }) => {
    const settleNotes = survivors.length ? ['still running after the kill: pid 43'] : [];
    fakeKill({ survivors, settleNotes, settleMs });
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(KILL_SETTLE_MS);
    const stderr = settleNotes.map((note) => `\n[quality-gates] ${note}`).join('');
    expect(await run).toEqual(toolRun({ exitCode: null, timedOut: true, durationMs, stderr, survivors }));
  });

  test('the notes come in order: the kill, the abandoned pipe, then the survivors', async () => {
    fakeKill({ notes: ['kill note'], survivors: [42], settleNotes: ['still running after the kill: pid 42'], settleMs: KILL_SETTLE_MS });
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs + KILL_GRACE_MS + KILL_SETTLE_MS);
    child.emit('close', 0);
    expect((await run).stderr).toBe(
      '\n[quality-gates] kill note' +
        '\n[quality-gates] pid 42 did not close 3000ms after the kill; abandoned' +
        '\n[quality-gates] still running after the kill: pid 42',
    );
  });
});
