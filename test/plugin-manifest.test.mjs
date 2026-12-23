import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseJson } from '../runner/json.mjs';

/** @param {string} path */
const json = (path) => parseJson(readFileSync(path, 'utf8'));
/** @param {string} path */
const text = (path) => readFileSync(path, 'utf8');

const DESCRIPTION = 'Quality gates for Claude: checks before commit and push, mutation testing, and the principles skill.';

/** The frontmatter lines of a skill, without the --- fences. @param {string} name */
const frontmatter = (name) => text(`skills/${name}/SKILL.md`).split('---\n')[1].trimEnd().split('\n');

/** The lines of a skill that run a shell command before Claude sees it. @param {string} name */
const shellLines = (name) => text(`skills/${name}/SKILL.md`).split('\n').filter((line) => line.startsWith('!`'));

describe('the plugin and marketplace manifests', () => {
  test('the plugin manifest names the plugin quality-gates', () => {
    expect(json('.claude-plugin/plugin.json')).toEqual({
      name: 'quality-gates',
      version: '0.1.0',
      description: DESCRIPTION,
      author: { name: 'Krzysztof Olejniczak' },
      repository: 'https://github.com/kolejniczak/claude-quality-gates',
    });
  });

  test('the marketplace lists the plugin from this same repo, at the plugin manifest version', () => {
    expect(json('.claude-plugin/marketplace.json')).toEqual({
      name: 'claude-quality-gates',
      description: 'The quality-gates plugin, from the repo that builds it.',
      owner: { name: 'Krzysztof Olejniczak' },
      plugins: [{ name: 'quality-gates', source: './', version: '0.1.0', description: DESCRIPTION }],
    });
  });
});

describe('the hooks', () => {
  test('every Bash and PowerShell command goes to the hook entry, and a crash or timeout blocks', () => {
    expect(json('hooks/hooks.json')).toEqual({
      description:
        'The commit and push gate: every Bash command goes to the runner, which runs the commit checks when the command makes a git commit and the push checks when it makes a git push. '
        + 'A PowerShell command that mentions git with commit or push is refused, since the runner does not read PowerShell.',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|PowerShell',
            hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/runner/hook.mjs'], timeout: 3600, onFailure: 'block' }],
          },
        ],
      },
    });
  });
});

describe('the skills', () => {
  test('the plugin ships audit, check, doctor, init, mutate, precheck and principles', () => {
    expect(readdirSync('skills').sort()).toEqual(['audit', 'check', 'doctor', 'init', 'mutate', 'precheck', 'principles']);
  });

  test.each([
    {
      name: 'audit',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" audit $ARGUMENTS`'],
      frontmatter: [
        'name: audit',
        'description: Audit this repo against its own standards, read-only. Runs every check but mutation on the whole repo, gathers CodeScene evidence, lists every crap-allow marker, Stryker suppression, mutation exclusion and OSV exception, and reports findings. Implements nothing.',
        'disable-model-invocation: true',
        'allowed-tools: Bash(node:*), Read, Grep, Glob',
      ],
    },
    {
      name: 'check',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" check $ARGUMENTS`'],
      frontmatter: [
        'name: check',
        "description: Run every check the push hook runs, on the manual scope, and show each check's status and the verdict. Report-only.",
        'argument-hint: "[--base <ref>] [--only <check,...>] [--require <check,...>]"',
        'disable-model-invocation: true',
        'allowed-tools: Bash(node:*)',
      ],
    },
    {
      name: 'precheck',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" precheck $ARGUMENTS`'],
      frontmatter: [
        'name: precheck',
        "description: Run every check the push hook runs except mutation testing, on the current changes, and show each check's status and the verdict. Report-only. Use before a git commit or push in a repo gated by quality-gates, to find and fix what the gates would block.",
        'argument-hint: "[--base <ref>] [--only <check,...>] [--require <check,...>]"',
        'allowed-tools: Bash(node:*)',
      ],
    },
    {
      name: 'mutate',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" mutate $ARGUMENTS`'],
      frontmatter: [
        'name: mutate',
        'description: Run the mutation checks. No argument = critical paths changed in the push scope; a path = the source files under it; --all = every critical path. Report-only.',
        'argument-hint: "[path | --all]"',
        'disable-model-invocation: true',
        'allowed-tools: Bash(node:*)',
      ],
    },
    {
      name: 'doctor',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" doctor $ARGUMENTS`'],
      frontmatter: [
        'name: doctor',
        "description: Report every tool this repo's enabled checks need, plus Node and git: pinned and found versions, and the install command of each one missing or wrong. Installs nothing.",
        'disable-model-invocation: true',
        'allowed-tools: Bash(node:*)',
      ],
    },
    {
      name: 'init',
      shell: ['!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" init $ARGUMENTS`'],
      frontmatter: [
        'name: init',
        "description: Set this repo up for the quality gates. Shows every change as a preview and a diff; writes only with --apply and the preview's id.",
        'argument-hint: "[--ref <commit sha>] [--apply <id>]"',
        'disable-model-invocation: true',
        'allowed-tools: Bash(node:*)',
      ],
    },
    {
      name: 'principles',
      shell: [],
      frontmatter: [
        'name: principles',
        'description: >',
        '  Follow the reduced principles when writing or changing code. Every change',
        '  follows First Make it Work, then Then Make it Right, then Follow Practice.',
        '  Use when writing, changing or reviewing code in a repo gated by quality-gates,',
        '  or when the user asks for the reduced principles.',
      ],
    },
  ])('$name: its front matter, and the runner called through the plugin root', ({ name, shell, frontmatter: lines }) => {
    // audit, check, doctor, init and mutate are user-invoked only. The model may run precheck, which
    // leaves out mutation, and load principles, which runs nothing.
    expect({ frontmatter: frontmatter(name), shell: shellLines(name) }).toEqual({ frontmatter: lines, shell });
  });
});

describe("this repo's own wiring", () => {
  test('its settings pin the marketplace to the manifest version tag, and both guard entries expect that version', () => {
    const { version } = /** @type {{ version: string }} */ (json('.claude-plugin/plugin.json'));
    /** @typedef {{ hooks: { args: string[] }[] }} HookGroup */
    const settings = /** @type {{ extraKnownMarketplaces: Record<string, { source: { ref: string } }>, hooks: { SessionStart: HookGroup[], PreToolUse: HookGroup[] } }} */ (
      json('.claude/settings.json')
    );
    const guardArgs = ['${CLAUDE_PROJECT_DIR}/.claude/hooks/quality-gates-guard.mjs', '--expect-version', version];
    expect({
      ref: settings.extraKnownMarketplaces['claude-quality-gates'].source.ref,
      sessionStart: settings.hooks.SessionStart[0].hooks[0].args,
      preToolUse: settings.hooks.PreToolUse[0].hooks[0].args,
    }).toEqual({ ref: `v${version}`, sessionStart: guardArgs, preToolUse: guardArgs });
  });
});
