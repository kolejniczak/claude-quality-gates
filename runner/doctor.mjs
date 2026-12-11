// doctor: every tool the repo's enabled checks need, plus Node and git, in one report. Each row
// gives the pinned version, the version found (or "not found") and, for a tool missing or at
// another version, the command that installs it. It reads the repo's config and never installs
// anything. Without a usable config it says so and lists what each check would need.
//
// Exit code: 0 when every tool is there at its pin, 1 otherwise (and without a usable config).

import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { usesPrettier } from './checks/prettier.mjs';
import { strykerManifest } from './checks/stryker-net.mjs';
import { ConfigError, loadConfig } from './config.mjs';
import { ToolMissingError, ToolVersionError, errorMessage, findOnPath, parseVersion, runTool } from './exec.mjs';
import { isObject, parseJson } from './json.mjs';
import { lockState } from './node-tools.mjs';
import { resolvePinnedTool } from './pinned-tool.mjs';
import { DOTNET_SDK_INSTALL, DOTNET_STRYKER, DOTNET_STRYKER_INSTALL, GIT_INSTALL, JSCPD_NPX, NPM_RESTORE, PINNED, nodeInstall, npmAdd } from './pins.mjs';
import { CHECKS } from './run.mjs';

/** The plugin doctor belongs to: its package.json says which Node it needs. */
const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * @typedef {import('./config.mjs').Config} Config
 * @typedef {'OK' | 'MISSING' | 'WRONG' | 'ERROR'} RowStatus
 * @typedef {{ status: RowStatus, tool: string, pinned: string, found: string | null, fix?: string }} Row
 *   fix: shown under a row that is not OK: `install: <command>`, or what went wrong
 * @typedef {Row & { for: string[] }} CheckRow a row and the checks that need its tool
 * @typedef {{ repoRoot: string, config: Config, env: NodeJS.ProcessEnv }} Repo
 * @typedef {{ key: string, needs: string, rows: (repo: Repo) => Row[] | Promise<Row[]> }} Need
 *   needs: what the tool is and how to install it, for a repo without a config
 * @typedef {{ repoRoot: string, env: NodeJS.ProcessEnv, log: (line: string) => void, plugin?: string }} DoctorInput
 */

/**
 * The report.
 * @param {DoctorInput} input
 * @returns {Promise<number>} 0 when every tool is there at its pin, else 1
 */
export async function doctor({ repoRoot, env, log, plugin = PLUGIN_ROOT }) {
  const print = (/** @type {string[]} */ lines) => lines.forEach((line) => log(line));
  const everyCheck = (/** @type {Row} */ row) => ({ ...row, for: ['every check'] });
  const base = [everyCheck(await nodeRow(plugin, repoRoot, env)), everyCheck(await gitRow(repoRoot, env))];
  const title = `quality-gates doctor in ${repoRoot} (report-only: installs nothing)`;
  const loaded = readConfig(repoRoot);
  if ('problem' in loaded) {
    print([title, `config  ${loaded.problem} No check is on: /quality-gates:init sets one up.`, '', ...base.flatMap(formatRow), '', ...wouldNeed(), '', 'doctor: no usable config, so no check is on']);
    return 1;
  }
  const applying = CHECKS.filter((check) => check.applies(loaded.config));
  const on = applying.filter((check) => loaded.config.checks[check.name].enabled);
  const off = applying.filter((check) => !on.includes(check)).map((c) => c.name).sort();
  const rows = [...base, ...(await checkRows(on, { repoRoot, config: loaded.config, env }))];
  const problems = rows.filter((row) => row.status !== 'OK');
  const offList = off.length ? `; off ${off.join(', ')}` : '';
  print([title, `config  .claude/quality-gates.json: on ${on.map((c) => c.name).join(', ')}${offList}`, '', ...rows.flatMap(formatRow), '', verdict(rows, problems)]);
  return problems.length ? 1 : 0;
}

/** @param {Row[]} rows @param {Row[]} problems */
function verdict(rows, problems) {
  if (!problems.length) return `doctor: all ${rows.length} tools the checks on need are there at their pinned versions`;
  return `doctor: ${problems.length} of ${rows.length} tools missing or wrong: ${problems.map((r) => r.tool).join(', ')}`;
}

/**
 * The repo's config, or why there is no usable one.
 * @param {string} repoRoot @returns {{ config: Config } | { problem: string }}
 */
function readConfig(repoRoot) {
  try {
    return { config: loadConfig(repoRoot).config };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { problem: e.message };
  }
}

/**
 * A row as lines: the row, and under one that is not OK, its fix.
 * @param {Row & { for?: string[] }} row
 * @returns {string[]}
 */
export function formatRow(row) {
  const checks = row.for?.length ? ` (for ${row.for.join(', ')})` : '';
  const line = `${row.status.padEnd(8)}${row.tool}: pinned ${row.pinned}, found ${row.found ?? 'not found'}${checks}`;
  return row.status === 'OK' || !row.fix ? [line] : [line, `${' '.repeat(8)}${row.fix}`];
}

/**
 * The rows of the tools the checks need, each tool once, with the checks that need it.
 * @param {import('./run.mjs').Check[]} on @param {Repo} repo
 * @returns {Promise<CheckRow[]>}
 */
async function checkRows(on, repo) {
  /** @type {Map<Row, string[]>} */
  const checksOf = new Map();
  for (const [check, rows] of await rowsByCheck(on, repo)) {
    for (const row of rows) checksOf.set(row, [...(checksOf.get(row) ?? []), check]);
  }
  return [...checksOf].map(([row, checks]) => ({ ...row, for: checks }));
}

/**
 * Each check's tool rows, in the checks' order. A tool two checks need is looked at once, and both
 * get the same row.
 * @param {import('./run.mjs').Check[]} checks @param {Repo} repo
 * @returns {Promise<Map<import('./config.mjs').CheckName, Row[]>>}
 */
export async function rowsByCheck(checks, repo) {
  /** @type {Map<string, Row[]>} */
  const byNeed = new Map();
  /** @type {Map<import('./config.mjs').CheckName, Row[]>} */
  const byCheck = new Map();
  for (const check of checks) {
    const rows = [];
    for (const need of NEEDS[check.name]) {
      const found = byNeed.get(need.key) ?? (await need.rows(repo));
      byNeed.set(need.key, found);
      rows.push(...found);
    }
    byCheck.set(check.name, rows);
  }
  return byCheck;
}

/** What each check would need, for a repo without a usable config. */
function wouldNeed() {
  const width = Math.max(...CHECKS.map((c) => c.name.length)) + 2;
  return [
    'what each check would need',
    ...CHECKS.map((c) => `  ${c.name.padEnd(width)}${NEEDS[c.name].map((need) => need.needs).join('; ') || "nothing of its own: it reads dotnet-tests' coverage"}`),
  ];
}

/**
 * A pinned global tool's row: found through the config's override or PATH, like the runner finds it.
 * @param {import('./pins.mjs').PinnedName} name @param {import('./pinned-tool.mjs').PinnedToolInput} input
 * @returns {Promise<Row>}
 */
export async function pinnedRow(name, input) {
  const pin = PINNED[name];
  const row = { tool: name, pinned: pin.version };
  try {
    return { ...row, status: 'OK', found: (await resolvePinnedTool(name, input)).version };
  } catch (e) {
    if (e instanceof ToolMissingError) return { ...row, status: 'MISSING', found: null, fix: `install: ${pin.install}` };
    if (e instanceof ToolVersionError) return { ...row, status: 'WRONG', found: e.found, fix: `install: ${pin.install}` };
    return { ...row, status: 'ERROR', found: 'an unreadable version', fix: errorMessage(e) };
  }
}

/**
 * What `<command> --version` says: the version, nothing on PATH (or nothing that starts), or a
 * version that cannot be read.
 * @param {string[]} command @param {string} cwd @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ version: string } | { missing: true } | { error: string }>}
 */
async function probe(command, cwd, env) {
  const exe = findOnPath(command[0], env);
  if (!exe) return { missing: true };
  let run;
  try {
    run = await runTool([exe, ...command.slice(1)], ['--version'], { cwd, env, timeoutMs: 60_000 });
  } catch {
    return { missing: true };
  }
  const version = parseVersion(`${run.stdout}\n${run.stderr}`);
  return version ? { version } : { error: `${command[0]}: cannot read its version from \`${run.commandLine}\` (exit ${run.exitCode})` };
}

/**
 * The row of a tool any version of which will do.
 * @param {string} tool @param {string} pinned @param {Awaited<ReturnType<typeof probe>>} probed @param {string} install
 * @returns {Row}
 */
function anyVersionRow(tool, pinned, probed, install) {
  if ('version' in probed) return { status: 'OK', tool, pinned, found: probed.version };
  if ('error' in probed) return { status: 'ERROR', tool, pinned, found: 'an unreadable version', fix: probed.error };
  return { status: 'MISSING', tool, pinned, found: null, fix: `install: ${install}` };
}

/** @param {string} repoRoot @param {NodeJS.ProcessEnv} env */
const gitRow = async (repoRoot, env) => anyVersionRow('git', 'any version', await probe(['git'], repoRoot, env), GIT_INSTALL);

/**
 * Node on PATH, which runs the plugin, against the plugin's `engines`.
 * @param {string} plugin @param {string} repoRoot @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Row>}
 */
async function nodeRow(plugin, repoRoot, env) {
  const range = enginesNode(plugin);
  const row = anyVersionRow('node', `${range} (engines)`, await probe(['node'], repoRoot, env), nodeInstall(range));
  if (row.status !== 'OK' || atLeast(/** @type {string} */ (row.found), range)) return row;
  return { ...row, status: 'WRONG', fix: `install: ${nodeInstall(range)}` };
}

/** The plugin's `engines.node`. @param {string} plugin */
function enginesNode(plugin) {
  const manifest = parseJson(readFileSync(join(plugin, 'package.json'), 'utf8'));
  const engines = isObject(manifest) && isObject(manifest.engines) ? manifest.engines.node : undefined;
  if (typeof engines !== 'string' || !/^>=\d+(\.\d+){0,2}$/.test(engines)) throw new Error(`${plugin}package.json: engines.node must be >=x[.y[.z]], not ${String(engines)}`);
  return engines;
}

/** Whether `version` (x.y.z) is at least `range` (>=x[.y[.z]]). @param {string} version @param {string} range */
function atLeast(version, range) {
  const have = version.split('.').map(Number);
  const want = range.slice(2).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
}

/**
 * A pinned global tool, resolved as the runner resolves it: with `fallback`, the command used when
 * it is neither configured nor on PATH (it is run too, so it is checked, not assumed).
 * @param {import('./pins.mjs').PinnedName} name @param {string[]} [fallback] @returns {Need}
 */
const pinned = (name, fallback) => ({
  key: name,
  needs: `${name} ${PINNED[name].version}: ${PINNED[name].install}`,
  rows: async ({ repoRoot, config, env }) => [await pinnedRow(name, { tools: config.tools, cwd: repoRoot, env, fallback })],
});

/** The .NET SDK: global.json pins it, not the plugin. @type {Need} */
const DOTNET = {
  key: 'dotnet',
  needs: `dotnet: ${DOTNET_SDK_INSTALL}`,
  rows: async ({ repoRoot, config, env }) => [
    anyVersionRow('dotnet', 'any version (global.json pins the SDK)', await probe(config.tools.dotnet?.command ?? ['dotnet'], repoRoot, env), DOTNET_SDK_INSTALL),
  ],
};

/** Stryker.NET, from the solution's tool manifest. @type {Need} */
const STRYKER_NET = {
  key: DOTNET_STRYKER.name,
  needs: `${DOTNET_STRYKER.name} ${DOTNET_STRYKER.version} in the solution's tool manifest: ${DOTNET_STRYKER_INSTALL}`,
  rows({ repoRoot, config }) {
    const solution = config.stacks.dotnet?.solution ?? '.';
    const found = strykerManifest(repoRoot, join(repoRoot, dirname(solution)));
    const row = { tool: DOTNET_STRYKER.name, pinned: DOTNET_STRYKER.version, fix: `install: ${DOTNET_STRYKER_INSTALL}` };
    if (!found) return [{ ...row, status: 'MISSING', found: null }];
    const where = `${found.version} in ${relative(repoRoot, found.file).replaceAll('\\', '/')}`;
    return [{ ...row, status: found.version === DOTNET_STRYKER.version ? 'OK' : 'WRONG', found: where }];
  },
};

/**
 * An npm package each TypeScript package's lock file pins (only the packages `applies` to).
 * @param {string} name @param {(pkgDir: string) => boolean} [applies] @returns {Need}
 */
const npm = (name, applies) => ({
  key: `npm:${name}`,
  needs: `${name} in each TypeScript package's lock file${applies ? ' that uses Prettier' : ''}: ${npmAdd(name, '<package>')}`,
  rows({ repoRoot, config }) {
    const paths = config.stacks.typescript?.paths ?? [];
    return paths.flatMap((path) => {
      const dir = join(repoRoot, path);
      return npmRows(name, path, () => (!applies || applies(dir) ? lockState(repoRoot, dir, name) : null));
    });
  },
});

/**
 * An npm package's row in one TypeScript package: none when the package does not need it.
 * @param {string} name @param {string} path
 * @param {() => { locked: string | null, installed: string | null } | null} state null: not needed here
 * @returns {Row[]}
 */
function npmRows(name, path, state) {
  const tool = `${name} in ${path}`;
  let versions;
  try {
    versions = state();
  } catch (e) {
    return [{ status: 'ERROR', tool, pinned: 'none', found: null, fix: errorMessage(e) }];
  }
  return versions ? [npmRow(tool, name, path, versions)] : [];
}

/**
 * An npm package's row from its locked and installed versions.
 * @param {string} tool @param {string} name @param {string} path
 * @param {{ locked: string | null, installed: string | null }} versions
 * @returns {Row}
 */
function npmRow(tool, name, path, { locked, installed }) {
  if (locked === null) return { status: 'MISSING', tool, pinned: 'none (not in package-lock.json)', found: installed, fix: `install: ${npmAdd(name, path)}` };
  const row = { tool, pinned: `${locked} (package-lock.json)`, found: installed, fix: `install: ${NPM_RESTORE} in ${path}` };
  if (installed === null) return { ...row, status: 'MISSING' };
  return { ...row, status: installed === locked ? 'OK' : 'WRONG' };
}

/**
 * The tools each check needs, in the order doctor reports them.
 * @type {Record<import('./config.mjs').CheckName, Need[]>}
 */
const NEEDS = {
  'dotnet-tests': [DOTNET],
  crap: [],
  tsc: [npm('typescript')],
  eslint: [npm('eslint')],
  prettier: [npm('prettier', usesPrettier)],
  vitest: [npm('vitest'), npm('@vitest/coverage-istanbul')],
  'ts-crap': [npm('@typescript-eslint/typescript-estree')],
  jscpd: [pinned('jscpd', JSCPD_NPX)],
  gitleaks: [pinned('gitleaks')],
  codescene: [pinned('cs')],
  semgrep: [pinned('semgrep')],
  'osv-scanner': [pinned('osv-scanner')],
  'stryker-net': [DOTNET, STRYKER_NET],
  'stryker-js': [npm('@stryker-mutator/core'), npm('@stryker-mutator/vitest-runner')],
};
