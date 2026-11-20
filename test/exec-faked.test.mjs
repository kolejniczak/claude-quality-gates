import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { onPlatform, restorePlatform } from './support/platform.mjs';

// Tests for runner/exec.mjs with spawn, the process tree and the platform faked: the PATH lookup on
// each platform, and every path through runTool without a real process. test/exec.test.mjs runs the
// timeout against real processes.

const spawn = vi.hoisted(() => vi.fn());
const tree = vi.hoisted(() => ({ listProcessTree: vi.fn(), killTree: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  .../** @type {typeof import('node:child_process')} */ (await importOriginal()),
  spawn,
}));
vi.mock('../runner/process-tree.mjs', () => tree);
// /proc as the liveness probe reads it; every other path reaches the real file system.
const proc = vi.hoisted(() => ({ stat: vi.fn(), exists: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = /** @type {typeof import('node:fs')} */ (await importOriginal());
  /** @param {unknown} p */
  const isProc = (p) => String(p).startsWith('/proc/');
  const fs = {
    existsSync: (/** @type {string} */ p) => (isProc(p) ? Boolean(proc.exists(p)) : actual.existsSync(p)),
    readFileSync: (/** @type {string} */ p, /** @type {BufferEncoding} */ o) => (isProc(p) ? String(proc.stat(p)) : actual.readFileSync(p, o)),
  };
  return { ...actual, ...fs, default: { ...actual, ...fs } };
});

const { KILL_GRACE_MS, KILL_SETTLE_MS, findOnPath, runTool } = await import('../runner/exec.mjs');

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

describe('runTool, faked', () => {
  /** @type {import('vitest').MockInstance} */
  let kill;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    // Every pid is already gone: killPid's SIGKILL and isAlive's probe both throw ESRCH.
    kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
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
    const error = new Error('spawn C:\\bin\\tool.exe ENOENT');
    child.emit('error', error);
    child.emit('close', 0);
    child.emit('error', new Error('second'));
    await expect(run).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs + KILL_GRACE_MS);
    expect(tree.listProcessTree).not.toHaveBeenCalled();
  });

  test('a timeout whose tree kill succeeds still kills each descendant, and not the root', async () => {
    tree.listProcessTree.mockReturnValue([42, 43, 44]);
    tree.killTree.mockReturnValue(true);
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    expect(await run).toEqual(toolRun({ exitCode: null, timedOut: true, durationMs: 1000 }));
    expect(tree.listProcessTree.mock.calls).toEqual([[42]]);
    expect(tree.killTree.mock.calls).toEqual([[42]]);
    expect(kill.mock.calls).toEqual([
      [43, 'SIGKILL'],
      [44, 'SIGKILL'],
      [42, 0],
      [43, 0],
      [44, 0],
    ]);
  });

  test('a timeout that cannot list the tree falls back to the root pid, and kills it when the tree kill fails', async () => {
    tree.listProcessTree.mockReturnValue(null);
    tree.killTree.mockReturnValue(false);
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', 1);
    expect(await run).toEqual(
      toolRun({
        exitCode: 1,
        timedOut: true,
        durationMs: 1000,
        stderr:
          '\n[quality-gates] could not list the descendants of pid 42; they may outlive the kill unreported' +
          '\n[quality-gates] could not kill the process tree of pid 42; killing its 1 processes one by one',
      }),
    );
    expect(kill.mock.calls).toEqual([
      [42, 'SIGKILL'],
      [42, 0],
    ]);
  });

  test('a timeout without a pid has an empty tree and kills nothing itself', async () => {
    tree.listProcessTree.mockReturnValue(null);
    tree.killTree.mockReturnValue(false);
    const { child, run } = start({ pid: undefined });
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    expect(await run).toEqual(
      toolRun({
        exitCode: null,
        timedOut: true,
        durationMs: 1000,
        stderr:
          '\n[quality-gates] could not list the descendants of pid undefined; they may outlive the kill unreported' +
          '\n[quality-gates] could not kill the process tree of pid undefined; killing its 0 processes one by one',
      }),
    );
    expect(tree.killTree.mock.calls).toEqual([[undefined]]);
    expect(kill).not.toHaveBeenCalled();
  });

  test('a child that does not close within the grace period is abandoned, and a late close is ignored', async () => {
    tree.listProcessTree.mockReturnValue([42]);
    tree.killTree.mockReturnValue(true);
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
    expect(tree.listProcessTree).not.toHaveBeenCalled();
  });

  test('a timeout whose tree kill fails over a listed tree kills the root, then each descendant', async () => {
    tree.listProcessTree.mockReturnValue([42, 43, 44]);
    tree.killTree.mockReturnValue(false);
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    expect(await run).toEqual(
      toolRun({
        exitCode: null,
        timedOut: true,
        durationMs: 1000,
        stderr: '\n[quality-gates] could not kill the process tree of pid 42; killing its 3 processes one by one',
      }),
    );
    expect(kill.mock.calls).toEqual([
      [42, 'SIGKILL'],
      [43, 'SIGKILL'],
      [44, 'SIGKILL'],
      [42, 0],
      [43, 0],
      [44, 0],
    ]);
  });

  /** @param {string} code */
  const errno = (code) => Object.assign(new Error(code), { code });
  /** A /proc read of a pid /proc does not list. */
  const gone = () => {
    throw errno('ENOENT');
  };
  /** What signal 0 and /proc show of a process in each state. */
  const STATES = {
    alive: { stat: () => '43 (node) S 1 43', proc: true },
    zombie: { stat: () => '43 (node) Z 1 43', proc: true },
    'reaped after the probe': { stat: gone, proc: true },
    'alive, without /proc': { stat: gone, proc: false },
    EPERM: { signal: 'EPERM' },
    exited: { signal: 'ESRCH' },
  };

  /**
   * Pid 43 shows the next of `states` to each signal-0 probe, the last one sticking; every other
   * pid is gone.
   * @param {(keyof typeof STATES)[]} states
   */
  const probePid43 = (states) => {
    /** @type {{ stat?: () => string, proc?: boolean, signal?: string }} */
    let now = {};
    let probes = 0;
    kill.mockImplementation((pid, signal) => {
      if (pid !== 43 || signal !== 0) throw errno('ESRCH');
      now = STATES[states[Math.min(probes++, states.length - 1)]];
      if (now.signal) throw errno(now.signal);
      return true;
    });
    proc.stat.mockImplementation(() => now.stat?.());
    proc.exists.mockImplementation((p) => p === '/proc/self' && now.proc);
  };

  test.each([
    { states: ['alive'], survivors: [43], durationMs: 2000 },
    { states: ['alive, without /proc'], survivors: [43], durationMs: 2000 },
    { states: ['EPERM'], survivors: [43], durationMs: 2000 },
    { states: ['zombie'], survivors: [], durationMs: 1000 },
    { states: ['reaped after the probe'], survivors: [], durationMs: 1000 },
    { states: ['alive', 'alive', 'exited'], survivors: [], durationMs: 1040 },
  ])('after a timeout, pid 43 seen as $states is a survivor: $survivors', async ({ states, survivors, durationMs }) => {
    tree.listProcessTree.mockReturnValue([42, 43]);
    tree.killTree.mockReturnValue(true);
    probePid43(/** @type {(keyof typeof STATES)[]} */ (states));
    const { child, run } = start();
    await vi.advanceTimersByTimeAsync(OPTIONS.timeoutMs);
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(KILL_SETTLE_MS);
    const stderr = survivors.length ? '\n[quality-gates] still running after the kill: pid 43' : '';
    expect(await run).toEqual(toolRun({ exitCode: null, timedOut: true, durationMs, stderr, survivors }));
  });
});
