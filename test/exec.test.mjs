import { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';

// Make every tree kill fail, as when taskkill is missing or refused: the run must still settle.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = /** @type {typeof import('node:child_process')} */ (await importOriginal());
  return {
    ...actual,
    spawnSync: (/** @type {string} */ cmd, /** @type {any[]} */ ...rest) =>
      /taskkill/i.test(cmd) ? { status: 1, error: undefined } : actual.spawnSync(cmd, ...rest),
  };
});

const { KILL_GRACE_MS, runTool } = await import('../runner/exec.mjs');

const forever = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];

afterEach(() => vi.restoreAllMocks());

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
    expect(run.durationMs).toBeLessThan(300 + KILL_GRACE_MS);
    expect(run.stderr).toMatch(/could not kill the process tree/);
  }, 15000);

  test('settles after the grace period when the process survives every kill', async () => {
    failTreeKill();
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValue(false);
    const run = await runTool(forever, [], { cwd: tmpdir(), timeoutMs: 300 });
    expect(kill).toHaveBeenCalled();
    expect(run.timedOut).toBe(true);
    expect(run.exitCode).toBeNull();
    expect(run.durationMs).toBeLessThan(300 + KILL_GRACE_MS + 2000);
    expect(run.stderr).toMatch(/did not close \d+ms after the kill; abandoned/);
    const pid = Number(/pid (\d+) did not close/.exec(run.stderr)?.[1]);
    kill.mockRestore();
    process.kill(pid);
  }, 15000);
});
