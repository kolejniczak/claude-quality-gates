import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { findOnPath } from '../runner/exec.mjs';
import { PINNED } from '../runner/pins.mjs';
import { runGates } from '../runner/run.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { anyOf } from './support/match.mjs';

/** @typedef {import('../runner/exec.mjs').ToolRun} ToolRun */

/**
 * Stand-ins a test sets to replace one function of a runner module; unset, the real one runs.
 * @type {{
 *   loadConfig?: (repoRoot: string) => never,
 *   resolveScope?: (input: unknown) => never,
 *   runTool?: (command: string[], args: string[]) => Promise<ToolRun>,
 * }}
 */
const stand = vi.hoisted(() => ({}));

vi.mock('../runner/config.mjs', async (importOriginal) => {
  const actual = /** @type {typeof import('../runner/config.mjs')} */ (await importOriginal());
  return { ...actual, loadConfig: (/** @type {string} */ root) => (stand.loadConfig ?? actual.loadConfig)(root) };
});
vi.mock('../runner/scope.mjs', async (importOriginal) => {
  const actual = /** @type {typeof import('../runner/scope.mjs')} */ (await importOriginal());
  return {
    ...actual,
    resolveScope: (/** @type {Parameters<typeof actual.resolveScope>[0]} */ input) => (stand.resolveScope ?? actual.resolveScope)(input),
  };
});
vi.mock('../runner/exec.mjs', async (importOriginal) => {
  const actual = /** @type {typeof import('../runner/exec.mjs')} */ (await importOriginal());
  return {
    ...actual,
    runTool: (/** @type {string[]} */ command, /** @type {string[]} */ args, /** @type {Parameters<typeof actual.runTool>[2]} */ options) =>
      stand.runTool ? stand.runTool(command, args) : actual.runTool(command, args, options),
  };
});

const PATH = process.env.PATH;
/** @type {string[]} */
const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete stand.loadConfig;
  delete stand.resolveScope;
  delete stand.runTool;
  process.env.PATH = PATH;
});

const GITLEAKS_CLEAN = `if (args[0] === 'version') { console.log('8.30.1'); process.exit(0); }
fs.writeFileSync(arg('--report-path'), '[]'); process.exit(0);`;

/** A gate repo with a clean fake gitleaks and one uncommitted file, so a manual run has a scope. @param {Record<string, unknown>} [config] */
function gitleaksRepo(config) {
  const repo = gateRepo({ tools: { gitleaks: GITLEAKS_CLEAN }, config });
  repo.write('app/src/Demo.Core/New.cs', '// new\n');
  return repo;
}

/** A finished tool run with the fields a test sets. @param {Partial<ToolRun>} fields @returns {ToolRun} */
const toolRun = (fields) => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, survivors: [], durationMs: 5, commandLine: 'tool', ...fields });

/**
 * Stand in for runTool: the version run of `tool` gets what `version` returns or throws; every other run, what `other` does.
 * @param {keyof typeof PINNED} tool @param {() => ToolRun} version @param {(command: string[]) => ToolRun} [other]
 */
function standInRunTool(tool, version, other = () => toolRun({})) {
  const isVersion = (/** @type {string[]} */ args) => args.join(' ') === PINNED[tool].versionArgs.join(' ');
  stand.runTool = (command, args) => Promise.resolve().then(() => (isVersion(args) ? version() : other(command)));
}

/** @param {import('./support/gate-repo.mjs').GateRepo} repo @param {string} check */
const runOnly = (repo, check) => repo.gate(['--mode', 'manual', '--only', check]);

describe('runGates before the checks run', () => {
  test('an invalid config is ERROR config, and the report stops there', async () => {
    const repo = gateRepo();
    repo.write('.claude/quality-gates.json', '{}');
    /** @type {string[]} */
    const log = [];
    const report = await runGates({ repoRoot: repo.root, mode: 'manual', log: (l) => log.push(l) });
    const error = '.claude/quality-gates.json does not match the schema:\n  (root): missing required property "stacks"';
    expect(log).toEqual([`ERROR config: ${error}`]);
    expect(report).toEqual({
      startedAt: anyOf(String),
      mode: 'manual',
      reportOnly: false,
      required: [],
      repoRoot: repo.root,
      scope: null,
      stateId: null,
      configHash: null,
      notGated: [],
      uncommitted: [],
      results: [],
      error,
      usageError: null,
      verdict: 'BLOCK',
      reportPath: null,
    });
  });

  test.each([
    ['loading the config', 'loadConfig'],
    ['resolving the scope', 'resolveScope'],
  ])('an error from %s that is not a config or scope error is rethrown', async (_, step) => {
    const repo = gateRepo();
    const boom = new Error('disk on fire');
    stand[/** @type {'loadConfig' | 'resolveScope'} */ (step)] = () => {
      throw boom;
    };
    await expect(runGates({ repoRoot: repo.root, mode: 'manual' })).rejects.toBe(boom);
  });

  test('more than 5 uncommitted files: warns about 5 and counts the rest', async () => {
    const repo = gitleaksRepo();
    for (const n of [1, 2, 3, 4, 5, 6]) repo.write(`docs/note-${n}.md`, `${n}\n`);
    const { output, ran } = await runOnly(repo, 'gitleaks');
    expect(output.split('\n').filter((l) => l.startsWith('warning'))).toEqual([
      'warning uncommitted: app/src/Demo.Core/New.cs',
      'warning uncommitted: docs/note-1.md',
      'warning uncommitted: docs/note-2.md',
      'warning uncommitted: docs/note-3.md',
      'warning uncommitted: docs/note-4.md',
      'warning … and 2 more uncommitted files (listed in result.json)',
    ]);
    expect(ran().uncommitted).toHaveLength(7);
  });

  test("without a now, checks see today's date", async () => {
    const report = JSON.stringify({ results: [] });
    const osv = `if (args[0] === '--version') { console.log('osv-scanner version: 2.7.1'); process.exit(0); }
fs.writeFileSync(arg('--output-file'), ${JSON.stringify(report)});`;
    const repo = gateRepo({ tools: { 'osv-scanner': osv } });
    const entry = (/** @type {string} */ id, /** @type {string} */ until) => `[[IgnoredVulns]]\nid = "${id}"\n# package: NuGet/P\neffectiveUntil = ${until}\nreason = "r"\n`;
    repo.write('osv-scanner.toml', `${entry('OLD', '2000-01-01')}\n${entry('FAR', '2999-12-31')}`);
    const { result } = await runOnly(repo, 'osv-scanner');
    expect(result('osv-scanner').findings.map((f) => f.message)).toEqual(['IgnoredVulns OLD: expired on 2000-01-01']);
  });
});

describe('a check run', () => {
  test('a timeout names the processes still running after the kill', async () => {
    const repo = gitleaksRepo({ checks: { gitleaks: { timeoutSeconds: 1 } } });
    standInRunTool(
      'gitleaks',
      () => toolRun({ stdout: '8.30.1' }),
      () => toolRun({ exitCode: null, timedOut: true, survivors: [4242, 4343], commandLine: 'gitleaks git' }),
    );
    const { result } = await runOnly(repo, 'gitleaks');
    expect(result('gitleaks')).toMatchObject({
      status: 'ERROR',
      error: 'gitleaks timed out after 1s (still running after the kill: pid 4242, 4343): gitleaks git',
    });
  });
});

describe('resolving a pinned tool', () => {
  test('a tool that is not on PATH and not configured runs through its fallback command', async () => {
    const repo = gitleaksRepo({ checks: { jscpd: { paths: ['app'] } } });
    const bin = mkdtempSync(join(tmpdir(), 'qg-bin-'));
    tempDirs.push(bin);
    const npx = join(bin, process.platform === 'win32' ? 'npx.cmd' : 'npx');
    writeFileSync(npx, '', { mode: 0o755 });
    const git = findOnPath('git');
    if (!git) throw new Error('git is not on PATH');
    process.env.PATH = [bin, dirname(git)].join(delimiter);
    standInRunTool(
      'jscpd',
      () => toolRun({ stdout: PINNED.jscpd.version }),
      (command) => {
        throw new Error(`ran ${command.join(' ')}`);
      },
    );
    const { result } = await runOnly(repo, 'jscpd');
    expect(result('jscpd')).toMatchObject({ status: 'ERROR', error: `ran ${npx} --yes jscpd@${PINNED.jscpd.version}` });
  });

  test('a version run that cannot start means the tool is missing', async () => {
    const repo = gitleaksRepo();
    standInRunTool('gitleaks', () => {
      throw new Error('spawn EACCES');
    });
    const { result } = await runOnly(repo, 'gitleaks');
    expect(result('gitleaks')).toMatchObject({
      status: 'ERROR',
      error: `gitleaks is not installed (not found on PATH). Install: ${PINNED.gitleaks.install} (spawn EACCES)`,
    });
  });

  test.each([
    ['prints no version', { exitCode: 3, stdout: 'no version', stderr: ' here\n' }, '(exit 3): no version here'],
    ['timed out', { exitCode: null, timedOut: true, stdout: '8.30.1' }, '(exit null): 8.30.1'],
  ])('a version run that %s is ERROR', async (_, run, tail) => {
    const repo = gitleaksRepo();
    standInRunTool('gitleaks', () => toolRun({ commandLine: 'gitleaks version', ...run }));
    const { result } = await runOnly(repo, 'gitleaks');
    expect(result('gitleaks')).toMatchObject({ status: 'ERROR', error: `gitleaks: cannot read its version from \`gitleaks version\` ${tail}` });
  });
});
