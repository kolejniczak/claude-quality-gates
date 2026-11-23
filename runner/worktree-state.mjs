// The state git status describes, so the audit can show it changed nothing. The entries are what
// `git status --porcelain` lists; the id also covers what the entries cannot show: HEAD and the
// branch, the content of staged and unstaged changes, and the content of untracked files. So a
// further edit to a file that was already modified changes the id. Ignored files are left out:
// build output may go there.
//
// The limits of the proof: git status and diff do not see tracked files marked skip-worktree or
// assume-unchanged, nor changes inside a submodule's own working tree.

import { createHash } from 'node:crypto';
import { git, untrackedBlobIds } from './git.mjs';

const STATUS = ['status', '-z', '--untracked-files=all', '--no-renames'];
const DIFF = ['diff', '--binary', '--no-color', '--no-ext-diff'];

/**
 * @param {string} repoRoot
 * @returns {{ id: string, entries: string[] }} id: 12 hex digits
 */
export function worktreeState(repoRoot) {
  const entries = git(repoRoot, [...STATUS, '--porcelain=v1']).stdout.split('\0').filter(Boolean);
  const untracked = entries.filter((e) => e.startsWith('?? ')).map((e) => e.slice(3));
  const hash = createHash('sha256');
  // v2 with --branch adds HEAD's commit and the branch name.
  hash.update(git(repoRoot, [...STATUS, '--porcelain=v2', '--branch']).stdout);
  hash.update(git(repoRoot, [...DIFF, '--cached']).stdout);
  hash.update(git(repoRoot, DIFF).stdout);
  hash.update(untrackedBlobIds(repoRoot, untracked).join('\n'));
  return { id: hash.digest('hex').slice(0, 12), entries };
}
