// The guard as Claude Code runs it: the generated guard/quality-gates-guard.mjs, with hook JSON on
// stdin, a fake `claude` on PATH, and the repo's .claude/settings.json in CLAUDE_PROJECT_DIR.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { answerHook } from '../guard/quality-gates-guard.mjs';
import { pathEnv, pathTools } from './support/path-tools.mjs';

const GUARD = fileURLToPath(new URL('../guard/quality-gates-guard.mjs', import.meta.url));
const PLUGIN = 'quality-gates@claude-quality-gates';

/** A fresh, empty folder. @param {string} prefix */
const freshDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

/**
 * The plugin's entry in `claude plugin list --json`, as Claude Code 2.1.330 prints it, with a
 * fresh install folder (the guard checks it exists).
 * @param {Record<string, unknown>} [changes]
 */
const installed = (changes = {}) => ({
  id: PLUGIN,
  version: '0.1.0',
  scope: 'project',
  enabled: true,
  installPath: freshDir('qg-plugin-install-'),
  installedAt: '2026-11-23T09:00:00.000Z',
  lastUpdated: '2026-11-23T09:00:00.000Z',
  projectEnabled: true,
  ...changes,
});
const OTHER = { id: 'codescene@codescene', version: '1.5.21', scope: 'user', enabled: true, installPath: 'C:\\cs', projectEnabled: false };
const NO_FOLDER = join(freshDir('qg-plugin-gone-'), 'gone');

/** A script body printing `value` as JSON. @param {unknown} value */
const printing = (value) => `console.log(${JSON.stringify(JSON.stringify(value, null, 2))});`;
/** The claude-quality-gates marketplace's entry in `claude plugin marketplace list --json`, as Claude Code 2.1.330 prints it. */
const QG_MARKETPLACE = { name: 'claude-quality-gates', source: 'github', repo: 'kolejniczak/claude-quality-gates', installLocation: 'C:\\mp\\claude-quality-gates' };
const OTHER_MARKETPLACE = { name: 'codescene', source: 'github', repo: 'codescene-oss/codehealth-mcp', installLocation: 'C:\\mp\\codescene' };

/**
 * A fake claude that answers `plugin list --json` with `body`, `plugin marketplace list --json`
 * with `marketplaces` (by default a list holding claude-quality-gates), and anything else with an error.
 * @param {string} body @param {string} [marketplaces]
 */
const claudeAnswering = (body, marketplaces = printing([OTHER_MARKETPLACE, QG_MARKETPLACE])) => `const asked = args.join(' ');
if (asked === 'plugin marketplace list --json') { ${marketplaces} }
else if (asked === 'plugin list --json') { ${body} }
else { console.error('unexpected: ' + asked); process.exit(9); }`;
/** @param {unknown[]} plugins @param {string} [marketplaces] */
const listing = (plugins, marketplaces) => claudeAnswering(printing(plugins), marketplaces);

/** A committed settings.json pinning the marketplace to `ref`. @param {string} ref @param {boolean} [enabled] */
const pinned = (ref, enabled = true) => ({
  extraKnownMarketplaces: { 'claude-quality-gates': { source: { source: 'github', repo: 'kolejniczak/claude-quality-gates', ref } } },
  enabledPlugins: { [PLUGIN]: enabled },
});

/** @param {string} cwd */
const sessionStart = (cwd) => JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart', source: 'startup', cwd });
/** @param {string} command @returns {(cwd: string) => string} */
const bash = (command) => (cwd) => JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

/** @param {string} command @returns {(cwd: string) => string} */
const powershell = (command) => (cwd) =>
  JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command }, cwd });

/**
 * @typedef {object} GuardRun
 * @property {string | null} [claude] the fake claude's body (null: no claude on PATH)
 * @property {unknown} [settings] .claude/settings.json (null: none; a string: written as it is)
 * @property {(cwd: string) => string} [input] the hook JSON for the repo
 * @property {string[]} [args] the guard's arguments
 * @property {(repo: string) => string} [projectDir] CLAUDE_PROJECT_DIR for the repo
 */

/**
 * Run the guard in a fresh repo.
 * @param {GuardRun} [options]
 */
function runGuard({ claude = listing([OTHER, installed()]), settings = pinned('v0.1.0'), input = sessionStart, args = ['--expect-version', '0.1.0'], projectDir = (repo) => repo } = {}) {
  const repo = freshDir('qg-guard-');
  mkdirSync(join(repo, '.claude'));
  if (settings !== null) writeFileSync(join(repo, '.claude', 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2));
  const bin = claude === null ? freshDir('qg-empty-path-') : pathTools({ claude });
  const run = spawnSync(process.execPath, [GUARD, ...args], {
    input: input(repo),
    env: { ...pathEnv(bin), CLAUDE_PROJECT_DIR: projectDir(repo) },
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
    ['on a PowerShell commit', powershell('git commit -m x')],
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

test('the session-start notice in a fresh checkout, word for word', () => {
  expect(runGuard({ claude: listing([OTHER], printing([OTHER_MARKETPLACE])) }).stdout).toBe(
    '{"systemMessage":"quality gates NOT active in this repo:\\n- quality-gates@claude-quality-gates is not installed, and the marketplace claude-quality-gates is not added. Run `claude plugin marketplace add kolejniczak/claude-quality-gates`, then `claude plugin install quality-gates@claude-quality-gates --scope local`.\\nUntil this is fixed, Claude\'s git commit and git push are blocked here.","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"quality gates NOT active in this repo:\\n- quality-gates@claude-quality-gates is not installed, and the marketplace claude-quality-gates is not added. Run `claude plugin marketplace add kolejniczak/claude-quality-gates`, then `claude plugin install quality-gates@claude-quality-gates --scope local`.\\nUntil this is fixed, Claude\'s git commit and git push are blocked here."}}\n',
  );
});

const UNREADABLE = '`claude plugin list --json` printed output the guard cannot read:';
const ARGS = "the guard's arguments in .claude/settings.json";
const ADD = '`claude plugin marketplace add kolejniczak/claude-quality-gates`';
const INSTALL = `\`claude plugin install ${PLUGIN} --scope local\``;
const NOT_ADDED = `${PLUGIN} is not installed, and the marketplace claude-quality-gates is not added. Run ${ADD}, then ${INSTALL}.`;
/** The not-installed problem when the marketplaces cannot be listed. @param {string} why */
const marketplaceUnknown = (why) =>
  `${PLUGIN} is not installed, and the guard cannot tell whether the marketplace claude-quality-gates is added: ${why} Run ${ADD} if it is not, then ${INSTALL}.`;
const MARKETPLACE_UNREADABLE = '`claude plugin marketplace list --json` printed output the guard cannot read:';
/** The fix for a version mismatch at an install's scope. @param {string} scope */
const updateAt = (scope) => `Run \`claude plugin marketplace update claude-quality-gates\`, then \`claude plugin update ${PLUGIN} --scope ${scope}\`.`;

/** @type {[string, GuardRun, string[]][]} */
const NOT_ACTIVE_CASES = [
  ['not installed', { claude: listing([OTHER]) }, [`${PLUGIN} is not installed. Run ${INSTALL}.`]],
  ['not installed, marketplace not added', { claude: listing([OTHER], printing([OTHER_MARKETPLACE])) }, [NOT_ADDED]],
  ['nothing installed, no marketplaces', { claude: listing([], printing([])) }, [NOT_ADDED]],
  [
    'not installed, marketplace list fails',
    { claude: listing([OTHER], "console.error('error: not logged in'); process.exit(1);") },
    [marketplaceUnknown('`claude plugin marketplace list --json` failed (exit 1): error: not logged in.')],
  ],
  ['not installed, marketplace list prints text', { claude: listing([OTHER], "console.log('No marketplaces.');") }, [marketplaceUnknown(`${MARKETPLACE_UNREADABLE} it is not JSON.`)]],
  [
    'not installed, marketplace list without names',
    { claude: listing([OTHER], printing([{ source: 'github' }])) },
    [marketplaceUnknown(`${MARKETPLACE_UNREADABLE} it is not a list of marketplaces with names.`)],
  ],
  ['disabled', { claude: listing([installed({ enabled: false })]) }, [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN} --scope project\`.`]],
  [
    'disabled at local scope, no scope listed for another install',
    { claude: listing([installed({ enabled: false, scope: 'local' }), installed({ enabled: false, scope: undefined })]) },
    [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN} --scope local\`.`],
  ],
  ['disabled, no scope listed', { claude: listing([installed({ enabled: false, scope: undefined })]) }, [`${PLUGIN} is installed but disabled. Run \`claude plugin enable ${PLUGIN}\`.`]],
  [
    'load errors',
    { claude: listing([installed({ errors: ['hooks/hooks.json: Unexpected token', 'skills/check: missing SKILL.md'] })]) },
    [`${PLUGIN} (project scope) failed to load: hooks/hooks.json: Unexpected token; skills/check: missing SKILL.md`],
  ],
  [
    'wrong version',
    { claude: listing([installed({ version: '0.0.9' })]) },
    [`${PLUGIN} (project scope) is at version 0.0.9, but this repo expects 0.1.0. ${updateAt('project')}`],
  ],
  [
    'wrong version, no scope listed',
    { claude: listing([installed({ version: '0.0.9', scope: undefined })]) },
    [
      `${PLUGIN} (undefined scope) is at version 0.0.9, but this repo expects 0.1.0. Run \`claude plugin marketplace update claude-quality-gates\`, then \`claude plugin update ${PLUGIN}\`.`,
    ],
  ],
  [
    'install folder missing',
    { claude: listing([installed({ installPath: NO_FOLDER })]) },
    [`${PLUGIN} (project scope) has no install folder at ${NO_FOLDER}. Run \`claude plugin install ${PLUGIN} --scope project\`.`],
  ],
  [
    'one of two installs at the wrong version',
    { claude: listing([installed(), installed({ scope: 'user', version: '0.0.9' })]) },
    [`${PLUGIN} (user scope) is at version 0.0.9, but this repo expects 0.1.0. ${updateAt('user')}`],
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
      `${PLUGIN} (project scope) is at version 0.0.9, but this repo expects 0.1.0. ${updateAt('project')}`,
      '.claude/settings.json pins the marketplace claude-quality-gates to ref v0.0.9, but the guard expects v0.1.0.',
    ],
  ],
  ['settings do not enable the plugin', { settings: pinned('v0.1.0', false) }, [`.claude/settings.json does not enable ${PLUGIN} (enabledPlugins).`]],
  ['claude missing', { claude: null }, ['`claude` is not on PATH, so the guard cannot check the plugin.']],
  ['claude fails', { claude: claudeAnswering("console.error('error: not logged in'); process.exit(1);") }, ['`claude plugin list --json` failed (exit 1): error: not logged in']],
  [
    'claude cannot start (no project folder)',
    { projectDir: (repo) => join(repo, 'gone') },
    ['`claude plugin list --json` did not run (ENOENT).', '.claude/settings.json is missing.'],
  ],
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
  [
    'settings without the marketplace',
    { settings: { enabledPlugins: { [PLUGIN]: true } } },
    ['.claude/settings.json pins no ref for the marketplace claude-quality-gates (extraKnownMarketplaces.claude-quality-gates.source.ref).'],
  ],
  ['settings that are not JSON', { settings: '{ "extraKnownMarketplaces": ' }, ['.claude/settings.json is not JSON.']],
  ['no --expect-version', { args: [] }, [`${ARGS} give no --expect-version.`]],
  ['--expect-version without a value', { args: ['--expect-version'] }, [`${ARGS} cannot be read: --expect-version`]],
  ['an unknown argument', { args: ['--expect-version', '0.1.0', '--strict'] }, [`${ARGS} cannot be read: --expect-version 0.1.0 --strict`]],
  ['a timeout that is not a number', { args: ['--expect-version', '0.1.0', '--claude-timeout', 'soon'] }, [`${ARGS} give --claude-timeout soon, not a number of seconds.`]],
];

describe('while the plugin is NOT active the guard says so at session start', () => {
  test.each(NOT_ACTIVE_CASES)('%s', (_, options, problems) => {
    expect(runGuard(options)).toEqual(sessionNotice(notActive(...problems)));
  });
});

test('a claude that hangs, and the process it started, are killed at the timeout', () => {
  const hangs = claudeAnswering(`const { spawn } = await import('node:child_process');
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
setTimeout(() => {}, 60000);`);
  const started = Date.now();
  const outcome = runGuard({ claude: hangs, args: ['--expect-version', '0.1.0', '--claude-timeout', '1'] });
  expect({ outcome, quick: Date.now() - started < 20000 }).toEqual({ outcome: sessionNotice(notActive('`claude plugin list --json` did not finish within 1 s.')), quick: true });
});

// The hook gives the guard 60 s; two calls with 30 s each could outlast it and lose the message.
test('both claude calls share one timeout', () => {
  const slowThenHangs = claudeAnswering(`await new Promise((r) => setTimeout(r, 3000)); ${printing([OTHER])}`, 'setTimeout(() => {}, 60000);');
  const started = Date.now();
  const outcome = runGuard({ claude: slowThenHangs, args: ['--expect-version', '0.1.0', '--claude-timeout', '4'] });
  expect({ outcome, inTime: Date.now() - started < 6500 }).toEqual({
    outcome: sessionNotice(notActive(marketplaceUnknown('`claude plugin marketplace list --json` did not finish within 4 s.'))),
    inTime: true,
  });
});

const NOT_INSTALLED = { claude: listing([OTHER], printing([OTHER_MARKETPLACE])) };
const NOT_INSTALLED_MESSAGE = notActive(NOT_ADDED);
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

  test.each([['git commit -m x'], ["cd C:\\src\\app; git push"], ['& "git" push origin main'], ['git log --grep push']])('PowerShell %j', (command) => {
    expect(runGuard({ ...NOT_INSTALLED, input: powershell(command) })).toEqual(blocked('quality-gates guard blocked this command.', NOT_INSTALLED_MESSAGE));
  });

  test.each([['Get-ChildItem'], ['git status'], ['Write-Output commit']])('PowerShell %j goes through without a check', (command) => {
    expect(runGuard({ claude: null, input: powershell(command) })).toEqual(QUIET);
  });
});

describe('hook input the guard cannot read', () => {
  test.each([
    ['not JSON', 'git commit', 'it is not JSON'],
    ['another event', JSON.stringify({ hook_event_name: 'Stop' }), 'hook_event_name is neither SessionStart nor PreToolUse'],
    ['another tool', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'a' } }), 'it is not a Bash or PowerShell command'],
    ['no command', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }), 'it is not a Bash or PowerShell command'],
  ])('%s blocks while NOT active', (_, stdin, problem) => {
    expect(runGuard({ ...NOT_INSTALLED, input: () => stdin })).toEqual(
      blocked(`quality-gates guard cannot read the hook input (${problem}), so it blocks.`, NOT_INSTALLED_MESSAGE),
    );
  });

  // While active the plugin's own hook reads the same input and blocks it; the guard never blocks then.
  test('is left to the plugin while active', () => {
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
    expect(await answerHook(['--expect-version', '0.1.0'], stdin, env)).toEqual(asAnswer(outcome));
  });

  test('a command the guard does not stop goes through without reading the environment', async () => {
    expect(await answerHook([], bash('npm test')('.'), env)).toEqual(asAnswer(QUIET));
  });
});
