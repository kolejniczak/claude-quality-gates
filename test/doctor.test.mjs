// doctor: every tool the repo's enabled checks need, with pinned and found versions and the install
// command of each one missing or wrong, all in one report. Tools are fakes on PATH.
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { describe, expect, test } from 'vitest';
import { main } from '../runner/cli.mjs';
import { doctor } from '../runner/doctor.mjs';
import { findOnPath, parseVersion } from '../runner/exec.mjs';
import { DOTNET_SDK_INSTALL, DOTNET_STRYKER_INSTALL, GIT_INSTALL, PINNED, nodeInstall, npmAdd } from '../runner/pins.mjs';
import { entry } from './support/command-entry.mjs';
import { MANIFEST, prints } from './support/fake-tools.mjs';
import { tsPackage } from './support/gate-repo.mjs';
import { makeRepo } from './support/git-repo.mjs';
import { pathEnv, pathTools } from './support/path-tools.mjs';

/** Every tool a TypeScript repo's checks need, on PATH at the pinned version. */
const ALL_TOOLS = {
  node: prints('v24.1.0'),
  git: prints('git version 2.47.1.windows.1'),
  gitleaks: prints('8.30.1'),
  'osv-scanner': prints('osv-scanner version: 2.7.1'),
  semgrep: prints('1.185.0'),
  cs: prints('1.0.58'),
  jscpd: prints('5.4.2'),
};

/**
 * ALL_TOOLS with these changes: a body replaces a tool's, null takes it off PATH.
 * @param {Record<string, string | null>} changes
 * @returns {Record<string, string>}
 */
const toolsWith = (changes) => Object.fromEntries(Object.entries({ ...ALL_TOOLS, ...changes }).flatMap(([name, body]) => (body === null ? [] : [[name, body]])));

/** The npm packages the TypeScript checks run, as the lock file pins them. */
const LOCKED = {
  typescript: '5.9.3',
  eslint: '9.39.5',
  vitest: '5.1.0',
  '@vitest/coverage-istanbul': '5.1.0',
  '@typescript-eslint/typescript-estree': '8.73.0',
  '@stryker-mutator/core': '9.1.0',
  '@stryker-mutator/vitest-runner': '9.1.0',
};

/** LOCKED without these packages. @param {...string} names */
const lockedWithout = (...names) => Object.fromEntries(Object.entries(LOCKED).filter(([name]) => !names.includes(name)));

const CONFIG = '.claude/quality-gates.json';
const TS_CHECKS = 'tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene, semgrep, osv-scanner, stryker-js';

/**
 * A repo with a TypeScript package at its root and the config `config` (null: none; a string:
 * written as it is).
 * @param {{ config?: unknown, locked?: Record<string, string>, installed?: Record<string, string> }} [o]
 */
function tsRepo({ config = { stacks: { typescript: { paths: ['.'] } } }, locked = LOCKED, installed = locked } = {}) {
  const repo = makeRepo('qg-doctor-');
  tsPackage(repo, '.', locked, installed);
  if (config !== null) repo.write(CONFIG, typeof config === 'string' ? config : JSON.stringify(config));
  return repo;
}

/**
 * Run doctor on a repo with these fake tools on PATH, collecting its output.
 * @param {{ root: string }} repo @param {Record<string, string>} tools
 */
const run = (repo, tools) => runWith(repo, pathTools(tools));

/**
 * Run doctor on a repo with PATH set to `bin`, collecting its output.
 * @param {{ root: string }} repo @param {string} bin
 */
async function runWith(repo, bin) {
  /** @type {string[]} */
  const out = [];
  const code = await doctor({ repoRoot: repo.root, env: pathEnv(bin), log: (line) => out.push(line) });
  return { code, out };
}

/** @param {string} root */
const head = (root) => [`quality-gates doctor in ${root} (report-only: installs nothing)`, `config  ${CONFIG}: on ${TS_CHECKS}`, ''];

/** The rows of a TypeScript repo with every tool there. */
const ALL_ROWS = [
  'OK      node: pinned >=24 (engines), found 24.1.0 (for every check)',
  'OK      git: pinned any version, found 2.47.1 (for every check)',
  'OK      typescript in .: pinned 5.9.3 (package-lock.json), found 5.9.3 (for tsc)',
  'OK      eslint in .: pinned 9.39.5 (package-lock.json), found 9.39.5 (for eslint)',
  'OK      vitest in .: pinned 5.1.0 (package-lock.json), found 5.1.0 (for vitest)',
  'OK      @vitest/coverage-istanbul in .: pinned 5.1.0 (package-lock.json), found 5.1.0 (for vitest)',
  'OK      @typescript-eslint/typescript-estree in .: pinned 8.73.0 (package-lock.json), found 8.73.0 (for ts-crap)',
  'OK      jscpd: pinned 5.4.2, found 5.4.2 (for jscpd)',
  'OK      gitleaks: pinned 8.30.1, found 8.30.1 (for gitleaks)',
  'OK      cs: pinned 1.0.58, found 1.0.58 (for codescene)',
  'OK      semgrep: pinned 1.185.0, found 1.185.0 (for semgrep)',
  'OK      osv-scanner: pinned 2.7.1, found 2.7.1 (for osv-scanner)',
  'OK      @stryker-mutator/core in .: pinned 9.1.0 (package-lock.json), found 9.1.0 (for stryker-js)',
  'OK      @stryker-mutator/vitest-runner in .: pinned 9.1.0 (package-lock.json), found 9.1.0 (for stryker-js)',
];

/**
 * ALL_ROWS with the row of each named tool replaced.
 * @param {Record<string, string[] | undefined>} replaced the row's start ("OK      <tool>") -> its lines now
 */
const rowsWith = (replaced) => ALL_ROWS.flatMap((row) => Object.entries(replaced).find(([start]) => row.startsWith(`OK      ${start}:`))?.[1] ?? [row]);

describe('doctor on a TypeScript repo', () => {
  test('every tool there at its pin: one OK row each, and exit 0', async () => {
    const repo = tsRepo();
    expect(await run(repo, ALL_TOOLS)).toEqual({
      code: 0,
      out: [...head(repo.root), ...ALL_ROWS, '', 'doctor: all 14 tools the checks on need are there at their pinned versions'],
    });
  });

  test.each([
    {
      name: 'one tool missing',
      tools: toolsWith({ gitleaks: null }),
      rows: { gitleaks: ['MISSING gitleaks: pinned 8.30.1, found not found (for gitleaks)', `        install: ${PINNED.gitleaks.install}`] },
      verdict: 'doctor: 1 of 14 tools missing or wrong: gitleaks',
    },
    {
      name: 'one tool at the wrong version',
      tools: toolsWith({ semgrep: prints('1.100.0') }),
      rows: { semgrep: ['WRONG   semgrep: pinned 1.185.0, found 1.100.0 (for semgrep)', `        install: ${PINNED.semgrep.install}`] },
      verdict: 'doctor: 1 of 14 tools missing or wrong: semgrep',
    },
    {
      name: 'Node too old',
      tools: toolsWith({ node: prints('v20.11.0') }),
      rows: { node: ['WRONG   node: pinned >=24 (engines), found 20.11.0 (for every check)', `        install: ${nodeInstall('>=24')}`] },
      verdict: 'doctor: 1 of 14 tools missing or wrong: node',
    },
    {
      name: 'every problem at once',
      tools: toolsWith({ node: null, git: null, cs: null, 'osv-scanner': prints('osv-scanner version: 2.6.0') }),
      rows: {
        node: ['MISSING node: pinned >=24 (engines), found not found (for every check)', `        install: ${nodeInstall('>=24')}`],
        git: ['MISSING git: pinned any version, found not found (for every check)', `        install: ${GIT_INSTALL}`],
        cs: ['MISSING cs: pinned 1.0.58, found not found (for codescene)', `        install: ${PINNED.cs.install}`],
        'osv-scanner': ['WRONG   osv-scanner: pinned 2.7.1, found 2.6.0 (for osv-scanner)', `        install: ${PINNED['osv-scanner'].install}`],
      },
      verdict: 'doctor: 4 of 14 tools missing or wrong: node, git, cs, osv-scanner',
    },
  ])('$name: reported with its install command, and exit 1', async ({ tools, rows, verdict }) => {
    const repo = tsRepo();
    expect(await run(repo, tools)).toEqual({ code: 1, out: [...head(repo.root), ...rowsWith(rows), '', verdict] });
  });

  test('a check the config turns off is listed as off, and its tool is not needed', async () => {
    const repo = tsRepo({ config: { stacks: { typescript: { paths: ['.'] } }, checks: { semgrep: { enabled: false }, gitleaks: { enabled: false } } } });
    const on = 'tsc, eslint, prettier, vitest, ts-crap, jscpd, codescene, osv-scanner, stryker-js';
    expect(await run(repo, toolsWith({ semgrep: null, gitleaks: null }))).toEqual({
      code: 0,
      out: [
        `quality-gates doctor in ${repo.root} (report-only: installs nothing)`,
        `config  ${CONFIG}: on ${on}; off gitleaks, semgrep`,
        '',
        ...ALL_ROWS.filter((row) => !/^OK {6}(gitleaks|semgrep):/.test(row)),
        '',
        'doctor: all 12 tools the checks on need are there at their pinned versions',
      ],
    });
  });

  test('a tool whose version cannot be read is an ERROR row', async () => {
    const repo = tsRepo();
    const bin = pathTools(toolsWith({ gitleaks: prints('no version here') }));
    const gitleaks = findOnPath('gitleaks', pathEnv(bin));
    const rows = rowsWith({ gitleaks: ['ERROR   gitleaks: pinned 8.30.1, found an unreadable version (for gitleaks)', `        gitleaks: cannot read its version from \`${gitleaks} version\` (exit 0): no version here`] });
    expect(await runWith(repo, bin)).toEqual({ code: 1, out: [...head(repo.root), ...rows, '', 'doctor: 1 of 14 tools missing or wrong: gitleaks'] });
  });

  test('jscpd not on PATH is the one npx starts, run and checked like the runner does', async () => {
    const repo = tsRepo();
    expect(await run(repo, toolsWith({ jscpd: null, npx: prints('5.4.2') }))).toEqual({ code: 0, out: [...head(repo.root), ...ALL_ROWS, '', 'doctor: all 14 tools the checks on need are there at their pinned versions'] });
  });

  test('jscpd not on PATH, with an npx that cannot start the pinned one, is not OK', async () => {
    const repo = tsRepo();
    const rows = rowsWith({ jscpd: ['WRONG   jscpd: pinned 5.4.2, found 5.3.0 (for jscpd)', `        install: ${PINNED.jscpd.install}`] });
    expect(await run(repo, toolsWith({ jscpd: null, npx: prints('5.3.0') }))).toEqual({ code: 1, out: [...head(repo.root), ...rows, '', 'doctor: 1 of 14 tools missing or wrong: jscpd'] });
  });

  test('a package that uses Prettier needs it in its lock file', async () => {
    const repo = tsRepo({ locked: { ...LOCKED, prettier: '3.6.2' } });
    const eslint = /** @type {string} */ (ALL_ROWS.find((row) => row.startsWith('OK      eslint in .:')));
    const rows = rowsWith({ 'eslint in .': [eslint, 'OK      prettier in .: pinned 3.6.2 (package-lock.json), found 3.6.2 (for prettier)'] });
    expect(await run(repo, ALL_TOOLS)).toEqual({ code: 0, out: [...head(repo.root), ...rows, '', 'doctor: all 15 tools the checks on need are there at their pinned versions'] });
  });
});

describe('doctor on per-repo tools', () => {
  test.each([
    {
      name: 'StrykerJS missing from the lock file',
      locked: lockedWithout('@stryker-mutator/core', '@stryker-mutator/vitest-runner'),
      rows: {
        '@stryker-mutator/core in .': ['MISSING @stryker-mutator/core in .: pinned none (not in package-lock.json), found not found (for stryker-js)', `        install: ${npmAdd('@stryker-mutator/core', '.')}`],
        '@stryker-mutator/vitest-runner in .': ['MISSING @stryker-mutator/vitest-runner in .: pinned none (not in package-lock.json), found not found (for stryker-js)', `        install: ${npmAdd('@stryker-mutator/vitest-runner', '.')}`],
      },
      verdict: 'doctor: 2 of 14 tools missing or wrong: @stryker-mutator/core in ., @stryker-mutator/vitest-runner in .',
    },
    {
      name: 'a locked package not installed, another at another version',
      installed: { ...lockedWithout('eslint'), typescript: '5.8.0' },
      rows: {
        'typescript in .': ['WRONG   typescript in .: pinned 5.9.3 (package-lock.json), found 5.8.0 (for tsc)', '        install: npm ci in .'],
        'eslint in .': ['MISSING eslint in .: pinned 9.39.5 (package-lock.json), found not found (for eslint)', '        install: npm ci in .'],
      },
      verdict: 'doctor: 2 of 14 tools missing or wrong: typescript in ., eslint in .',
    },
  ])('$name', async ({ locked, installed, rows, verdict }) => {
    const repo = tsRepo({ locked, installed });
    const { code, out } = await run(repo, ALL_TOOLS);
    expect({ code, out }).toEqual({ code: 1, out: [...head(repo.root), ...rowsWith(rows), '', verdict] });
  });

  test('a TypeScript package without a lock file is an ERROR row per package tool', async () => {
    const repo = makeRepo('qg-doctor-');
    repo.write('web/package.json', '{}');
    repo.write(CONFIG, JSON.stringify({ stacks: { typescript: { paths: ['web'] } } }));
    const message = `        No package-lock.json for ${repo.root}${process.platform === 'win32' ? '\\' : '/'}web; tool versions come from the lock file, so commit one (npm install).`;
    const npmRow = (/** @type {string} */ row) => /^OK {6}(.+) in \.: .* \((for .+)\)$/.exec(row);
    const rows = ALL_ROWS.flatMap((row) => {
      const npm = npmRow(row);
      return npm ? [`ERROR   ${npm[1]} in web: pinned none, found not found (${npm[2]})`, message] : [row];
    });
    const failed = ALL_ROWS.flatMap((row) => npmRow(row)?.slice(1, 2).map((name) => `${name} in web`) ?? []);
    expect(await run(repo, ALL_TOOLS)).toEqual({ code: 1, out: [...head(repo.root), ...rows, '', `doctor: ${failed.length} of 14 tools missing or wrong: ${failed.join(', ')}`] });
  });

  /** A .NET repo: a solution under app, with `manifest` as its tool manifest (null: none). @param {string | null} manifest */
  function dotnetRepo(manifest) {
    const repo = makeRepo('qg-doctor-');
    repo.write('app/Demo.slnx', '<Solution />\n');
    if (manifest !== null) repo.write('app/.config/dotnet-tools.json', manifest);
    repo.write(CONFIG, JSON.stringify({ stacks: { dotnet: { paths: ['app'], solution: 'app/Demo.slnx' } } }));
    return repo;
  }

  const DOTNET_HEAD = (/** @type {string} */ root) => [
    `quality-gates doctor in ${root} (report-only: installs nothing)`,
    `config  ${CONFIG}: on dotnet-tests, crap, jscpd, gitleaks, codescene, osv-scanner, stryker-net`,
    '',
    'OK      node: pinned >=24 (engines), found 24.1.0 (for every check)',
    'OK      git: pinned any version, found 2.47.1 (for every check)',
  ];
  const DOTNET_GLOBAL = [
    'OK      jscpd: pinned 5.4.2, found 5.4.2 (for jscpd)',
    'OK      gitleaks: pinned 8.30.1, found 8.30.1 (for gitleaks)',
    'OK      cs: pinned 1.0.58, found 1.0.58 (for codescene)',
    'OK      osv-scanner: pinned 2.7.1, found 2.7.1 (for osv-scanner)',
  ];
  const DOTNET_PATH_TOOLS = toolsWith({ semgrep: null, dotnet: prints('8.0.404') });

  test.each([
    { name: 'pinned in the tool manifest', manifest: MANIFEST, stryker: ['OK      dotnet-stryker: pinned 5.0.0, found 5.0.0 in app/.config/dotnet-tools.json (for stryker-net)'], code: 0, verdict: 'doctor: all 8 tools the checks on need are there at their pinned versions' },
    {
      name: 'no tool manifest',
      manifest: null,
      stryker: ['MISSING dotnet-stryker: pinned 5.0.0, found not found (for stryker-net)', `        install: ${DOTNET_STRYKER_INSTALL}`],
      code: 1,
      verdict: 'doctor: 1 of 8 tools missing or wrong: dotnet-stryker',
    },
    {
      name: 'another version in the manifest',
      manifest: MANIFEST.replace('5.0.0', '4.4.0'),
      stryker: ['WRONG   dotnet-stryker: pinned 5.0.0, found 4.4.0 in app/.config/dotnet-tools.json (for stryker-net)', `        install: ${DOTNET_STRYKER_INSTALL}`],
      code: 1,
      verdict: 'doctor: 1 of 8 tools missing or wrong: dotnet-stryker',
    },
  ])('.NET: Stryker.NET $name', async ({ manifest, stryker, code, verdict }) => {
    const repo = dotnetRepo(manifest);
    expect(await run(repo, DOTNET_PATH_TOOLS)).toEqual({
      code,
      out: [...DOTNET_HEAD(repo.root), 'OK      dotnet: pinned any version (global.json pins the SDK), found 8.0.404 (for dotnet-tests, stryker-net)', ...DOTNET_GLOBAL, ...stryker, '', verdict],
    });
  });

  test('.NET: no dotnet on PATH', async () => {
    const repo = dotnetRepo(MANIFEST);
    const dotnet = ['MISSING dotnet: pinned any version (global.json pins the SDK), found not found (for dotnet-tests, stryker-net)', `        install: ${DOTNET_SDK_INSTALL}`];
    const stryker = 'OK      dotnet-stryker: pinned 5.0.0, found 5.0.0 in app/.config/dotnet-tools.json (for stryker-net)';
    expect(await run(repo, toolsWith({ semgrep: null }))).toEqual({ code: 1, out: [...DOTNET_HEAD(repo.root), ...dotnet, ...DOTNET_GLOBAL, stryker, '', 'doctor: 1 of 8 tools missing or wrong: dotnet'] });
  });
});

/** What every check would need, as doctor lists it without a config. */
const WOULD_NEED = [
  'what each check would need',
  `  dotnet-tests  dotnet: ${DOTNET_SDK_INSTALL}`,
  "  crap          nothing of its own: it reads dotnet-tests' coverage",
  `  tsc           typescript in each TypeScript package's lock file: ${npmAdd('typescript', '<package>')}`,
  `  eslint        eslint in each TypeScript package's lock file: ${npmAdd('eslint', '<package>')}`,
  `  prettier      prettier in each TypeScript package's lock file that uses Prettier: ${npmAdd('prettier', '<package>')}`,
  `  vitest        vitest in each TypeScript package's lock file: ${npmAdd('vitest', '<package>')}; @vitest/coverage-istanbul in each TypeScript package's lock file: ${npmAdd('@vitest/coverage-istanbul', '<package>')}`,
  `  ts-crap       @typescript-eslint/typescript-estree in each TypeScript package's lock file: ${npmAdd('@typescript-eslint/typescript-estree', '<package>')}`,
  `  jscpd         jscpd 5.4.2: ${PINNED.jscpd.install}`,
  `  gitleaks      gitleaks 8.30.1: ${PINNED.gitleaks.install}`,
  `  codescene     cs 1.0.58: ${PINNED.cs.install}`,
  `  semgrep       semgrep 1.185.0: ${PINNED.semgrep.install}`,
  `  osv-scanner   osv-scanner 2.7.1: ${PINNED['osv-scanner'].install}`,
  `  stryker-net   dotnet: ${DOTNET_SDK_INSTALL}; dotnet-stryker 5.0.0 in the solution's tool manifest: ${DOTNET_STRYKER_INSTALL}`,
  `  stryker-js    @stryker-mutator/core in each TypeScript package's lock file: ${npmAdd('@stryker-mutator/core', '<package>')}; @stryker-mutator/vitest-runner in each TypeScript package's lock file: ${npmAdd('@stryker-mutator/vitest-runner', '<package>')}`,
];

describe('doctor without a usable config', () => {
  test.each([
    { name: 'no config', config: null, problem: (/** @type {string} */ root) => `No config at ${CONFIG} (${root}${process.platform === 'win32' ? '\\.claude\\' : '/.claude/'}quality-gates.json).` },
    { name: 'a config that is not JSON', config: '{', problem: () => `${CONFIG} is not valid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)` },
  ])('$name: says so, lists what each check would need, and exits 1', async ({ config, problem }) => {
    const repo = tsRepo({ config });
    expect(await run(repo, ALL_TOOLS)).toEqual({
      code: 1,
      out: [
        `quality-gates doctor in ${repo.root} (report-only: installs nothing)`,
        `config  ${problem(repo.root)} No check is on: /quality-gates:init sets one up.`,
        '',
        'OK      node: pinned >=24 (engines), found 24.1.0 (for every check)',
        'OK      git: pinned any version, found 2.47.1 (for every check)',
        '',
        ...WOULD_NEED,
        '',
        'doctor: no usable config, so no check is on',
      ],
    });
  });
});

describe('doctor from the command line', () => {
  test('cli.mjs doctor reports on --repo and exits with the verdict', async () => {
    const repo = tsRepo();
    /** @type {string[]} */
    const out = [];
    const code = await main(['doctor', '--repo', repo.root], { log: (line) => out.push(line), env: pathEnv(pathTools(toolsWith({ gitleaks: null }))) });
    expect({ code, out }).toEqual({ code: 1, out: [...head(repo.root), ...rowsWith({ gitleaks: ['MISSING gitleaks: pinned 8.30.1, found not found (for gitleaks)', `        install: ${PINNED.gitleaks.install}`] }), '', 'doctor: 1 of 14 tools missing or wrong: gitleaks'] });
  });

  test.each([
    { args: ['doctor', '--mode', 'push'], message: 'unexpected argument: --mode' },
    { args: ['doctor', 'now'], message: 'unexpected argument: now' },
    { args: ['doctor', '--repo'], message: '--repo needs a folder' },
    { args: ['doctor', '--repo', '.', 'now'], message: 'unexpected argument: now' },
  ])('cli.mjs $args is a usage error', async ({ args, message }) => {
    /** @type {string[]} */
    const out = [];
    expect({ code: await main(args, { log: (line) => out.push(line) }), out }).toEqual({ code: 2, out: [`${message}\nusage: cli.mjs doctor [--repo <dir>]`] });
  });

  test('/quality-gates:doctor runs the same report from the repo, and exits 0 (report-only)', () => {
    // The real git finds the repo, so it is on PATH after the fakes, in place of a fake git.
    const repo = tsRepo();
    const realGit = /** @type {string} */ (findOnPath('git'));
    const gitVersion = parseVersion(spawnSync(realGit, ['--version'], { encoding: 'utf8' }).stdout);
    const env = pathEnv(pathTools(toolsWith({ git: null })), dirname(realGit));
    const { status, stdout, stderr } = entry(repo.root, ['doctor'], env);
    const rows = rowsWith({ git: [`OK      git: pinned any version, found ${gitVersion} (for every check)`] });
    const expected = [...head(repo.root), ...rows, '', 'doctor: all 14 tools the checks on need are there at their pinned versions'];
    expect({ status, out: stdout.trimEnd().split(/\r?\n/), stderr }).toEqual({ status: 0, out: expected, stderr: '' });
  });
});
