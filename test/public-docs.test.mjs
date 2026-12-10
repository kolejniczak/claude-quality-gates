// The public docs: a README short enough to start from, install steps that are the guard's own
// words, the licence files, and links that lead somewhere after sections moved between files.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parseJson } from '../runner/json.mjs';
import { pathEnv, pathTools } from './support/path-tools.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** @param {string} path repo-relative */
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** Every doc at the root and in docs/ that git doesn't ignore, repo-relative. */
const DOCS = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ':(glob)*.md', ':(glob)docs/*.md'], { cwd: ROOT, encoding: 'utf8' })
  .stdout.split('\n')
  .filter(Boolean);

/**
 * What the guard says at session start in a fresh checkout: the plugin not installed and its
 * marketplace not added. The real guard, with a fake `claude` that lists neither.
 */
function freshCheckoutNotice() {
  const repo = mkdtempSync(join(tmpdir(), 'qg-docs-guard-'));
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), read('.claude/settings.json'));
  const claude = pathTools({ claude: "console.log('[]');" });
  const run = spawnSync(process.execPath, [join(ROOT, 'guard', 'quality-gates-guard.mjs'), '--expect-version', '0.1.0'], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart', source: 'startup', cwd: repo }),
    env: { ...pathEnv(claude), CLAUDE_PROJECT_DIR: repo },
    encoding: 'utf8',
  });
  const out = /** @type {{ systemMessage: string }} */ (parseJson(run.stdout));
  return out.systemMessage;
}

/** The commands a guard message names, in backticks. @param {string} message */
const commandsIn = (message) => [...message.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** Markdown text without its fenced code blocks. @param {string} text */
const withoutCode = (text) => text.replace(/^```[\s\S]*?^```$/gm, '');

/** GitHub's anchor for a heading. @param {string} heading */
const anchorOf = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');

/** The anchors of a markdown file's headings. @param {string} text */
const anchorsIn = (text) => [...withoutCode(text).matchAll(/^#+ (.+)$/gm)].map((m) => anchorOf(m[1]));

/**
 * Every relative link in `doc` that leads nowhere: a missing file, or a heading the file lacks.
 * @param {string} doc repo-relative
 */
function brokenLinks(doc) {
  const links = [...withoutCode(read(doc)).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  return links
    .filter((link) => !/^[a-z]+:/.test(link))
    .filter((link) => {
      const [path, anchor] = link.split('#');
      const target = path === '' ? doc : posix.join(posix.dirname(doc), path);
      if (!existsSync(join(ROOT, target))) return true;
      return anchor !== undefined && !anchorsIn(read(target)).includes(anchor);
    })
    .map((link) => `${doc}: ${link}`);
}

const NOTICE = freshCheckoutNotice();

describe('the README', () => {
  test('is short enough to start from: at most 120 lines', () => {
    expect(read('README.md').split('\n').length).toBeLessThanOrEqual(120);
  });

  test("quotes the guard's notice in a fresh checkout word for word", () => {
    expect(NOTICE.split('\n')).toHaveLength(3);
    for (const line of NOTICE.split('\n')) expect(read('README.md')).toContain(line);
  });
});

test('the install steps for contributors are the commands the guard names, in its order', () => {
  const [add, install] = commandsIn(NOTICE);
  expect([add, install]).toEqual(['claude plugin marketplace add kolejniczak/claude-quality-gates', 'claude plugin install quality-gates@claude-quality-gates --scope local']);
  for (const doc of ['README.md', 'CLAUDE.md', 'CONTRIBUTING.md']) {
    const text = read(doc);
    expect(text.indexOf(add), doc).toBeGreaterThan(-1);
    expect(text.indexOf(install, text.indexOf(add)), doc).toBeGreaterThan(-1);
  }
});

test('the licence is MIT, and security reports go to GitHub private vulnerability reporting', () => {
  expect(/** @type {{ license: unknown }} */ (parseJson(read('package.json'))).license).toBe('MIT');
  expect(read('LICENSE').split('\n')[0]).toBe('MIT License');
  expect(read('SECURITY.md')).toContain('https://github.com/kolejniczak/claude-quality-gates/security/advisories/new');
});

test('every relative link in the docs leads to a file and heading that exist', () => {
  expect(DOCS.flatMap(brokenLinks)).toEqual([]);
});
