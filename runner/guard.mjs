// The install guard: a repo's own check that the quality-gates plugin is really there, so the gates
// cannot be off without anyone noticing. `init` copies it into a repo as one file,
// .claude/hooks/quality-gates-guard.mjs (generated from this module and the commit and push
// recognition it imports by tools/build-guard.mjs), and registers it in the repo's .claude/settings.json as
//
//   SessionStart          node <guard> --expect-version <version> [--expect-ref <ref>] [--claude-timeout <s>]
//   PreToolUse on Bash and PowerShell    the same
//
// The plugin is active when `claude plugin list --json` lists quality-gates@claude-quality-gates
// enabled, without load errors, with its install folder and at the expected version, and the
// settings enable it and pin the claude-quality-gates marketplace to the expected ref (by default
// v<version>). Otherwise it is NOT active, and so is it when the check itself fails: no `claude`,
// `claude` failing or not finishing in time (30 s by default; it and its children are killed),
// output it cannot read, unreadable settings or arguments, a crash. Each problem with the install
// says what to run, in order: when the plugin is not installed, `claude plugin marketplace list
// --json` tells whether its marketplace must be added first.
//
// While active the guard says nothing and blocks nothing. While NOT active it says so at session
// start (to the user and to Claude), and it blocks Claude's git commit and git push (exit 2, the
// reason on stderr). Hook input it cannot read is blocked only while NOT active: while active, the
// plugin's own hook reads the same input and blocks it, so the guard need not, and it never blocks
// while active. It needs nothing but Node and imports nothing but Node.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { recogniseCommit } from './commit-command.mjs';
import { mentionsGitWrite } from './git-line.mjs';
import { recognisePush } from './push-command.mjs';

export const PLUGIN = 'quality-gates@claude-quality-gates';
export const MARKETPLACE = 'claude-quality-gates';
const PLUGIN_LIST = ['plugin', 'list', '--json'];
const MARKETPLACE_LIST = ['plugin', 'marketplace', 'list', '--json'];
const ADD = '`claude plugin marketplace add kolejniczak/claude-quality-gates`';
const INSTALL = `\`claude plugin install ${PLUGIN} --scope local\``;
const DEFAULT_CLAUDE_TIMEOUT_S = 30;

/** What the guard does: exit code, stdout and stderr. @typedef {{ code: 0 | 2, stdout: string, stderr: string }} GuardResult */
/** What the repo expects, from the guard's arguments. @typedef {{ version: string, ref: string, timeoutS: number }} Expected */
/** One run of the check. @typedef {{ expected: Expected, projectDir: string, env: NodeJS.ProcessEnv }} Check */
/** Why the plugin is NOT active. @typedef {{ problem: string }} Problem */
/**
 * The hook input, as far as the guard needs it.
 * @typedef {{ event: 'SessionStart', cwd: string | undefined } | { event: 'PreToolUse', cwd: string | undefined, tool: 'Bash' | 'PowerShell', command: string } | { event: 'unreadable', cwd: string | undefined, problem: string }} GuardInput
 */

/** @type {GuardResult} */
const QUIET = { code: 0, stdout: '', stderr: '' };

/**
 * Whether the guard stops this command while the plugin is NOT active: any line the commit or push
 * hook would not let straight through (a Bash commit or push it gates, refuses or cannot read; a
 * PowerShell line that mentions git with commit or push, which it refuses).
 * @param {'Bash' | 'PowerShell'} tool @param {string} command
 */
export const guardsCommand = (tool, command) =>
  tool === 'PowerShell' ? mentionsGitWrite(command) : recogniseCommit(command).kind !== 'none' || recognisePush(command).kind !== 'none';

/**
 * The guard's answer to one hook input; a crash is NOT active too, said the same way.
 * @param {string[]} argv the guard's arguments @param {string} stdin the hook JSON @param {NodeJS.ProcessEnv} env
 * @returns {Promise<GuardResult>}
 */
export async function answerHook(argv, stdin, env) {
  try {
    return await runGuard(argv, stdin, env);
  } catch (e) {
    const input = /** @type {GuardInput} */ ({ event: 'unreadable', cwd: undefined, problem: 'the guard crashed', ...safely(() => readInput(stdin)) });
    return answerNotActive(input, notActiveMessage([`the guard crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`]));
  }
}

/**
 * A value, or nothing when computing it throws.
 * @template T @param {() => T} compute
 */
function safely(compute) {
  try {
    return compute();
  } catch {
    return undefined;
  }
}

/**
 * @param {string[]} argv @param {string} stdin @param {NodeJS.ProcessEnv} env
 * @returns {Promise<GuardResult>}
 */
async function runGuard(argv, stdin, env) {
  const input = readInput(stdin);
  if (input.event === 'PreToolUse' && !guardsCommand(input.tool, input.command)) return QUIET;
  const problems = await notActiveBecause(argv, env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd(), env);
  return problems.length === 0 ? QUIET : answerNotActive(input, notActiveMessage(problems));
}

/**
 * @param {GuardInput} input @param {string} message
 * @returns {GuardResult}
 */
function answerNotActive(input, message) {
  if (input.event === 'SessionStart') {
    const output = { systemMessage: message, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } };
    return { code: 0, stdout: `${JSON.stringify(output)}\n`, stderr: '' };
  }
  const why = input.event === 'PreToolUse' ? 'quality-gates guard blocked this command.' : `quality-gates guard cannot read the hook input (${input.problem}), so it blocks.`;
  return { code: 2, stdout: '', stderr: `${why}\n${message}\n` };
}

/** @param {string[]} problems */
const notActiveMessage = (problems) =>
  ['quality gates NOT active in this repo:', ...problems.map((p) => `- ${p}`), "Until this is fixed, Claude's git commit and git push are blocked here."].join('\n');

/**
 * @param {string} stdin
 * @returns {GuardInput}
 */
function readInput(stdin) {
  const raw = readJson(stdin);
  if (!raw) return { event: 'unreadable', cwd: undefined, problem: 'it is not JSON' };
  const cwd = at(raw.value, ['cwd']);
  return { cwd: typeof cwd === 'string' ? cwd : undefined, ...readEvent(raw.value) };
}

/**
 * @param {unknown} raw the parsed hook JSON
 * @returns {{ event: 'SessionStart' } | { event: 'PreToolUse', tool: 'Bash' | 'PowerShell', command: string } | { event: 'unreadable', problem: string }}
 */
function readEvent(raw) {
  const event = at(raw, ['hook_event_name']);
  if (event === 'SessionStart') return { event: 'SessionStart' };
  if (event !== 'PreToolUse') return { event: 'unreadable', problem: 'hook_event_name is neither SessionStart nor PreToolUse' };
  const tool = at(raw, ['tool_name']);
  const command = tool === 'Bash' || tool === 'PowerShell' ? at(raw, ['tool_input', 'command']) : undefined;
  if (typeof command !== 'string') return { event: 'unreadable', problem: 'it is not a Bash or PowerShell command' };
  return { event: 'PreToolUse', tool: /** @type {'Bash' | 'PowerShell'} */ (tool), command };
}

/**
 * Parsed JSON, or undefined when the text is not JSON.
 * @param {string} text
 * @returns {{ value: unknown } | undefined}
 */
const readJson = (text) => safely(() => ({ value: /** @type {unknown} */ (JSON.parse(text)) }));

/**
 * The value at a path of keys in parsed JSON, or undefined where an object is missing.
 * @param {unknown} value @param {string[]} keys
 * @returns {unknown}
 */
const at = (value, keys) => keys.reduce((v, key) => (isRecord(v) ? v[key] : undefined), value);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Why the plugin is NOT active in the repo at `projectDir`; none when it is active.
 * @param {string[]} argv @param {string} projectDir @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string[]>}
 */
async function notActiveBecause(argv, projectDir, env) {
  const expected = readExpected(argv);
  if ('problem' in expected) return [expected.problem];
  const check = { expected, projectDir, env };
  return [...(await pluginProblems(check)), ...settingsProblems(check)];
}

/**
 * The version, ref and claude timeout the repo expects, from the guard's arguments, or what is wrong with them.
 * @param {string[]} argv
 * @returns {Expected | Problem}
 */
function readExpected(argv) {
  const parsed = safely(() => parseArgs({ args: argv, options: { 'expect-version': { type: 'string' }, 'expect-ref': { type: 'string' }, 'claude-timeout': { type: 'string' } } }));
  if (!parsed) return { problem: `the guard's arguments in .claude/settings.json cannot be read: ${argv.join(' ')}` };
  const { 'expect-version': version, 'expect-ref': ref, 'claude-timeout': timeout = String(DEFAULT_CLAUDE_TIMEOUT_S) } = parsed.values;
  if (!version) return { problem: "the guard's arguments in .claude/settings.json give no --expect-version." };
  const timeoutS = Number(timeout);
  if (!(timeoutS > 0)) return { problem: `the guard's arguments in .claude/settings.json give --claude-timeout ${timeout}, not a number of seconds.` };
  return { version, ref: ref ?? `v${version}`, timeoutS };
}

/**
 * What is wrong with the installed plugin, from `claude plugin list --json`.
 * @param {Check} check
 * @returns {Promise<string[]>}
 */
async function pluginProblems(check) {
  const installs = await listInstalls(check);
  if ('problem' in installs) return [installs.problem];
  if (installs.length === 0) return [await notInstalledProblem(check)];
  const enabled = installs.filter((p) => p.enabled);
  if (enabled.length === 0) return [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN}\`.`];
  return enabled.flatMap((p) => installProblems(p, check.expected));
}

/**
 * The plugin is not installed: what to run depends on whether its marketplace is added. When that
 * cannot be told, both commands, the first one conditional.
 * @param {Check} check
 */
async function notInstalledProblem(check) {
  const added = await marketplaceAdded(check);
  if (typeof added !== 'boolean') return `${PLUGIN} is not installed, and the guard cannot tell whether the marketplace ${MARKETPLACE} is added: ${asSentence(added.problem)} Run ${ADD} if it is not, then ${INSTALL}.`;
  return added ? `${PLUGIN} is not installed. Run ${INSTALL}.` : `${PLUGIN} is not installed, and the marketplace ${MARKETPLACE} is not added. Run ${ADD}, then ${INSTALL}.`;
}

/** @param {string} text */
const asSentence = (text) => (text.endsWith('.') ? text : `${text}.`);

/**
 * Whether `claude plugin marketplace list --json` lists the marketplace, or why it cannot be told.
 * @param {Check} check
 * @returns {Promise<boolean | Problem>}
 */
async function marketplaceAdded(check) {
  const run = await askClaude(MARKETPLACE_LIST, check);
  if ('problem' in run) return run;
  const list = readJson(run.stdout)?.value;
  if (list === undefined) return unreadable(MARKETPLACE_LIST, 'it is not JSON');
  if (!Array.isArray(list) || !list.every((m) => typeof at(m, ['name']) === 'string')) return unreadable(MARKETPLACE_LIST, 'it is not a list of marketplaces with names');
  return list.some((m) => at(m, ['name']) === MARKETPLACE);
}

/** @typedef {{ id: string, version: string, scope: unknown, enabled: boolean, installPath: string, errors: string[] }} PluginEntry */

/**
 * @param {PluginEntry} plugin @param {Expected} expected
 * @returns {string[]}
 */
function installProblems(plugin, expected) {
  const where = `${PLUGIN} (${String(plugin.scope)} scope)`;
  const atScope = typeof plugin.scope === 'string' ? ` --scope ${plugin.scope}` : '';
  const update = `Run \`claude plugin marketplace update ${MARKETPLACE}\`, then \`claude plugin update ${PLUGIN}${atScope}\`.`;
  /** @type {[boolean, string][]} */
  const checks = [
    [plugin.errors.length > 0, `${where} failed to load: ${plugin.errors.join('; ')}`],
    [!isDirectory(plugin.installPath), `${where} has no install folder at ${plugin.installPath}. Run \`claude plugin install ${PLUGIN}${atScope}\`.`],
    [plugin.version !== expected.version, `${where} is at version ${plugin.version}, but this repo expects ${expected.version}. ${update}`],
  ];
  return checks.filter(([failed]) => failed).map(([, problem]) => problem);
}

/**
 * The plugin's installs, or why they cannot be listed.
 * @param {Check} check
 * @returns {Promise<PluginEntry[] | Problem>}
 */
async function listInstalls(check) {
  const run = await askClaude(PLUGIN_LIST, check);
  return 'problem' in run ? run : readInstalls(run.stdout);
}

/** `claude` with these arguments, as a message quotes it. @param {string[]} args */
const quoted = (args) => `\`claude ${args.join(' ')}\``;

/**
 * Output that `claude` printed and the guard cannot read.
 * @param {string[]} args @param {string} why
 * @returns {Problem}
 */
const unreadable = (args, why) => ({ problem: `${quoted(args)} printed output the guard cannot read: ${why}.` });

/**
 * What `claude` with these arguments prints when it succeeds, or why it did not.
 * @param {string[]} args @param {Check} check
 * @returns {Promise<{ stdout: string } | Problem>}
 */
async function askClaude(args, check) {
  const claude = findOnPath('claude', check.env);
  if (!claude) return { problem: '`claude` is not on PATH, so the guard cannot check the plugin.' };
  const run = await runClaude(claude, args, check);
  if ('timedOut' in run) return { problem: `${quoted(args)} did not finish within ${check.expected.timeoutS} s.` };
  if ('error' in run) return { problem: `${quoted(args)} did not run (${run.error}).` };
  if (run.status !== 0) return { problem: `${quoted(args)} failed (exit ${String(run.status)}): ${run.stderr.trim() || 'no error output'}` };
  return { stdout: run.stdout };
}

/** @typedef {{ status: number | null, stdout: string, stderr: string } | { error: string } | { timedOut: true }} ClaudeRun */

/**
 * Run `claude` with these arguments in the project dir. A .cmd or .bat launcher on Windows needs a
 * shell. On timeout it and everything it started are killed, and the guard stops waiting for them.
 * @param {string} claude @param {string[]} args fixed words, safe to join for a shell @param {Check} check
 * @returns {Promise<ClaudeRun>}
 */
function runClaude(claude, args, check) {
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(claude);
  /** @type {import('node:child_process').SpawnOptionsWithStdioTuple<import('node:child_process').StdioNull, import('node:child_process').StdioPipe, import('node:child_process').StdioPipe>} */
  const options = { cwd: check.projectDir, env: check.env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] };
  const child = shell ? spawn(`"${claude}" ${args.join(' ')}`, { ...options, shell: true }) : spawn(claude, args, options);
  return new Promise((settle) => {
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (/** @type {Buffer} */ chunk) => (out.stdout += chunk.toString('utf8')));
    child.stderr.on('data', (/** @type {Buffer} */ chunk) => (out.stderr += chunk.toString('utf8')));
    const timer = setTimeout(() => {
      abandon(child);
      settle({ timedOut: true });
    }, check.expected.timeoutS * 1000);
    child.on('error', (e) => {
      clearTimeout(timer);
      settle({ error: String(/** @type {NodeJS.ErrnoException} */ (e).code) });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      settle({ status, ...out });
    });
  });
}

/**
 * Kill a process and its children, and stop holding their pipes, so the guard can exit.
 * @param {import('node:child_process').ChildProcess} child
 */
function abandon(child) {
  const pid = child.pid ?? 0;
  if (process.platform === 'win32') {
    spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    safely(() => process.kill(-pid, 'SIGKILL'));
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

/**
 * An executable's path on PATH (with PATHEXT on Windows), if any.
 * @param {string} name @param {NodeJS.ProcessEnv} env
 */
function findOnPath(name, env) {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const extensions = process.platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const candidates = path.split(delimiter).filter(Boolean).flatMap((dir) => extensions.map((ext) => join(dir, name + ext)));
  return candidates.find((file) => safely(() => statSync(file).isFile()));
}

/** @param {string} path */
const isDirectory = (path) => safely(() => statSync(path).isDirectory()) === true;

/**
 * The plugin's installs in `claude plugin list --json`'s output, or why it cannot be read.
 * @param {string} stdout
 * @returns {PluginEntry[] | Problem}
 */
function readInstalls(stdout) {
  const list = readJson(stdout)?.value;
  if (list === undefined) return unreadable(PLUGIN_LIST, 'it is not JSON');
  if (!Array.isArray(list) || !list.every((p) => typeof at(p, ['id']) === 'string')) return unreadable(PLUGIN_LIST, 'it is not a list of plugins with ids');
  const installs = list.filter((p) => at(p, ['id']) === PLUGIN).map(withErrors);
  const entries = installs.filter(isPluginEntry);
  return entries.length === installs.length ? entries : unreadable(PLUGIN_LIST, `its entry for ${PLUGIN} has no string version, boolean enabled, string installPath or list of errors`);
}

/**
 * An entry with `errors`, which Claude Code leaves out when there are none.
 * @param {unknown} p
 * @returns {Record<string, unknown>}
 */
const withErrors = (p) => ({ errors: [], ...(isRecord(p) ? p : {}) });

/** @param {Record<string, unknown>} p @returns {p is PluginEntry} */
const isPluginEntry = (p) =>
  typeof p.version === 'string' &&
  typeof p.enabled === 'boolean' &&
  typeof p.installPath === 'string' &&
  Array.isArray(p.errors) &&
  p.errors.every((/** @type {unknown} */ e) => typeof e === 'string');

/**
 * What is wrong with the repo's committed settings: the plugin not enabled, or the marketplace ref.
 * @param {Check} check
 * @returns {string[]}
 */
function settingsProblems({ expected, projectDir }) {
  const read = readSettings(join(projectDir, '.claude', 'settings.json'));
  if ('problem' in read) return [read.problem];
  const enabled = at(read.settings, ['enabledPlugins', PLUGIN]) === true;
  return [enabled ? '' : `.claude/settings.json does not enable ${PLUGIN} (enabledPlugins).`, refProblem(at(read.settings, ['extraKnownMarketplaces', MARKETPLACE, 'source', 'ref']), expected)].filter(Boolean);
}

/**
 * What is wrong with the marketplace ref the settings pin, if anything.
 * @param {unknown} ref @param {Expected} expected
 */
function refProblem(ref, expected) {
  if (typeof ref !== 'string') return `.claude/settings.json pins no ref for the marketplace ${MARKETPLACE} (extraKnownMarketplaces.${MARKETPLACE}.source.ref).`;
  return ref === expected.ref ? '' : `.claude/settings.json pins the marketplace ${MARKETPLACE} to ref ${ref}, but the guard expects ${expected.ref}.`;
}

/**
 * @param {string} file
 * @returns {{ settings: unknown } | Problem}
 */
function readSettings(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    return { problem: code === 'ENOENT' ? '.claude/settings.json is missing.' : `.claude/settings.json cannot be read (${String(code)}).` };
  }
  const json = readJson(text);
  return json ? { settings: json.value } : { problem: '.claude/settings.json is not JSON.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await answerHook(process.argv.slice(2), safely(() => readFileSync(0, 'utf8')) ?? '', process.env);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
