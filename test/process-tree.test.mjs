import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Characterisation tests for the process-tree half of runner/exec.mjs: listing a process tree and
// killing it, on Windows and on POSIX. spawnSync and the platform are faked, so the POSIX branches
// run on a Windows machine too; the live POSIX kill of a process group still never runs here.

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  .../** @type {typeof import('node:child_process')} */ (await importOriginal()),
  spawnSync,
}));

const { killTree, processTree } = await import('../runner/exec.mjs');

const ROOT = 'C:\\Win';
const POWERSHELL = join(ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = join(ROOT, 'System32', 'taskkill.exe');
const CIM = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }';

const realPlatform = process.platform;
/** Run as if on `platform`. @param {NodeJS.Platform} platform */
const onPlatform = (platform) => Object.defineProperty(process, 'platform', { value: platform, configurable: true });

beforeEach(() => {
  vi.stubEnv('SystemRoot', ROOT);
});
afterEach(() => {
  onPlatform(realPlatform);
  spawnSync.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** spawnSync answers every call with this result. @param {{ status?: number | null, error?: Error, stdout?: string }} result */
const listing = (result) => spawnSync.mockReturnValue({ status: 0, error: undefined, stdout: '', ...result });

describe('processTree', () => {
  test('an undefined root is an empty tree, without listing the table', () => {
    expect(processTree(undefined)).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  test.each([
    { name: 'Windows, a non-zero exit', platform: 'win32', result: { status: 1 } },
    { name: 'Windows, a spawn error', platform: 'win32', result: { error: new Error('ENOENT') } },
    { name: 'POSIX, a non-zero exit', platform: 'linux', result: { status: 1 } },
    { name: 'POSIX, a timeout', platform: 'linux', result: { status: null, error: new Error('ETIMEDOUT') } },
  ])('a table it cannot list is null: $name', ({ platform, result }) => {
    onPlatform(/** @type {NodeJS.Platform} */ (platform));
    listing(result);
    expect(processTree(10)).toBeNull();
  });

  test('Windows: lists with PowerShell; a child is no older than its parent; self-parented and repeated rows are skipped', () => {
    onPlatform('win32');
    const rows = [
      '10 1 500', // the root
      '11 10 600', // a child
      '12 10 400', // older than the root: the pid was reused, not a child
      '13 11 700', // a grandchild
      '14 11 x', // no creation time: counted as 0, older than its parent
      '10 10 500', // a row that names itself as its parent
      '13 11 700', // listed twice
      'not a row',
      '',
    ];
    listing({ stdout: rows.join('\r\n') });
    expect(processTree(10)).toEqual([10, 11, 13]);
    expect(spawnSync.mock.calls).toEqual([
      [POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', CIM], { windowsHide: true, timeout: 10000, encoding: 'utf8' }],
    ]);
  });

  test('a root missing from the table still collects its children, as if created at 0', () => {
    onPlatform('win32');
    listing({ stdout: '11 10 600\n12 11 0\n' });
    expect(processTree(10)).toEqual([10, 11]);
  });

  test('POSIX: lists with ps, whose rows have no created column', () => {
    onPlatform('linux');
    listing({ stdout: '    1     0\n   10     1\n   11    10\n   12    11\n   20     1\n' });
    expect(processTree(10)).toEqual([10, 11, 12]);
    expect(spawnSync.mock.calls).toEqual([['ps', ['-A', '-o', 'pid=,ppid='], { timeout: 10000, encoding: 'utf8' }]]);
  });
});

describe('killTree', () => {
  test('an undefined pid counts as killed, without killing anything', () => {
    const kill = vi.spyOn(process, 'kill');
    expect(killTree(undefined)).toBe(true);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  test.each([
    { result: { status: 0 }, killed: true },
    { result: { status: 128 }, killed: true },
    { result: { status: 1 }, killed: false },
    { result: { status: 0, error: new Error('ETIMEDOUT') }, killed: false },
  ])('Windows: taskkill /T /F with $result is $killed', ({ result, killed }) => {
    onPlatform('win32');
    listing(result);
    expect(killTree(42)).toBe(killed);
    expect(spawnSync.mock.calls).toEqual([[TASKKILL, ['/PID', '42', '/T', '/F'], { windowsHide: true, timeout: 10000 }]]);
  });

  test.each([
    { name: 'delivered', code: undefined, killed: true },
    { name: 'the group is already gone (ESRCH)', code: 'ESRCH', killed: true },
    { name: 'refused (EPERM)', code: 'EPERM', killed: false },
  ])('POSIX: SIGKILL to the process group, $name', ({ code, killed }) => {
    onPlatform('linux');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (code) throw Object.assign(new Error(code), { code });
      return true;
    });
    expect(killTree(42)).toBe(killed);
    expect(kill.mock.calls).toEqual([[-42, 'SIGKILL']]);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
