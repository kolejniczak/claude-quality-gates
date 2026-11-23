// init's part 06: the guard script, the committed .claude/settings.json (marketplace pin, plugin
// enabled, guard hooks) and the required-gates line in CLAUDE.md.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseJson } from '../runner/json.mjs';
import { osvTool } from './support/fake-tools.mjs';
import { makeRepo } from './support/git-repo.mjs';
import { CLAUDE_LINE, FAKE_GUARD, FRESH_SETTINGS, fakePlugin, previewId, runInit } from './support/init-run.mjs';
import { pathTools } from './support/path-tools.mjs';

const GUARD = '.claude/hooks/quality-gates-guard.mjs';
const SHA = '0123456789abcdef0123456789abcdef01234567';
/** The guard's hook entry, with the guard's arguments after its path. @param {string[]} args */
const guardHook = (...args) => ({
  type: 'command',
  command: 'node',
  args: ['${CLAUDE_PROJECT_DIR}/.claude/hooks/quality-gates-guard.mjs', ...args],
  timeout: 60,
  onFailure: 'block',
});

/** The marketplace entry pinned to `ref`. @param {string} ref */
const marketplace = (ref) => ({ source: { source: 'git', url: 'https://github.com/kolejniczak/claude-quality-gates.git', ref } });

/** settings.json as init writes it: two-space JSON with a final newline. @param {unknown} value */
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** A repo with no stack whose other init parts are done, plus `files`. @param {Record<string, string>} [files] */
function repoWith(files = {}) {
  const repo = makeRepo('qg-init-plugin-');
  repo.write('.gitignore', '.metrics/\n');
  repo.write('.editorconfig', 'root = true\n');
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  repo.commitAll('base');
  return repo;
}

const noTools = () => pathTools({ 'osv-scanner': osvTool(), gitleaks: '', semgrep: '', cs: '' });

/** @param {{ root: string }} repo @param {string} path */
const read = (repo, path) => readFileSync(join(repo.root, path), 'utf8');

/** The `changes` section of a preview. @param {string[]} out */
const changes = (out) => out.slice(out.indexOf('changes'), out.indexOf('', out.indexOf('changes')));

/**
 * Preview and apply, then preview again; the second preview's changes.
 * @param {{ root: string }} repo @param {{ ref?: string, plugin?: string }} [options]
 */
async function applyTwice(repo, options = {}) {
  const bin = noTools();
  const plugin = options.plugin ?? fakePlugin();
  const id = previewId((await runInit(repo, bin, { ...options, plugin })).out);
  const applied = await runInit(repo, bin, { ...options, plugin, apply: id });
  const again = await runInit(repo, bin, { ...options, plugin });
  return { applied: applied.out.slice(1), again: changes(again.out) };
}

const SET_UP = ['changes', '  none: this repo is set up for the gates'];

describe('init wires a repo without settings to the plugin', () => {
  test('the preview lists the guard, the settings and CLAUDE.md, the guard as a copy and the rest as diffs', async () => {
    const { out } = await runInit(repoWith(), noTools());
    const start = out.indexOf('changes');
    expect(out.slice(start, out.indexOf('notes'))).toEqual([
      'changes',
      `  create  ${GUARD}: the install guard, a copy of the plugin's`,
      '  create  .claude/settings.json: pin the claude-quality-gates marketplace to v1.2.3, enable quality-gates, run the guard at SessionStart and before Bash',
      '  create  CLAUDE.md: the required-gates line',
      '',
      '--- /dev/null',
      `+++ b/${GUARD}`,
      "  (a copy of the plugin's guard/quality-gates-guard.mjs, 2 lines)",
      '',
      '--- /dev/null',
      '+++ b/.claude/settings.json',
      '@@ -0,0 +1,51 @@',
      ...FRESH_SETTINGS.split('\n').slice(0, -1).map((line) => `+${line}`),
      '',
      '--- /dev/null',
      '+++ b/CLAUDE.md',
      '@@ -0,0 +1,1 @@',
      `+${CLAUDE_LINE}`,
      '',
    ]);
  });

  test('--apply writes the three files; a second run proposes nothing', async () => {
    const repo = repoWith();
    const { applied, again } = await applyTwice(repo);
    expect(applied).toEqual([`wrote ${GUARD}`, 'wrote .claude/settings.json', 'wrote CLAUDE.md', 'wrote .metrics/quality-gates/osv-adoption.txt']);
    expect([read(repo, GUARD), read(repo, '.claude/settings.json'), read(repo, 'CLAUDE.md')]).toEqual([FAKE_GUARD, FRESH_SETTINGS, `${CLAUDE_LINE}\n`]);
    expect(again).toEqual(SET_UP);
  });

  test("with the real plugin, it copies the shipped guard and pins the plugin's own version", async () => {
    const repo = repoWith();
    const plugin = join(import.meta.dirname, '..');
    const { version } = /** @type {{ version: string }} */ (parseJson(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')));
    await applyTwice(repo, { plugin });
    expect(read(repo, GUARD)).toBe(readFileSync(join(plugin, 'guard', 'quality-gates-guard.mjs'), 'utf8'));
    expect(read(repo, '.claude/settings.json')).toBe(FRESH_SETTINGS.replaceAll('1.2.3', version));
  });
});

const OTHER_HOOK = { type: 'command', command: 'echo hi' };

describe('init keeps every existing setting and hook', () => {
  test.each([
    {
      name: 'other settings, plugins, marketplaces and hooks are kept, in their places, with the tab indent and CRLF',
      before: JSON.stringify(
        {
          permissions: { allow: ['Bash(npm test)'] },
          enabledPlugins: { 'other@market': true },
          extraKnownMarketplaces: { market: { source: { source: 'github', repo: 'me/market' } } },
          hooks: { SessionStart: [{ hooks: [OTHER_HOOK] }], PreToolUse: [{ matcher: 'Bash', hooks: [OTHER_HOOK] }], Stop: [{ hooks: [OTHER_HOOK] }] },
        },
        null,
        '\t',
      ).replaceAll('\n', '\r\n'),
      after: JSON.stringify(
        {
          permissions: { allow: ['Bash(npm test)'] },
          enabledPlugins: { 'other@market': true, 'quality-gates@claude-quality-gates': true },
          extraKnownMarketplaces: { market: { source: { source: 'github', repo: 'me/market' } }, 'claude-quality-gates': marketplace('v1.2.3') },
          hooks: {
            SessionStart: [{ hooks: [OTHER_HOOK] }, { hooks: [guardHook('--expect-version', '1.2.3')] }],
            PreToolUse: [{ matcher: 'Bash', hooks: [OTHER_HOOK] }, { matcher: 'Bash', hooks: [guardHook('--expect-version', '1.2.3')] }],
            Stop: [{ hooks: [OTHER_HOOK] }],
          },
        },
        null,
        '\t',
      ).replaceAll('\n', '\r\n'),
    },
    {
      name: 'an older registration and tag pin are updated where they are; the rest of their group is kept',
      before: json({
        extraKnownMarketplaces: { 'claude-quality-gates': { autoUpdate: false, ...marketplace('v1.0.0') } },
        enabledPlugins: { 'quality-gates@claude-quality-gates': false },
        hooks: {
          SessionStart: [{ hooks: [guardHook('--expect-version', '1.0.0')] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [OTHER_HOOK, guardHook('--expect-version', '1.0.0')] }],
        },
      }),
      after: json({
        extraKnownMarketplaces: { 'claude-quality-gates': { autoUpdate: false, ...marketplace('v1.2.3') } },
        enabledPlugins: { 'quality-gates@claude-quality-gates': true },
        hooks: {
          SessionStart: [{ hooks: [guardHook('--expect-version', '1.2.3')] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [OTHER_HOOK, guardHook('--expect-version', '1.2.3')] }],
        },
      }),
    },
    {
      name: 'a commit SHA pinned by hand is kept, and the guard expects it',
      before: json({ extraKnownMarketplaces: { 'claude-quality-gates': marketplace(SHA) } }),
      after: json({
        extraKnownMarketplaces: { 'claude-quality-gates': marketplace(SHA) },
        enabledPlugins: { 'quality-gates@claude-quality-gates': true },
        hooks: {
          SessionStart: [{ hooks: [guardHook('--expect-version', '1.2.3', '--expect-ref', SHA)] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [guardHook('--expect-version', '1.2.3', '--expect-ref', SHA)] }],
        },
      }),
    },
    {
      name: 'an empty settings object gets the whole wiring',
      before: '{}\n',
      after: FRESH_SETTINGS,
    },
  ])('$name', async ({ before, after }) => {
    const repo = repoWith({ '.claude/settings.json': before });
    const { again } = await applyTwice(repo);
    expect(read(repo, '.claude/settings.json')).toBe(after);
    expect(again).toEqual(SET_UP);
  });

  test('--ref pins a commit SHA in place of the tag; the apply line names it', async () => {
    const repo = repoWith();
    const { out } = await runInit(repo, noTools(), { ref: SHA });
    expect(out.at(-1)).toMatch(new RegExp(`^To write these changes, run: /quality-gates:init --ref ${SHA} --apply [0-9a-f]{12}$`));
    await applyTwice(repo, { ref: SHA });
    expect(read(repo, '.claude/settings.json')).toBe(
      json({
        extraKnownMarketplaces: { 'claude-quality-gates': marketplace(SHA) },
        enabledPlugins: { 'quality-gates@claude-quality-gates': true },
        hooks: {
          SessionStart: [{ hooks: [guardHook('--expect-version', '1.2.3', '--expect-ref', SHA)] }],
          PreToolUse: [{ matcher: 'Bash', hooks: [guardHook('--expect-version', '1.2.3', '--expect-ref', SHA)] }],
        },
      }),
    );
  });

  test.each([
    { name: 'not JSON', before: '{ nope', error: '.claude/settings.json is not valid JSON: Expected property name or \'}\' in JSON at position 2 (line 1 column 3)' },
    { name: 'not an object', before: '[]\n', error: '.claude/settings.json is not a JSON object' },
    { name: 'hooks not an object', before: '{"hooks":[]}', error: '.claude/settings.json: hooks is not an object' },
    { name: 'an event not a list', before: '{"hooks":{"PreToolUse":{}}}', error: '.claude/settings.json: hooks.PreToolUse is not a list' },
  ])('settings that are $name are left alone, with a note', async ({ before, error }) => {
    const repo = repoWith({ '.claude/settings.json': before, [GUARD]: FAKE_GUARD, 'CLAUDE.md': `${CLAUDE_LINE}
` });
    const { out } = await runInit(repo, noTools());
    expect(changes(out)).toEqual(SET_UP);
    expect(out.filter((line) => line.includes('settings.json'))).toEqual([`  ${error}: init leaves it alone`]);
  });
});

describe('the guard and CLAUDE.md', () => {
  test("a guard that differs from the plugin's copy is shown as an update with its diff", async () => {
    const repo = repoWith({ [GUARD]: '// the quality-gates guard, 1.0.0\nconsole.log("guard");\n', '.claude/settings.json': FRESH_SETTINGS, 'CLAUDE.md': `${CLAUDE_LINE}\n` });
    const { out } = await runInit(repo, noTools());
    expect(out.slice(out.indexOf('changes'), out.indexOf('notes'))).toEqual([
      'changes',
      `  modify  ${GUARD}: update the install guard to the plugin's copy`,
      '',
      `--- a/${GUARD}`,
      `+++ b/${GUARD}`,
      '@@ -1,2 +1,2 @@',
      '-// the quality-gates guard, 1.0.0',
      '+// the quality-gates guard, 1.2.3',
      ' console.log("guard");',
      '',
    ]);
    const { applied } = await applyTwice(repo);
    expect(applied).toEqual([`wrote ${GUARD}`, 'wrote .metrics/quality-gates/osv-adoption.txt']);
    expect(read(repo, GUARD)).toBe(FAKE_GUARD);
  });

  test.each([
    { name: 'with a final newline', before: '# Repo\n\n- Build: make.\n', after: `# Repo\n\n- Build: make.\n${CLAUDE_LINE}\n` },
    { name: 'with CRLF and no final newline', before: '# Repo\r\n\r\n- Build: make.', after: `# Repo\r\n\r\n- Build: make.\r\n${CLAUDE_LINE}\r\n` },
  ])('an existing CLAUDE.md $name gets the line once, at its end', async ({ before, after }) => {
    const repo = repoWith({ 'CLAUDE.md': before });
    const { again } = await applyTwice(repo);
    expect(read(repo, 'CLAUDE.md')).toBe(after);
    expect(again).toEqual(SET_UP);
  });
});
