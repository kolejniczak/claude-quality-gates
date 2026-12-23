import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';

// Make every tree kill fail, as when taskkill is missing or refused: the run must still settle.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = /** @type {typeof import('node:child_process')} */ (await importOriginal());
  return {
    ...actual,
    spawnSync: (
      /** @type {string} */ cmd,
      /** @type {readonly string[] | undefined} */ args,
      /** @type {import('node:child_process').SpawnSyncOptions | undefined} */ options,
    ) => (/taskkill/i.test(cmd) ? { status: 1, error: undefined } : actual.spawnSync(cmd, args, options)),
  };
});

const { KILL_GRACE_MS, runTool } = await import('../runner/exec.mjs');
const { KILL_SETTLE_MS, TOOL_TIMEOUT_MS, isAlive, killProcessTree, listProcessTree, systemOs } = await import('../runner/process-tree.mjs');
const { spawn } = await import('node:child_process');

const forever = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];

/** A parent that starts a grandchild, prints the grandchild's pid, and runs forever. */
const withGrandchild = [
  process.execPath,
  '-e',
  `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
   console.log('grandchild ' + c.pid);
   setInterval(() => {}, 1000);`,
];

/** Start withGrandchild and wait until its grandchild runs: the pids of both. */
async function startWithGrandchild() {
  const child = spawn(withGrandchild[0], withGrandchild.slice(1));
  /** @type {string} */
  const line = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(String(d))));
  return { parent: Number(child.pid), grandchild: Number(/grandchild (\d+)/.exec(line)?.[1]) };
}

/** Kill the processes among `pids` still running, so a failed test leaves none: which they were. @param {number[]} pids */
function killLeftovers(pids) {
  const left = pids.filter((pid) => isAlive(pid));
  for (const pid of left) process.kill(pid, 'SIGKILL');
  return left;
}

afterEach(() => vi.restoreAllMocks());

describe('killProcessTree on real processes', () => {
  /** The real system, except that every kill is refused and the tree is the root alone. @type {import('../runner/process-tree.mjs').ProcessOs} */
  const refusingKills = {
    ...systemOs,
    table: () => [],
    killTree: () => false,
    signal: (pid, signal) => {
      if (signal !== 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      systemOs.signal(pid, 0);
    },
  };

  test('waits for a process that exits within the settle time, and reports one that does not', async () => {
    const brief = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
    const stays = spawn(forever[0], forever.slice(1));
    const [exited, survived] = await Promise.all([brief, stays].map((c) => killProcessTree(c.pid, refusingKills).settled()));
    stays.kill('SIGKILL');
    expect(exited).toEqual({ survivors: [], notes: [] });
    expect(survived).toEqual({ survivors: [stays.pid], notes: [`still running after the kill: pid ${stays.pid}`] });
  }, 15000);

  // The table is given: on a loaded machine the real listing can outlast TOOL_TIMEOUT_MS, and then
  // only the root is killed. The next test covers the real listing.
  test('kills the descendants too when the tree kill fails', async () => {
    const { parent, grandchild } = await startWithGrandchild();
    const table = () => [
      { pid: parent, ppid: process.pid, created: 0 },
      { pid: grandchild, ppid: parent, created: 0 },
    ];
    const { survivors } = await killProcessTree(parent, { ...systemOs, table, killTree: () => false }).settled();
    expect(killLeftovers([parent, grandchild])).toEqual([]);
    expect(survivors).toEqual([]);
  }, 30000);

  test('the real process table lists a grandchild', async ({ skip }) => {
    const { parent, grandchild } = await startWithGrandchild();
    const started = Date.now();
    const tree = listProcessTree(parent);
    const timedOut = tree === null && Date.now() - started >= TOOL_TIMEOUT_MS;
    killLeftovers([parent, grandchild]);
    skip(timedOut, `listing the processes took over ${TOOL_TIMEOUT_MS}ms: the machine is too loaded`);
    expect(tree).toEqual(expect.arrayContaining([parent, grandchild]));
  }, 30000);
});

/** The tree kill fails: taskkill via the mock above on Windows, the process-group kill elsewhere. */
function failTreeKill() {
  if (process.platform === 'win32') return;
  vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  });
}

describe('runTool timeout', () => {
  test('kills the process itself when the tree kill fails', async () => {
    failTreeKill();
    const run = await runTool(forever, [], { cwd: tmpdir(), timeoutMs: 300 });
    expect(run.timedOut).toBe(true);
    expect(run.stderr).toMatch(/could not kill the process tree/);
    expect(run.stderr).not.toMatch(/abandoned/);
    expect(run.survivors).toEqual([]);
  }, 15000);

  test('settles after the grace period when the process survives every kill', async () => {
    // Every kill is refused; the liveness probe (signal 0) still works.
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) return realKill(pid, 0);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    const run = await runTool(forever, [], { cwd: tmpdir(), timeoutMs: 300 });
    kill.mockRestore();
    const pid = Number(/pid (\d+) did not close/.exec(run.stderr)?.[1]);
    for (const p of run.survivors) if (isAlive(p)) process.kill(p);
    expect(run.timedOut).toBe(true);
    expect(run.exitCode).toBeNull();
    // It waits out the grace period, and settles within runTool's bound: the timeout, the time to
    // list the tree (at most TOOL_TIMEOUT_MS; taskkill is mocked), the grace and the settle time.
    expect(run.durationMs).toBeGreaterThanOrEqual(300 + KILL_GRACE_MS);
    expect(run.durationMs).toBeLessThan(300 + TOOL_TIMEOUT_MS + KILL_GRACE_MS + KILL_SETTLE_MS + 1000);
    expect(run.stderr).toMatch(/did not close \d+ms after the kill; abandoned/);
    expect(run.survivors).toContain(pid);
    expect(run.stderr).toMatch(new RegExp(`still running after the kill: pid ${pid}`));
  }, 30000);
});
