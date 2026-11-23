import { spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export class GitError extends Error {}

/**
 * Config git runs with, whatever the user's says. Non-ASCII names stay unquoted, and every patch
 * has git's default a/ and b/ prefixes, so the scope reads its `+++` headers, and hashes its
 * dirty diff, the same way on every machine.
 */
const FIXED_CONFIG =['core.quotePath=false', 'diff.noprefix=false', 'diff.mnemonicPrefix=false', 'diff.srcPrefix=a/', 'diff.dstPrefix=b/'].flatMap((setting) => ['-c', setting]);

/**
 * Run git in `cwd`. Throws GitError on a non-zero exit unless `allowFail`.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ allowFail?: boolean, input?: Buffer }} [options] input: written to git's stdin.
 * @returns {{ ok: boolean, stdout: string, stderr: string }}
 */
export function git(cwd, args, options = {}) {
  const r = spawnSync('git', [...FIXED_CONFIG, ...args], {
    cwd,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new GitError(`git could not be started: ${r.error.message}`);
  const ok = r.status === 0;
  if (!ok && !options.allowFail) {
    throw new GitError(`git ${args.join(' ')} failed (exit ${r.status}): ${r.stderr.trim()}`);
  }
  return { ok, stdout: r.stdout, stderr: r.stderr };
}

/**
 * The commit a ref names, or null.
 * @param {string} cwd
 * @param {string} ref
 */
export function revParse(cwd, ref) {
  const r = git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return r.ok ? r.stdout.trim() : null;
}

/** Files git knows of or would add (tracked plus untracked, not ignored). @param {string} repoRoot */
export function trackedFiles(repoRoot) {
  return git(repoRoot, ['ls-files', '-co', '--exclude-standard', '-z']).stdout.split('\0').filter(Boolean);
}

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * A blob id for each untracked path, in order. A symbolic link is hashed by its link text, as git
 * stores a committed link, and never followed: git hash-object follows a link, so a link to a
 * directory cannot be hashed, and a link to a file would be hashed as its target's content. The
 * text is what the file system reports (on Windows, possibly with backslashes), which identifies
 * the state but need not equal the id git would commit. A path gone since git status listed it
 * goes to git hash-object, whose failure blocks as before.
 * @param {string} repoRoot
 * @param {string[]} untracked
 */
export function untrackedBlobIds(repoRoot, untracked) {
  const isLink = (/** @type {string} */ file) => lstatSync(join(repoRoot, file), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  const regular = untracked.filter((f) => !isLink(f));
  const regularIds = regular.length ? git(repoRoot, ['hash-object', '--', ...regular]).stdout.split('\n') : [];
  const ids = new Map(regular.map((f, i) => [f, regularIds[i]]));
  return untracked.map((f) => ids.get(f) ?? linkBlobId(repoRoot, f));
}

/** @param {string} repoRoot @param {string} link */
function linkBlobId(repoRoot, link) {
  const text = readlinkSync(join(repoRoot, link), { encoding: 'buffer' });
  return git(repoRoot, ['hash-object', '--stdin'], { input: text }).stdout.trim();
}
