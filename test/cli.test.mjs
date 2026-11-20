import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { main, USAGE } from '../runner/cli.mjs';
import { gateRepo } from './support/gate-repo.mjs';

const CHECKS = 'dotnet-tests, crap, tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene, semgrep, osv-scanner, stryker-net, stryker-js';
const UNKNOWN_FLAG =
  "Unknown option '--bogus'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--bogus\"";

/**
 * Run main, collecting what it logs.
 * @param {string[]} argv
 * @param {(line: string) => void} [onLine] called before each line is kept; it may throw
 */
async function cli(argv, onLine = () => {}) {
  /** @type {string[]} */
  const out = [];
  const code = await main(argv, {
    log: (line) => {
      onLine(line);
      out.push(line);
    },
  });
  return { code, output: out.join('\n') };
}

/** The repo root as main reports it: git's top level, resolved. @param {{ git: (...args: string[]) => string }} repo */
const topLevel = (repo) => resolve(repo.git('rev-parse', '--show-toplevel'));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usage errors', () => {
  test.each([
    { name: 'an unknown flag', argv: ['--bogus'], message: UNKNOWN_FLAG },
    { name: 'an unexpected positional argument', argv: ['report', '--mode', 'manual'], message: 'unexpected argument: report' },
    { name: 'mutate with --mode', argv: ['mutate', '--mode', 'manual'], message: 'mutate takes no --mode or --only' },
    { name: 'mutate with --only', argv: ['mutate', '--only', 'stryker-js'], message: 'mutate takes no --mode or --only' },
    { name: 'mutate with two paths', argv: ['mutate', 'a', 'b'], message: 'mutate takes one path or --all, not both' },
    { name: 'mutate with a path and --all', argv: ['mutate', 'a', '--all'], message: 'mutate takes one path or --all, not both' },
    { name: '--all without mutate', argv: ['--mode', 'manual', '--all'], message: '--all applies to mutate only' },
    { name: 'a missing --mode', argv: [], message: '--mode must be commit, push or manual' },
    { name: 'an invalid --mode', argv: ['--mode', 'nightly'], message: '--mode must be commit, push or manual' },
    { name: '--base in commit mode', argv: ['--mode', 'commit', '--base', 'main'], message: '--base applies to --mode manual only' },
    { name: '--base in push mode', argv: ['--mode', 'push', '--base', 'main'], message: '--base applies to --mode manual only' },
    { name: 'an --only of no names', argv: ['--mode', 'manual', '--only', ','], message: `unknown check: (none given); checks are ${CHECKS}` },
  ])('$name exits 2 with the message and the usage', async ({ argv, message }) => {
    expect(await cli(argv)).toMatchObject({ code: 2, output: `${message}\n${USAGE}` });
  });

  test.each([
    { name: 'a usage error', argv: ['--mode', 'nightly', '--report-only'], message: '--mode must be commit, push or manual' },
    { name: 'a bad flag', argv: ['--bogus', '--report-only'], message: UNKNOWN_FLAG },
  ])('$name under --report-only exits 0', async ({ argv, message }) => {
    expect(await cli(argv)).toMatchObject({ code: 0, output: `${message}\n${USAGE}` });
  });

  test.each([
    { name: 'a path above the repo', path: '../elsewhere' },
    { name: 'the repo root itself', path: '.' },
  ])('mutate with $name is outside the repo', async ({ path }) => {
    const repo = gateRepo();
    expect(await cli(['--repo', repo.root, 'mutate', path])).toMatchObject({ code: 2, output: `${path} is outside the repo\n${USAGE}` });
  });

  test('without io, main logs to console.log', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['--mode', 'nightly'])).toBe(2);
    expect(logged.mock.calls).toEqual([[`--mode must be commit, push or manual\n${USAGE}`]]);
  });
});

describe('finding the repo', () => {
  test.each([
    { name: 'exits 2', flags: [], code: 2, header: 'quality-gates mutate' },
    { name: 'exits 0 under --report-only', flags: ['--report-only'], code: 0, header: 'quality-gates mutate (report-only: never blocks)' },
  ])('with no --repo, main climbs from the cwd to the top level; a usage error from the run $name', async ({ flags, code, header }) => {
    const repo = gateRepo();
    vi.spyOn(process, 'cwd').mockReturnValue(join(repo.root, 'docs'));
    expect(await cli(['mutate', 'docs', ...flags])).toMatchObject({
      code,
      output: `${header} in ${topLevel(repo)}\nERROR docs holds no source file of a gated stack`,
    });
  });

  test('outside a git repo, the start folder is the repo root', async () => {
    const dir = resolve(mkdtempSync(join(tmpdir(), 'qg-nogit-')));
    const noConfig = `No config at .claude/quality-gates.json (${join(dir, '.claude', 'quality-gates.json')}).`;
    expect(await cli(['--repo', dir, '--mode', 'manual'])).toMatchObject({
      code: 1,
      output: [`quality-gates manual in ${dir}`, `ERROR config: ${noConfig}`, `BLOCK ${noConfig}`].join('\n'),
    });
  });
});

describe('the catch-all', () => {
  const boom = Object.assign(new Error('boom'), { stack: 'Error: boom\n    at test' });
  const throwOnScope = (/** @type {string} */ line) => {
    if (line.startsWith('scope')) throw boom;
  };

  test.each([
    { name: 'blocks with exit 1', flags: [], code: 1, header: 'quality-gates manual' },
    { name: 'exits 0 under --report-only', flags: ['--report-only'], code: 0, header: 'quality-gates manual (report-only: never blocks)' },
  ])('an error thrown during the run is logged as ERROR runner and $name', async ({ flags, code, header }) => {
    const repo = gateRepo();
    const run = await cli(['--repo', repo.root, '--mode', 'manual', ...flags], throwOnScope);
    expect(run).toMatchObject({ code, output: `${header} in ${topLevel(repo)}\nERROR runner: Error: boom\n    at test` });
  });
});
