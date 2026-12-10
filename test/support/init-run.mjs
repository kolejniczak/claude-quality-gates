// Running init in tests: a small fake plugin (its manifest and guard) and a call that collects the
// output.

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../../runner/init/init.mjs';
import { PINNED } from '../../runner/pins.mjs';
import { tokenlessEnv } from './path-tools.mjs';

export const NOW = new Date('2026-11-23T10:00:00Z');

export const CLAUDE_LINE =
  '- Quality gates are required here: Claude\'s git commit and git push go through the quality-gates plugin\'s checks. Do not work around a blocked commit or push; fix what the checks report. If a session says "quality gates NOT active", fix the plugin install before committing.';

/** The fake plugin's guard script. */
export const FAKE_GUARD = '// the quality-gates guard, 1.2.3\nconsole.log("guard");\n';

/**
 * A plugin folder with a manifest at `version` and the guard `FAKE_GUARD`.
 * @param {string} [version]
 */
export function fakePlugin(version = '1.2.3') {
  const root = mkdtempSync(join(tmpdir(), 'qg-plugin-'));
  mkdirSync(join(root, '.claude-plugin'));
  mkdirSync(join(root, 'guard'));
  const manifest = { name: 'quality-gates', version, repository: 'https://github.com/kolejniczak/claude-quality-gates' };
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(root, 'guard', 'quality-gates-guard.mjs'), FAKE_GUARD);
  return root;
}

/**
 * Run init on a repo with a PATH of fake tools, collecting its output. CS_ACCESS_TOKEN is set only
 * when `token` is given, whatever this process has.
 * @param {{ root: string }} repo @param {string} bin
 * @param {{ apply?: string, ref?: string, plugin?: string, token?: string }} [options] `plugin`: a fake plugin by default
 */
export async function runInit(repo, bin, { apply, ref, plugin = fakePlugin(), token } = {}) {
  /** @type {string[]} */
  const out = [];
  const env = tokenlessEnv(bin);
  if (token !== undefined) env.CS_ACCESS_TOKEN = token;
  const code = await init({ repoRoot: repo.root, apply, ref, plugin, env, now: () => NOW, log: (line) => out.push(line) });
  return { code, out };
}

/** The id a preview's last line names. @param {string[]} out */
export const previewId = (out) => out.at(-1)?.split(' ').at(-1);

/** What init writes into a repo without settings, for the fake plugin 1.2.3. */
export const FRESH_SETTINGS = `{
  "extraKnownMarketplaces": {
    "claude-quality-gates": {
      "source": {
        "source": "git",
        "url": "https://github.com/kolejniczak/claude-quality-gates.git",
        "ref": "v1.2.3"
      }
    }
  },
  "enabledPlugins": {
    "quality-gates@claude-quality-gates": true
  },
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": [
              "\${CLAUDE_PROJECT_DIR}/.claude/hooks/quality-gates-guard.mjs",
              "--expect-version",
              "1.2.3"
            ],
            "timeout": 60,
            "onFailure": "block"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": [
              "\${CLAUDE_PROJECT_DIR}/.claude/hooks/quality-gates-guard.mjs",
              "--expect-version",
              "1.2.3"
            ],
            "timeout": 60,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
`;

/** The files of a repo wired to the fake plugin: [path, content]. @type {[string, string][]} */
export const WIRED_FILES = [
  ['.claude/hooks/quality-gates-guard.mjs', FAKE_GUARD],
  ['.claude/settings.json', FRESH_SETTINGS],
  ['CLAUDE.md', `${CLAUDE_LINE}\n`],
];

export const SHA = '0123456789abcdef0123456789abcdef01234567';
/** The guard's hook entry, with the guard's arguments after its path. @param {string[]} args */
export const guardHook = (...args) => ({
  type: 'command',
  command: 'node',
  args: ['${CLAUDE_PROJECT_DIR}/.claude/hooks/quality-gates-guard.mjs', ...args],
  timeout: 60,
  onFailure: 'block',
});

/** The marketplace entry pinned to `ref`. @param {string} ref */
export const marketplace = (ref) => ({ source: { source: 'git', url: 'https://github.com/kolejniczak/claude-quality-gates.git', ref } });

/** settings.json as init writes it: two-space JSON with a final newline. @param {unknown} value */
export const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Settings wired to a plugin at `version` with the marketplace pinned to the commit `SHA`. @param {string} version */
export const shaSettings = (version) =>
  json({
    extraKnownMarketplaces: { 'claude-quality-gates': marketplace(SHA) },
    enabledPlugins: { 'quality-gates@claude-quality-gates': true },
    hooks: {
      SessionStart: [{ hooks: [guardHook('--expect-version', version, '--expect-ref', SHA)] }],
      PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [guardHook('--expect-version', version, '--expect-ref', SHA)] }],
    },
  });

/** The lines of one section of init's output: its title line up to the next blank line. @param {string[]} out @param {string} title */
export function section(out, title) {
  const start = out.indexOf(title);
  if (start < 0) throw new Error(`no ${title} section in:\n${out.join('\n')}`);
  const end = out.indexOf('', start);
  return out.slice(start, end < 0 ? undefined : end);
}

/** The title of the preview's checks section. */
export const CHECKS_TITLE = 'checks (to turn one that is off on: fix what it says, then rerun init)';

/** The checks-section lines of a check that is off, under it each problem and its fix. @param {string} name @param {...string[]} problems */
export const off = (name, ...problems) => [`  off  ${name}`, ...problems.flat()];
/** A problem's lines in the checks section. @param {string} what @param {string} [fix] */
export const problem = (what, fix) => [`         ${what}`, ...(fix ? [`           ${fix}`] : [])];
/** The problem of a pinned global tool that is not on PATH. @param {keyof typeof PINNED} name */
export const missing = (name) => problem(`${name} not found (pinned ${PINNED[name].version})`, `install: ${PINNED[name].install}`);
/** The problem of a CodeScene token that is not set. */
export const NO_TOKEN = problem('no CodeScene token', 'set CS_ACCESS_TOKEN (init does not count a cs auth login session)');
