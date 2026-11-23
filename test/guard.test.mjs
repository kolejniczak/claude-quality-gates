// The guard as Claude Code runs it: the generated guard/quality-gates-guard.mjs, with hook JSON on
// stdin, a fake `claude` on PATH, and the repo's .claude/settings.json in CLAUDE_PROJECT_DIR.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { pathEnv, pathTools } from './support/path-tools.mjs';

const GUARD = fileURLToPath(new URL('../guard/quality-gates-guard.mjs', import.meta.url));
const PLUGIN = 'quality-gates@claude-quality-gates';
/** The plugin's install folder: the guard checks it exists. Nothing writes to it. */
const INSTALL_PATH = mkdtempSync(join(tmpdir(), 'qg-plugin-install-'));
const NO_FOLDER = join(INSTALL_PATH, 'gone');

/** The plugin's entry in `claude plugin list --json`, as Claude Code 2.1.330 prints it. @param {Record<string, unknown>} [changes] */
const installed = (changes = {}) => ({
  id: PLUGIN,
  version: '0.1.0',
  scope: 'project',
  enabled: true,
  installPath: INSTALL_PATH,
  installedAt: '2026-11-23T09:00:00.000Z',
  lastUpdated: '2026-11-23T09:00:00.000Z',
  projectEnabled: true,
  ...changes,
});
const OTHER = { id: 'codescene@codescene', version: '1.5.21', scope: 'user', enabled: true, installPath: 'C:\\cs', projectEnabled: false };

/** A fake claude that answers `plugin list --json` with `body` and anything else with an error. @param {string} body */
const claudeAnswering = (body) => `if (args.join(' ') !== 'plugin list --json') { console.error('unexpected: ' + args.join(' ')); process.exit(9); }
${body}`;
/** @param {unknown[]} plugins */
const listing = (plugins) => claudeAnswering(`console.log(${JSON.stringify(JSON.stringify(plugins, null, 2))});`);

/** A committed settings.json pinning the marketplace to `ref`. @param {string} ref */
const pinned = (ref) => ({
  extraKnownMarketplaces: { 'claude-quality-gates': { source: { source: 'github', repo: 'kolejniczak/claude-quality-gates', ref } } },
  enabledPlugins: { [PLUGIN]: true },
});

/** @param {string} cwd */
const sessionStart = (cwd) => JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart', source: 'startup', cwd });
/** @param {string} command @returns {(cwd: string) => string} */
const bash = (command) => (cwd) => JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

/**
 * Run the guard in a fresh repo.
 * @param {{ claude?: string | null, settings?: unknown, input?: (cwd: string) => string, args?: string[] }} [options]
 *   claude: the fake claude's body (null: no claude on PATH); settings: .claude/settings.json (null: none;
 *   a string: written as it is)
 */
function runGuard({ claude = listing([OTHER, installed()]), settings = pinned('v0.1.0'), input = sessionStart, args = ['--expect-version', '0.1.0'] } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'qg-guard-'));
  mkdirSync(join(repo, '.claude'));
  if (settings !== null) writeFileSync(join(repo, '.claude', 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2));
  const bin = claude === null ? mkdtempSync(join(tmpdir(), 'qg-empty-path-')) : pathTools({ claude });
  const run = spawnSync(process.execPath, [GUARD, ...args], {
    input: input(repo),
    env: { ...pathEnv(bin), CLAUDE_PROJECT_DIR: repo },
    encoding: 'utf8',
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

const QUIET = { status: 0, stdout: '', stderr: '' };

describe('while the plugin is active the guard is quiet', () => {
  test.each([
    ['at session start', sessionStart],
    ['on a commit', bash('git commit -m x')],
    ['on a push', bash('git push origin main')],
    ['on any other command', bash('npm test')],
  ])('%s', (_, input) => {
    expect(runGuard({ input })).toEqual(QUIET);
  });
});

/** The NOT active message for these problems. @param {...string} problems */
const notActive = (...problems) =>
  ['quality gates NOT active in this repo:', ...problems.map((p) => `- ${p}`), "Until this is fixed, Claude's git commit and git push are blocked here."].join('\n');
/** What the guard prints at session start while NOT active. @param {string} message */
const sessionNotice = (message) => ({
  status: 0,
  stdout: `${JSON.stringify({ systemMessage: message, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } })}\n`,
  stderr: '',
});

const UNREADABLE = '`claude plugin list --json` printed output the guard cannot read:';

/** @type {[string, Parameters<typeof runGuard>[0], string[]][]} */
const NOT_ACTIVE_CASES = [
  ['not installed', { claude: listing([OTHER]) }, [`${PLUGIN} is not installed. Run \`claude plugin install ${PLUGIN}\`.`]],
  ['disabled', { claude: listing([installed({ enabled: false })]) }, [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN}\`.`]],
  [
    'load errors',
    { claude: listing([installed({ errors: ['hooks/hooks.json: Unexpected token', 'skills/check: missing SKILL.md'] })]) },
    [`${PLUGIN} (project scope) failed to load: hooks/hooks.json: Unexpected token; skills/check: missing SKILL.md`],
  ],
  [
    'wrong version',
    { claude: listing([installed({ version: '0.0.9' })]) },
    [`${PLUGIN} (project scope) is at version 0.0.9, but this repo expects 0.1.0. Run \`claude plugin update ${PLUGIN}\`.`],
  ],
  [
    'install folder missing',
    { claude: listing([installed({ installPath: NO_FOLDER })]) },
    [`${PLUGIN} (project scope) has no install folder at ${NO_FOLDER}. Run \`claude plugin install ${PLUGIN}\`.`],
  ],
  [
    'one of two installs at the wrong version',
    { claude: listing([installed(), installed({ scope: 'user', version: '0.0.9' })]) },
    [`${PLUGIN} (user scope) is at version 0.0.9, but this repo expects 0.1.0. Run \`claude plugin update ${PLUGIN}\`.`],
  ],
  ['ref mismatch', { settings: pinned('v0.0.9') }, ['.claude/settings.json pins the marketplace claude-quality-gates to ref v0.0.9, but the guard expects v0.1.0.']],
  [
    'ref mismatch against an explicit --expect-ref',
    { args: ['--expect-version', '0.1.0', '--expect-ref', '4526ab3'] },
    ['.claude/settings.json pins the marketplace claude-quality-gates to ref v0.1.0, but the guard expects 4526ab3.'],
  ],
  [
    'wrong version and ref mismatch together',
    { claude: listing([installed({ version: '0.0.9' })]), settings: pinned('v0.0.9') },
    [
      `${PLUGIN} (project scope) is at version 0.0.9, but this repo expects 0.1.0. Run \`claude plugin update ${PLUGIN}\`.`,
      '.claude/settings.json pins the marketplace claude-quality-gates to ref v0.0.9, but the guard expects v0.1.0.',
    ],
  ],
  ['claude missing', { claude: null }, ['`claude` is not on PATH, so the guard cannot check the plugin.']],
  ['claude fails', { claude: claudeAnswering("console.error('error: not logged in'); process.exit(1);") }, ['`claude plugin list --json` failed (exit 1): error: not logged in']],
  ['claude prints text', { claude: claudeAnswering("console.log('No plugins installed.');") }, [`${UNREADABLE} it is not JSON.`]],
  ['claude prints an object', { claude: claudeAnswering("console.log('{}');") }, [`${UNREADABLE} it is not a list of plugins with ids.`]],
  ['claude prints an entry without an id', { claude: listing([{ version: '0.1.0' }]) }, [`${UNREADABLE} it is not a list of plugins with ids.`]],
  [
    "the plugin's entry lacks enabled",
    { claude: listing([{ id: PLUGIN, version: '0.1.0' }]) },
    [`${UNREADABLE} its entry for ${PLUGIN} has no string version, boolean enabled, string installPath or list of errors.`],
  ],
  [
    "the plugin's errors are not strings",
    { claude: listing([installed({ errors: [{ message: 'x' }] })]) },
    [`${UNREADABLE} its entry for ${PLUGIN} has no string version, boolean enabled, string installPath or list of errors.`],
  ],
  ['no settings', { settings: null }, ['.claude/settings.json is missing.']],
  ['settings without the marketplace', { settings: { enabledPlugins: { [PLUGIN]: true } } }, ['.claude/settings.json pins no ref for the marketplace claude-quality-gates (extraKnownMarketplaces.claude-quality-gates.source.ref).']],
  ['settings that are not JSON', { settings: '{ "extraKnownMarketplaces": ' }, ['.claude/settings.json is not JSON.']],
  ['no --expect-version', { args: [] }, ["the guard's arguments in .claude/settings.json give no --expect-version."]],
];

describe('while the plugin is NOT active the guard says so at session start', () => {
  test.each(NOT_ACTIVE_CASES)('%s', (_, options, problems) => {
    expect(runGuard(options)).toEqual(sessionNotice(notActive(...problems)));
  });
});

const NOT_INSTALLED = { claude: listing([OTHER]) };
const NOT_INSTALLED_MESSAGE = notActive(`${PLUGIN} is not installed. Run \`claude plugin install ${PLUGIN}\`.`);
/** @param {string} why @param {string} message */
const blocked = (why, message) => ({ status: 2, stdout: '', stderr: `${why}\n${message}\n` });

describe('while the plugin is NOT active the guard blocks commits and pushes', () => {
  test.each([
    ['git commit -m x'],
    ['npm run check && git commit -m x'],
    ['git add -A && git commit -m x'],
    ['bash -c "git commit -m x"'],
    ['git push'],
    ['git -C sub push origin main --force-with-lease'],
    ['git commit -m x && git push'],
  ])('%j', (command) => {
    expect(runGuard({ ...NOT_INSTALLED, input: bash(command) })).toEqual(blocked('quality-gates guard blocked this command.', NOT_INSTALLED_MESSAGE));
  });

  test.each([['npm test'], ['git status'], ['echo git commit'], ['git log --grep commit']])('%j goes through without a check', (command) => {
    expect(runGuard({ claude: null, input: bash(command) })).toEqual(QUIET);
  });
});

describe('hook input the guard cannot read', () => {
  test.each([
    ['not JSON', 'git commit', 'it is not JSON'],
    ['another event', JSON.stringify({ hook_event_name: 'Stop' }), 'hook_event_name is neither SessionStart nor PreToolUse'],
    ['another tool', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'a' } }), 'it is not a Bash command'],
    ['no command', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }), 'it is not a Bash command'],
  ])('%s blocks while NOT active', (_, stdin, problem) => {
    expect(runGuard({ ...NOT_INSTALLED, input: () => stdin })).toEqual(
      blocked(`quality-gates guard cannot read the hook input (${problem}), so it blocks.`, NOT_INSTALLED_MESSAGE),
    );
  });

  test('is quiet while active', () => {
    expect(runGuard({ input: () => 'git commit' })).toEqual(QUIET);
  });
});

/** A subprocess outcome as answerHook returns it. @param {{ status: number, stdout: string, stderr: string }} outcome */
const asAnswer = ({ status, stdout, stderr }) => ({ code: status, stdout, stderr });

describe('a crash is NOT active, said the same way', () => {
  const crash = new Error('env unreadable');
  const fail = () => {
    throw crash;
  };
  /** An environment that throws on any read. @type {NodeJS.ProcessEnv} */
  const env = new Proxy({}, { get: fail, ownKeys: fail });
  const message = notActive(`the guard crashed: ${String(crash.stack)}`);

  test.each([
    ['at session start', sessionStart('.'), sessionNotice(message)],
    ['on a commit', bash('git commit -m x')('.'), blocked('quality-gates guard blocked this command.', message)],
    ['on bad input', 'git commit', blocked('quality-gates guard cannot read the hook input (it is not JSON), so it blocks.', message)],
  ])('%s', async (_, stdin, outcome) => {
    const { answerHook } = await import('../guard/quality-gates-guard.mjs');
    expect(answerHook(['--expect-version', '0.1.0'], stdin, env)).toEqual(asAnswer(outcome));
  });

  test('a command the guard does not stop goes through without reading the environment', async () => {
    const { answerHook } = await import('../guard/quality-gates-guard.mjs');
    expect(answerHook([], bash('npm test')('.'), env)).toEqual(asAnswer(QUIET));
  });
});
