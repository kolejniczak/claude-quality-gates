// Running init in tests: a small fake plugin (its manifest and guard) and a call that collects the
// output.

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../../runner/init/init.mjs';
import { pathEnv } from './path-tools.mjs';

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
 * Run init on a repo with a PATH of fake tools, collecting its output.
 * @param {{ root: string }} repo @param {string} bin
 * @param {{ apply?: string, ref?: string, plugin?: string }} [options] `plugin`: a fake plugin by default
 */
export async function runInit(repo, bin, { apply, ref, plugin = fakePlugin() } = {}) {
  /** @type {string[]} */
  const out = [];
  const code = await init({ repoRoot: repo.root, apply, ref, plugin, env: pathEnv(bin), now: () => NOW, log: (line) => out.push(line) });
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
        "matcher": "Bash",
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
