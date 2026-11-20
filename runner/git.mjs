import { spawnSync } from 'node:child_process';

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
