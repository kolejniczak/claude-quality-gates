import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KILL_SETTLE_MS, killProcessTree } from '../runner/process-tree.mjs';

// The whole kill of a timed-out process tree, through killProcessTree, against a scripted process
// table: list the tree, kill it (or the root when that fails), kill each descendant, wait for them
// to exit, report the survivors. Nothing is mocked; the table stands in for the operating system.

/** @typedef {'alive' | 'exited' | 'zombie' | 'reaped after the probe' | 'EPERM'} State */

/** @param {string} code */
const errno = (code) => Object.assign(new Error(code), { code });

/**
 * What signal 0 and /proc/<pid>/stat show of a process in each state: the errno signal 0 throws,
 * or the state letter in /proc (null: /proc no longer lists it).
 * @type {Record<State, { errno?: string, stat?: string | null }>}
 */
const PROBE = {
  alive: { stat: 'S' },
  zombie: { stat: 'Z' },
  'reaped after the probe': { stat: null },
  EPERM: { errno: 'EPERM' },
  exited: { errno: 'ESRCH' },
};

/**
 * A scripted operating system, and the calls made to it. Each pid in `states` shows its states to
 * the signal-0 probes in turn, the last one sticking, and the first one before any probe; any
 * other pid has exited.
 * @param {{ rows: import('../runner/process-tree.mjs').ProcessRow[] | null, states?: Record<number, State[]>, treeKill?: boolean, proc?: boolean }} script
 *   proc: false is a system without /proc (Windows, macOS)
 */
function scriptedOs({ rows, states = {}, treeKill = true, proc = true }) {
  /** @type {unknown[][]} */
  const calls = [];
  /** @type {Map<number, number>} */
  const probes = new Map();
  /** @param {number} pid @returns {State} */
  const stateOf = (pid) => {
    const script = states[pid] ?? ['exited'];
    return script[Math.min(Math.max((probes.get(pid) ?? 0) - 1, 0), script.length - 1)];
  };
  /** @type {import('../runner/process-tree.mjs').ProcessOs} */
  const os = {
    table: () => (calls.push(['table']), rows),
    killTree: (root) => (calls.push(['killTree', root]), treeKill),
    signal: (pid, signal) => {
      calls.push(['signal', pid, signal]);
      if (signal === 0) probes.set(pid, (probes.get(pid) ?? 0) + 1);
      const { errno: code } = PROBE[stateOf(pid)];
      if (code) throw errno(code);
    },
    procStat: (pid) => {
      const { stat } = PROBE[stateOf(pid)];
      if (!proc || !stat) throw errno('ENOENT');
      return `${pid} (node) ${stat} 1 ${pid}`;
    },
    hasProc: () => proc,
  };
  return { os, calls };
}

/** Rows for a root 42 with a child 43 and a grandchild 44. */
const TREE = [
  { pid: 42, ppid: 1, created: 0 },
  { pid: 43, ppid: 42, created: 0 },
  { pid: 44, ppid: 43, created: 0 },
];

/**
 * Kill the tree of `root` and wait for it to settle; `at` is when it settled.
 * @param {number | undefined} root @param {import('../runner/process-tree.mjs').ProcessOs} os
 */
async function killAndSettle(root, os) {
  const kill = killProcessTree(root, os);
  const settled = kill.settled().then(({ survivors, notes }) => ({ survivors, settleNotes: notes, at: Date.now() }));
  await vi.advanceTimersByTimeAsync(KILL_SETTLE_MS);
  return { notes: kill.notes, ...(await settled) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('killProcessTree', () => {
  test('lists the tree before the kill, kills the tree, then each descendant, and probes them all', async () => {
    const { os, calls } = scriptedOs({ rows: TREE });
    expect(await killAndSettle(42, os)).toEqual({ notes: [], survivors: [], settleNotes: [], at: 0 });
    expect(calls).toEqual([
      ['table'],
      ['killTree', 42],
      ['signal', 43, 'SIGKILL'],
      ['signal', 44, 'SIGKILL'],
      ['signal', 42, 0],
      ['signal', 43, 0],
      ['signal', 44, 0],
    ]);
  });

  test('a failed tree kill over a listed tree kills the root, then each descendant', async () => {
    const { os, calls } = scriptedOs({ rows: TREE, treeKill: false });
    expect(await killAndSettle(42, os)).toEqual({
      notes: ['could not kill the process tree of pid 42; killing its 3 processes one by one'],
      survivors: [],
      settleNotes: [],
      at: 0,
    });
    expect(calls.slice(0, 5)).toEqual([['table'], ['killTree', 42], ['signal', 42, 'SIGKILL'], ['signal', 43, 'SIGKILL'], ['signal', 44, 'SIGKILL']]);
  });

  test('an unreadable table and a failed tree kill fall back to killing the root alone', async () => {
    const { os, calls } = scriptedOs({ rows: null, treeKill: false });
    expect(await killAndSettle(42, os)).toEqual({
      notes: [
        'could not list the descendants of pid 42; they may outlive the kill unreported',
        'could not kill the process tree of pid 42; killing its 1 processes one by one',
      ],
      survivors: [],
      settleNotes: [],
      at: 0,
    });
    expect(calls).toEqual([['table'], ['killTree', 42], ['signal', 42, 'SIGKILL'], ['signal', 42, 0]]);
  });

  test('without a root, kills nothing and nothing survives', async () => {
    const { os, calls } = scriptedOs({ rows: null, treeKill: false });
    expect(await killAndSettle(undefined, os)).toEqual({ notes: [], survivors: [], settleNotes: [], at: 0 });
    expect(calls).toEqual([]);
  });

  test.each([
    { states: ['alive'], proc: true, survivors: [43], at: 1000 },
    { states: ['alive'], proc: false, survivors: [43], at: 1000 },
    { states: ['EPERM'], proc: true, survivors: [43], at: 1000 },
    { states: ['zombie'], proc: true, survivors: [], at: 0 },
    { states: ['reaped after the probe'], proc: true, survivors: [], at: 0 },
    { states: ['alive', 'alive', 'exited'], proc: true, survivors: [], at: 40 },
  ])('pid 43 seen as $states (with /proc: $proc) is a survivor: $survivors', async ({ states, proc, survivors, at }) => {
    const { os } = scriptedOs({ rows: TREE.slice(0, 2), states: { 43: /** @type {State[]} */ (states) }, proc });
    const settleNotes = survivors.length ? ['still running after the kill: pid 43'] : [];
    expect(await killAndSettle(42, os)).toEqual({ notes: [], survivors, settleNotes, at });
  });

  test('every survivor is named in one note, in tree order', async () => {
    const { os } = scriptedOs({ rows: TREE, states: { 42: ['alive'], 43: ['exited'], 44: ['EPERM'] } });
    expect(await killAndSettle(42, os)).toEqual({ notes: [], survivors: [42, 44], settleNotes: ['still running after the kill: pid 42, 44'], at: 1000 });
  });
});
