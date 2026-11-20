import { afterEach, describe, expect, test, vi } from 'vitest';

// Tests for isAlive with the process table faked: signal 0 through a spy on process.kill, and
// /proc through node:fs. test/exec.test.mjs probes real processes.

const fs = vi.hoisted(() => ({ readFileSync: vi.fn(), existsSync: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = /** @type {typeof import('node:fs')} */ (await importOriginal());
  return { ...actual, ...fs, default: { ...actual, ...fs } };
});

const { isAlive } = await import('../runner/exec.mjs');

/** @param {string} code */
const fsError = (code) => Object.assign(new Error(code), { code });

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('isAlive', () => {
  test('a zombie reaped between the signal-0 probe and the /proc read is not alive', () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    fs.existsSync.mockImplementation((p) => p === '/proc/self');
    fs.readFileSync.mockImplementation(() => {
      throw fsError('ENOENT');
    });
    expect(isAlive(4242)).toBe(false);
  });

  test('without /proc (Windows, macOS), a process signal 0 reaches is alive', () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    fs.existsSync.mockReturnValue(false);
    fs.readFileSync.mockImplementation(() => {
      throw fsError('ENOENT');
    });
    expect(isAlive(4242)).toBe(true);
  });

  test.each([
    { state: 'S', alive: true },
    { state: 'Z', alive: false },
  ])('a process in state $state in /proc is alive: $alive', ({ state, alive }) => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    fs.existsSync.mockReturnValue(true);
    fs.readFileSync.mockReturnValue(`4242 (node) ${state} 1 4242`);
    expect(isAlive(4242)).toBe(alive);
  });
});
