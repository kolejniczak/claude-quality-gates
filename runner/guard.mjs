// The install guard: a repo's own check that the quality-gates plugin is really there, so the gates
// cannot be off without anyone noticing. `init` copies it into a repo as one file,
// .claude/hooks/quality-gates-guard.mjs (generated from this module and the commit recognition it
// imports by tools/build-guard.mjs), and registers it in the repo's .claude/settings.json as
//
//   SessionStart          node <guard> --expect-version <version> [--expect-ref <ref>]
//   PreToolUse on Bash    the same
//
// The plugin is active when `claude plugin list --json` lists quality-gates@claude-quality-gates
// enabled, without load errors and at the expected version, and the settings pin the
// claude-quality-gates marketplace to the expected ref (by default v<version>). Otherwise it is NOT
// active, and so is it when the check itself fails: no `claude`, output it cannot read, unreadable
// settings or arguments. While active the guard says nothing and blocks nothing. While NOT active
// it says so at session start (to the user and to Claude), and it blocks Claude's git commit and
// git push (exit 2, the reason on stderr). It needs nothing but Node and imports nothing but Node.

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { recogniseCommit } from './commit-command.mjs';

export const PLUGIN = 'quality-gates@claude-quality-gates';
const MARKETPLACE = 'claude-quality-gates';
const PLUGIN_LIST = '`claude plugin list --json`';
const CLAUDE_TIMEOUT_MS = 30000;

/** What the guard does: exit code, stdout and stderr. @typedef {{ code: 0 | 2, stdout: string, stderr: string }} GuardResult */
/** @typedef {{ version: string, ref: string }} Expected */
/** Why the plugin is NOT active. @typedef {{ problem: string }} Problem */
/**
 * The hook input, as far as the guard needs it.
 * @typedef {{ event: 'SessionStart', cwd: string | undefined } | { event: 'PreToolUse', cwd: string | undefined, command: string } | { event: 'unreadable', cwd: string | undefined, problem: string }} GuardInput
 */

/** @type {GuardResult} */
const QUIET = { code: 0, stdout: '', stderr: '' };

/**
 * Whether the guard stops this Bash command while the plugin is NOT active: a git commit or push,
 * or a line that mentions them and cannot be read.
 * @param {string} command
 */
export const guardsCommand = (command) => recogniseCommit(command).kind !== 'none' || mentionsPush(command);

/**
 * Whether a line mentions git and push, in any case and ignoring quotes and backslashes. A stand-in
 * for the push recognition, until the push hook brings its own.
 * @param {string} command
 */
export function mentionsPush(command) {
  const text = command.replace(/["'\\]/g, '');
  return /git/i.test(text) && /push/i.test(text);
}

/**
 * The guard's answer to one hook input; a crash is NOT active too, said the same way.
 * @param {string[]} argv the guard's arguments @param {string} stdin the hook JSON @param {NodeJS.ProcessEnv} env
 * @returns {GuardResult}
 */
export function answerHook(argv, stdin, env) {
  try {
    return runGuard(argv, stdin, env);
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
 * @returns {GuardResult}
 */
function runGuard(argv, stdin, env) {
  const input = readInput(stdin);
  if (input.event === 'PreToolUse' && !guardsCommand(input.command)) return QUIET;
  const problems = notActiveBecause(argv, env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd(), env);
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
 * @returns {{ event: 'SessionStart' } | { event: 'PreToolUse', command: string } | { event: 'unreadable', problem: string }}
 */
function readEvent(raw) {
  const event = at(raw, ['hook_event_name']);
  if (event === 'SessionStart') return { event: 'SessionStart' };
  if (event !== 'PreToolUse') return { event: 'unreadable', problem: 'hook_event_name is neither SessionStart nor PreToolUse' };
  const command = at(raw, ['tool_name']) === 'Bash' ? at(raw, ['tool_input', 'command']) : undefined;
  if (typeof command !== 'string') return { event: 'unreadable', problem: 'it is not a Bash command' };
  return { event: 'PreToolUse', command };
}

/**
 * Parsed JSON, or undefined when the text is not JSON.
 * @param {string} text
 * @returns {{ value: unknown } | undefined}
 */
function readJson(text) {
  try {
    return { value: /** @type {unknown} */ (JSON.parse(text)) };
  } catch {
    return undefined;
  }
}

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
 * @returns {string[]}
 */
function notActiveBecause(argv, projectDir, env) {
  const expected = readExpected(argv);
  if ('problem' in expected) return [expected.problem];
  return [...pluginProblems(expected, projectDir, env), ...refProblems(expected, projectDir)];
}

/**
 * The version and ref the repo expects, from the guard's arguments, or what is wrong with them.
 * @param {string[]} argv
 * @returns {Expected | Problem}
 */
function readExpected(argv) {
  try {
    const { values } = parseArgs({ args: argv, options: { 'expect-version': { type: 'string' }, 'expect-ref': { type: 'string' } } });
    const version = values['expect-version'];
    if (!version) return { problem: "the guard's arguments in .claude/settings.json give no --expect-version." };
    return { version, ref: values['expect-ref'] ?? `v${version}` };
  } catch (e) {
    return { problem: `the guard's arguments in .claude/settings.json cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * What is wrong with the installed plugin, from `claude plugin list --json`.
 * @param {Expected} expected @param {string} projectDir @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function pluginProblems(expected, projectDir, env) {
  const installs = listInstalls(projectDir, env);
  if ('problem' in installs) return [installs.problem];
  if (installs.length === 0) return [`${PLUGIN} is not installed. Run \`claude plugin install ${PLUGIN}\`.`];
  const enabled = installs.filter((p) => p.enabled);
  if (enabled.length === 0) return [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN}\`.`];
  return enabled.flatMap((p) => installProblems(p, expected));
}

/** @typedef {{ id: string, version: string, scope: unknown, enabled: boolean, installPath: string, errors: string[] }} PluginEntry */

/**
 * @param {PluginEntry} plugin @param {Expected} expected
 * @returns {string[]}
 */
function installProblems(plugin, expected) {
  const where = `${PLUGIN} (${String(plugin.scope)} scope)`;
  /** @type {[boolean, string][]} */
  const checks = [
    [plugin.errors.length > 0, `${where} failed to load: ${plugin.errors.join('; ')}`],
    [!isDirectory(plugin.installPath), `${where} has no install folder at ${plugin.installPath}. Run \`claude plugin install ${PLUGIN}\`.`],
    [plugin.version !== expected.version, `${where} is at version ${plugin.version}, but this repo expects ${expected.version}. Run \`claude plugin update ${PLUGIN}\`.`],
  ];
  return checks.filter(([failed]) => failed).map(([, problem]) => problem);
}

/**
 * The plugin's installs, or why they cannot be listed.
 * @param {string} cwd @param {NodeJS.ProcessEnv} env
 * @returns {PluginEntry[] | Problem}
 */
function listInstalls(cwd, env) {
  const claude = findOnPath('claude', env);
  if (!claude) return { problem: '`claude` is not on PATH, so the guard cannot check the plugin.' };
  const run = spawnClaude(claude, cwd, env);
  if (run.error) return { problem: `${PLUGIN_LIST} did not run: ${run.error.message}` };
  if (run.status !== 0) return { problem: `${PLUGIN_LIST} failed (exit ${String(run.status)}): ${run.stderr.trim() || 'no error output'}` };
  return readInstalls(run.stdout);
}

/**
 * Run `claude plugin list --json`: a .cmd or .bat launcher on Windows needs a shell.
 * @param {string} claude @param {string} cwd @param {NodeJS.ProcessEnv} env
 */
function spawnClaude(claude, cwd, env) {
  const options = { cwd, env, encoding: /** @type {const} */ ('utf8'), timeout: CLAUDE_TIMEOUT_MS, windowsHide: true };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(claude)) return spawnSync(`"${claude}" plugin list --json`, { ...options, shell: true });
  return spawnSync(claude, ['plugin', 'list', '--json'], options);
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
  const unreadable = (/** @type {string} */ why) => ({ problem: `${PLUGIN_LIST} printed output the guard cannot read: ${why}.` });
  const list = readJson(stdout)?.value;
  if (list === undefined) return unreadable('it is not JSON');
  if (!Array.isArray(list) || !list.every((p) => typeof at(p, ['id']) === 'string')) return unreadable('it is not a list of plugins with ids');
  const installs = list.filter((p) => at(p, ['id']) === PLUGIN).map(withErrors);
  const entries = installs.filter(isPluginEntry);
  return entries.length === installs.length ? entries : unreadable(`its entry for ${PLUGIN} has no string version, boolean enabled, string installPath or list of errors`);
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
  Array.isArray(p.errors) && p.errors.every((/** @type {unknown} */ e) => typeof e === 'string');

/**
 * What is wrong with the marketplace ref the repo's settings pin.
 * @param {Expected} expected @param {string} projectDir
 * @returns {string[]}
 */
function refProblems(expected, projectDir) {
  const read = readSettings(join(projectDir, '.claude', 'settings.json'));
  if ('problem' in read) return [read.problem];
  const ref = at(read.settings, ['extraKnownMarketplaces', MARKETPLACE, 'source', 'ref']);
  if (typeof ref !== 'string') return [`.claude/settings.json pins no ref for the marketplace ${MARKETPLACE} (extraKnownMarketplaces.${MARKETPLACE}.source.ref).`];
  if (ref !== expected.ref) return [`.claude/settings.json pins the marketplace ${MARKETPLACE} to ref ${ref}, but the guard expects ${expected.ref}.`];
  return [];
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
  const result = answerHook(process.argv.slice(2), safely(() => readFileSync(0, 'utf8')) ?? '', process.env);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
