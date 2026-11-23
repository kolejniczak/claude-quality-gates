import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { main, USAGE } from '../runner/cli.mjs';
import { runLines } from './support/command-entry.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { matching } from './support/match.mjs';

const CHECKS = 'dotnet-tests, crap, tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene, semgrep, osv-scanner, stryker-net, stryker-js';
const WHOLE = '--whole applies to --mode manual only, without --base or mutate';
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
    { name: '--whole in commit mode', argv: ['--mode', 'commit', '--whole'], message: WHOLE },
    { name: '--whole in push mode', argv: ['--mode', 'push', '--whole'], message: WHOLE },
    { name: '--whole with --base', argv: ['--mode', 'manual', '--whole', '--base', 'main'], message: WHOLE },
    { name: '--whole with mutate', argv: ['mutate', '--whole'], message: WHOLE },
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

describe('which usage error wins when several apply', () => {
  // Every case ends in a usage error before the run starts: from the flags, a rule, or the mutate
  // path. None reaches the module caches, so one folder, in no git repo, serves them all.
  const dir = mkdtempSync(join(tmpdir(), 'qg-rules-'));
  const unknownName = (/** @type {string} */ prefix) => `${prefix}: nope; checks are ${CHECKS}`;
  const messageOf = {
    flag: UNKNOWN_FLAG,
    stray: 'unexpected argument: report',
    mutateFlags: 'mutate takes no --mode or --only',
    targets: 'mutate takes one path or --all, not both',
    all: '--all applies to mutate only',
    mode: '--mode must be commit, push or manual',
    base: '--base applies to --mode manual only',
    unknownOnly: unknownName('unknown check'),
    unknownRequired: unknownName('unknown check in --require'),
    unselectedByMutate: '--require tsc is outside the checks this run selects: stryker-net, stryker-js',
    outside: '../elsewhere is outside the repo',
  };
  const breaks = {
    all: ['--all'],
    base: ['--base', 'main'],
    unknownOnly: ['--only', 'nope'],
    unknownRequired: ['--require', 'nope'],
    unselected: ['--only', 'eslint', '--require', 'tsc'],
  };

  test.each([
    // A flag that does not parse beats every rule.
    { argv: ['report', '--bogus'], winner: 'flag' },
    { argv: ['mutate', '--mode', 'manual', '--bogus'], winner: 'flag' },
    { argv: ['mutate', 'a', 'b', '--bogus'], winner: 'flag' },
    { argv: [...breaks.all, '--bogus'], winner: 'flag' },
    { argv: ['--mode', 'nightly', '--bogus'], winner: 'flag' },
    { argv: ['--mode', 'commit', ...breaks.base, '--bogus'], winner: 'flag' },
    { argv: ['--mode', 'manual', ...breaks.unknownOnly, '--bogus'], winner: 'flag' },
    { argv: ['--mode', 'manual', ...breaks.unknownRequired, '--bogus'], winner: 'flag' },
    { argv: ['--mode', 'manual', ...breaks.unselected, '--bogus'], winner: 'flag' },
    { argv: ['mutate', '../elsewhere', '--bogus'], winner: 'flag' },
    // Without mutate.
    { argv: ['report', '--mode', 'manual', ...breaks.all], winner: 'stray' },
    { argv: ['report'], winner: 'stray' },
    { argv: ['report', '--mode', 'commit', ...breaks.base], winner: 'stray' },
    { argv: ['report', '--mode', 'manual', ...breaks.unknownOnly], winner: 'stray' },
    { argv: ['report', '--mode', 'manual', ...breaks.unknownRequired], winner: 'stray' },
    { argv: ['report', '--mode', 'manual', ...breaks.unselected], winner: 'stray' },
    { argv: [...breaks.all], winner: 'all' },
    { argv: ['--mode', 'commit', ...breaks.base, ...breaks.all], winner: 'all' },
    { argv: ['--mode', 'manual', ...breaks.unknownOnly, ...breaks.all], winner: 'all' },
    { argv: ['--mode', 'manual', ...breaks.unknownRequired, ...breaks.all], winner: 'all' },
    { argv: ['--mode', 'manual', ...breaks.unselected, ...breaks.all], winner: 'all' },
    { argv: ['--mode', 'nightly', ...breaks.base], winner: 'mode' },
    { argv: [...breaks.unknownOnly], winner: 'mode' },
    { argv: [...breaks.unknownRequired], winner: 'mode' },
    { argv: [...breaks.unselected], winner: 'mode' },
    { argv: ['--mode', 'push', ...breaks.base, ...breaks.unknownOnly], winner: 'base' },
    { argv: ['--mode', 'push', ...breaks.base, ...breaks.unknownRequired], winner: 'base' },
    { argv: ['--mode', 'push', ...breaks.base, ...breaks.unselected], winner: 'base' },
    { argv: ['--mode', 'manual', ...breaks.unknownOnly, ...breaks.unknownRequired], winner: 'unknownOnly' },
    { argv: ['--mode', 'manual', ...breaks.unknownOnly, '--require', 'tsc'], winner: 'unknownOnly' },
    { argv: ['--mode', 'manual', '--only', 'eslint', ...breaks.unknownRequired], winner: 'unknownRequired' },
    // With mutate.
    { argv: ['mutate', 'a', 'b', '--mode', 'manual'], winner: 'mutateFlags' },
    { argv: ['mutate', '--mode', 'manual', ...breaks.unknownRequired], winner: 'mutateFlags' },
    { argv: ['mutate', '--mode', 'manual', '--require', 'tsc'], winner: 'mutateFlags' },
    { argv: ['mutate', '../elsewhere', '--mode', 'manual'], winner: 'mutateFlags' },
    { argv: ['mutate', 'a', 'b', ...breaks.unknownRequired], winner: 'targets' },
    { argv: ['mutate', 'a', 'b', '--require', 'tsc'], winner: 'targets' },
    { argv: ['mutate', '../elsewhere', 'b'], winner: 'targets' },
    { argv: ['mutate', ...breaks.unknownRequired], winner: 'unknownRequired' },
    { argv: ['mutate', '../elsewhere', ...breaks.unknownRequired], winner: 'unknownRequired' },
    { argv: ['mutate', '../elsewhere', '--require', 'tsc'], winner: 'unselectedByMutate' },
    // An empty --mode or --only is no --mode or --only to mutate; an empty --base is still a --base.
    { argv: ['mutate', '--mode', '', '../elsewhere'], winner: 'outside' },
    { argv: ['mutate', '--only', '', '../elsewhere'], winner: 'outside' },
    { argv: ['--mode', 'commit', '--base', ''], winner: 'base' },
  ])('$argv fails with the $winner rule', async ({ argv, winner }) => {
    const message = messageOf[/** @type {keyof typeof messageOf} */ (winner)];
    expect(await cli(['--repo', dir, ...argv])).toMatchObject({ code: 2, output: `${message}\n${USAGE}` });
  });
});

describe('--whole', () => {
  test('checks every file in the repo, from the root, whatever the branch base', async () => {
    const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean } });
    const head = repo.git('rev-parse', 'HEAD');
    const run = await repo.gate(['--mode', 'manual', '--whole', '--only', 'gitleaks']);
    expect({ code: run.code, lines: runLines(run.output) }).toEqual({
      code: 0,
      lines: [
        `quality-gates manual in ${topLevel(repo)}`,
        `scope   manual: whole repo, root..${head.slice(0, 12)}, 1 commit, 5 files`,
        `state   commit:${head}`,
        matching(/^config {2}[0-9a-f]{12}$/),
        'PASS  gitleaks [Ns, gitleaks 8.30.1]',
        '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
        'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP',
        'report  .metrics/quality-gates/RUN/result.json',
      ],
    });
    // The whole history up to HEAD, not a range from a base.
    expect(repo.lastCall('gitleaks').slice(0, 3)).toEqual(['git', '--log-opts', head]);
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
