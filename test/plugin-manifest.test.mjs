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
      version: '0.0.0',
      description: DESCRIPTION,
      author: { name: 'Krzysztof Olejniczak' },
      repository: 'https://github.com/kolejniczak/claude-quality-gates',
    });
  });

  test('the marketplace lists the plugin from this same repo', () => {
    expect(json('.claude-plugin/marketplace.json')).toEqual({
      name: 'claude-quality-gates',
      description: 'The quality-gates plugin, from the repo that builds it.',
      owner: { name: 'Krzysztof Olejniczak' },
      plugins: [{ name: 'quality-gates', source: './', description: DESCRIPTION }],
    });
  });
});

describe('the skills', () => {
  test('the plugin ships check, mutate and principles', () => {
    expect(readdirSync('skills').sort()).toEqual(['check', 'mutate', 'principles']);
  });

  test.each([
    { name: 'check', shell: '!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" check`', hint: [] },
    { name: 'mutate', shell: '!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" mutate $ARGUMENTS`', hint: ['argument-hint: "[path | --all]"'] },
  ])('/quality-gates:$name is user-invoked only and calls the runner through the plugin root', ({ name, shell, hint }) => {
    const lines = frontmatter(name);
    expect({ shell: shellLines(name), fixed: lines.filter((l) => !l.startsWith('description:')) }).toEqual({
      shell: [shell],
      fixed: [`name: ${name}`, ...hint, 'disable-model-invocation: true', 'allowed-tools: Bash(node:*)'],
    });
  });

  test('the principles skill may be invoked by the model and runs nothing', () => {
    expect({ name: frontmatter('principles')[0], shell: shellLines('principles') }).toEqual({ name: 'name: principles', shell: [] });
  });
});
