// One scope module for every check. A commit checks the index; a push checks @{u}..HEAD, else
// the merge-base with the base branch, else the whole history, else it blocks. Manual = push,
// with an optional --base. When the scope is uncertain it widens; when it cannot be computed it
// throws ScopeError, which blocks.

import { createHash } from 'node:crypto';
import { lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_TREE, GitError, git, revParse } from './git.mjs';

export class ScopeError extends Error {}

/**
 * @typedef {'all' | number[]} FileChange
 * @typedef {{
 *   mode: import('./config.mjs').Mode,
 *   via: 'index' | 'upstream' | 'merge-base' | 'base-override' | 'root',
 *   description: string,
 *   stateId: string,
 *   commits: { base: string | null, head: string, count: number } | null,
 *   changes: Record<string, FileChange>,
 *   deleted: string[],
 *   dirty: string[],
 * }} Scope
 *   changes: files that exist in the checked state, with their changed lines.
 *   deleted: files the scope removes (deleted, or renamed away); they are not in `changes`, since
 *   there is nothing left to read, but a whole-area check must still run for them.
 */

/**
 * @param {{
 *   repoRoot: string,
 *   mode: import('./config.mjs').Mode,
 *   gatedPaths: string[],
 *   baseBranch?: string,
 *   base?: string,
 * }} input
 * @returns {Scope}
 */
export function resolveScope(input) {
  try {
    const inside = git(input.repoRoot, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
    if (!inside.ok) throw new ScopeError(`${input.repoRoot} is not a git working tree; the scope cannot be computed.`);
    return input.mode === 'commit' ? commitScope(input) : pushScope(input);
  } catch (e) {
    if (e instanceof GitError) throw new ScopeError(`The scope cannot be computed: ${e.message}`);
    throw e;
  }
}

/**
 * @param {{ repoRoot: string, gatedPaths: string[] }} input
 * @returns {Scope}
 */
function commitScope({ repoRoot, gatedPaths }) {
  refuseUnchecked(unstagedIn(repoRoot, gatedPaths), 'Gated paths differ from the index, so the checks would not see what is committed. Stage or stash them first.');
  const tree = git(repoRoot, ['write-tree']).stdout.trim();
  const head = revParse(repoRoot, 'HEAD');
  const diffArgs = ['--cached', head ?? EMPTY_TREE];
  const changes = diffChanges(repoRoot, diffArgs);
  const deleted = removedFiles(repoRoot, diffArgs);
  const count = Object.keys(changes).length + deleted.length;
  return {
    mode: 'commit',
    via: 'index',
    description: `commit: staged changes (index), ${plural(count, 'file')}, tree ${tree.slice(0, 12)}`,
    stateId: `index:${tree}`,
    commits: null,
    changes,
    deleted,
    dirty: [],
  };
}

/**
 * @typedef {{ base: string | null, via: Scope['via'], label: string }} From
 * @typedef {{ base: string | null, head: string, count: number }} Commits
 * @typedef {Pick<Scope, 'changes' | 'deleted' | 'dirty' | 'stateId'>} Checked
 *   what a push or manual run checks, and the id of that state
 */

/**
 * @param {{ repoRoot: string, mode: import('./config.mjs').Mode, gatedPaths: string[], baseBranch?: string, base?: string }} input
 * @returns {Scope}
 */
function pushScope(input) {
  const { repoRoot, mode } = input;
  const head = revParse(repoRoot, 'HEAD');
  if (!head) throw new ScopeError('HEAD names no commit yet; there is nothing to push and no scope to compute.');
  const from = chooseFrom(repoRoot, head, input);
  const commits = { base: from.base, head, count: countCommits(repoRoot, from.base, head) };
  const checked = mode === 'push' ? checkPushed(input, commits) : checkWorkingTree(repoRoot, commits);
  return {
    mode,
    via: from.via,
    description: describeRun(mode, from, commits, checked),
    stateId: checked.stateId,
    commits,
    changes: sortKeys(checked.changes),
    deleted: checked.deleted,
    dirty: checked.dirty,
  };
}

/**
 * The commit the run starts from: --base, else the upstream, else the base branch, else the root.
 * @param {string} repoRoot
 * @param {string} head
 * @param {{ baseBranch?: string, base?: string }} input
 * @returns {From}
 */
function chooseFrom(repoRoot, head, { baseBranch, base }) {
  if (base !== undefined) return baseOverride(repoRoot, head, base);
  return upstreamBase(repoRoot, head) ?? branchBase(repoRoot, head, baseBranch) ?? {
    base: null,
    via: 'root',
    label: 'whole history (no upstream and no base branch found)',
  };
}

/**
 * @param {string} repoRoot
 * @param {string} head
 * @param {string} base
 * @returns {From}
 */
function baseOverride(repoRoot, head, base) {
  const ref = revParse(repoRoot, base);
  if (!ref) throw new ScopeError(`--base ${base} names no commit.`);
  return { base: mergeBase(repoRoot, ref, head), via: 'base-override', label: `merge-base with --base ${base}` };
}

/** @param {string} repoRoot @param {string | null} base @param {string} head */
function countCommits(repoRoot, base, head) {
  return Number(git(repoRoot, ['rev-list', '--count', base ? `${base}..${head}` : head]).stdout.trim());
}

/**
 * A push checks exactly the commits: the checks read the working tree, so it must match HEAD.
 * @param {{ repoRoot: string, gatedPaths: string[] }} input
 * @param {Commits} commits
 * @returns {Checked}
 */
function checkPushed({ repoRoot, gatedPaths }, { base, head }) {
  refuseUnchecked(
    unstagedIn(repoRoot, gatedPaths, { includeStaged: true }),
    'Gated paths have uncommitted changes, so the checks would not see what is pushed. Commit or stash them first.',
  );
  const diffArgs = [base ?? EMPTY_TREE, head];
  return { changes: diffChanges(repoRoot, diffArgs), deleted: removedFiles(repoRoot, diffArgs), dirty: [], stateId: `commit:${head}` };
}

/**
 * A manual run checks the working tree: committed and uncommitted changes, anywhere.
 * @param {string} repoRoot
 * @param {Commits} commits
 * @returns {Checked}
 */
function checkWorkingTree(repoRoot, { base, head }) {
  const diffArgs = [base ?? EMPTY_TREE];
  const changes = diffChanges(repoRoot, diffArgs);
  const removed = removedFiles(repoRoot, diffArgs);
  const notCommitted = unstagedIn(repoRoot, ['.'], { includeStaged: true });
  for (const file of notCommitted.untracked) changes[file] = 'all';
  const dirty = [...new Set([...notCommitted.modified, ...notCommitted.untracked])].sort();
  return {
    changes,
    // A file removed from the index but still on disk (untracked) is a change, not a deletion.
    deleted: removed.filter((f) => !(f in changes)),
    dirty,
    stateId: dirty.length > 0 ? `commit:${head}+dirty:${dirtyHash(repoRoot, notCommitted.untracked)}` : `commit:${head}`,
  };
}

/**
 * The description of a push or manual run.
 * @param {import('./config.mjs').Mode} mode
 * @param {From} from
 * @param {Commits} commits
 * @param {Checked} checked
 */
function describeRun(mode, from, { base, head, count }, { changes, deleted, dirty }) {
  const files = Object.keys(changes).length + deleted.length;
  const range = `${base ? base.slice(0, 12) : 'root'}..${head.slice(0, 12)}`;
  const uncommitted = dirty.length ? `; plus ${plural(dirty.length, 'uncommitted file')} (working tree checked)` : '';
  return `${mode}: ${from.label}, ${range}, ${plural(count, 'commit')}, ${plural(files, 'file')}${uncommitted}`;
}

/**
 * @param {string} repoRoot
 * @param {string} head
 * @returns {(From & { base: string }) | null}
 */
function upstreamBase(repoRoot, head) {
  const upstream = revParse(repoRoot, '@{u}');
  if (!upstream) return null;
  return { base: mergeBase(repoRoot, upstream, head), via: 'upstream', label: '@{u}..HEAD' };
}

/**
 * @param {string} repoRoot
 * @param {string} head
 * @param {string} [configured]
 * @returns {(From & { base: string }) | null}
 */
function branchBase(repoRoot, head, configured) {
  const candidates = configured ? [configured] : ['origin/HEAD', 'main'];
  for (const name of candidates) {
    const ref = revParse(repoRoot, name);
    if (ref) return { base: mergeBase(repoRoot, ref, head), via: 'merge-base', label: `merge-base with ${name}` };
  }
  return null;
}

/** @param {string} repoRoot @param {string} a @param {string} b */
function mergeBase(repoRoot, a, b) {
  const r = git(repoRoot, ['merge-base', a, b], { allowFail: true });
  if (!r.ok) throw new ScopeError(`No merge-base between ${a.slice(0, 12)} and ${b.slice(0, 12)}.`);
  return r.stdout.trim();
}

/**
 * Changed files with their new-side changed lines. A pure deletion marks the lines around it.
 * Files git cannot diff as text (binary) count as wholly changed.
 * @param {string} repoRoot
 * @param {string[]} diffArgs
 * @returns {Record<string, FileChange>}
 */
function diffChanges(repoRoot, diffArgs) {
  const common = ['diff', '--no-color', '--no-ext-diff', '-M', ...diffArgs];
  const names = git(repoRoot, [...common, '--name-only', '--diff-filter=d', '-z']).stdout.split('\0').filter(Boolean);
  /** @type {Record<string, FileChange>} */
  const changes = Object.fromEntries(names.map((n) => [n, /** @type {FileChange} */ ('all')]));
  collectHunkLines(git(repoRoot, [...common, '-U0', '--diff-filter=d']).stdout, changes);
  return normaliseLines(changes);
}

/**
 * Walks a -U0 patch. A file block's `+++` header comes before its first hunk; only there does a
 * `+++` line name the file (later, it is an added line whose text starts `++ `). A header naming a
 * listed file starts its line list (a name that matches no listed file, as when git quotes it,
 * leaves the file wholly changed), and each hunk header after it adds the hunk's new-side lines.
 * @param {string} patch
 * @param {Record<string, FileChange>} changes updated in place
 */
function collectHunkLines(patch, changes) {
  /** @type {number[] | null} */
  let current = null;
  let inHeader = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = null;
      inHeader = true;
    } else if (inHeader && line.startsWith('+++ ')) {
      current = startLineList(changes, headerName(line));
      inHeader = false;
    } else if (current && line.startsWith('@@')) addHunkLines(current, line);
  }
}

/**
 * The name in a `+++ b/<name>` line; git ends a name that contains a space with a tab.
 * @param {string} line
 */
const headerName = (line) => line.slice(4).replace(/^b\//, '').replace(/\t$/, '');

/**
 * @param {Record<string, FileChange>} changes
 * @param {string} name
 * @returns {number[] | null} the new list, or null when the name is not listed
 */
function startLineList(changes, name) {
  if (!(name in changes)) return null;
  /** @type {number[]} */
  const lines = [];
  changes[name] = lines;
  return lines;
}

/**
 * Adds a hunk's new-side lines; a pure deletion (count 0) marks the lines around it.
 * @param {number[]} lines
 * @param {string} header
 */
function addHunkLines(lines, header) {
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header);
  if (!m) return;
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  if (count === 0) lines.push(start, start + 1);
  else for (let i = 0; i < count; i++) lines.push(start + i);
}

/**
 * Dedupes and sorts each line list, dropping line 0 (a deletion at the top of a file).
 * @param {Record<string, FileChange>} changes
 */
function normaliseLines(changes) {
  for (const [name, change] of Object.entries(changes)) {
    if (Array.isArray(change)) changes[name] = [...new Set(change)].filter((n) => n > 0).sort((a, b) => a - b);
  }
  return changes;
}

/**
 * Files the diff removes: deleted ones and the old side of renames.
 * @param {string} repoRoot
 * @param {string[]} diffArgs
 * @returns {string[]}
 */
function removedFiles(repoRoot, diffArgs) {
  const out = git(repoRoot, ['diff', '--no-color', '--no-ext-diff', '-M', '--name-status', '-z', '--diff-filter=DR', ...diffArgs]).stdout;
  const fields = out.split('\0').filter(Boolean);
  /** @type {string[]} */
  const removed = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i];
    removed.push(fields[i + 1]);
    i += status.startsWith('R') ? 3 : 2;
  }
  return [...new Set(removed)].sort();
}

/**
 * Files under the gated paths whose working tree differs from the index (or from HEAD when
 * includeStaged), and untracked files there.
 * @param {string} repoRoot
 * @param {string[]} gatedPaths
 * @param {{ includeStaged?: boolean }} [options]
 */
function unstagedIn(repoRoot, gatedPaths, options = {}) {
  if (gatedPaths.length === 0) return { modified: [], untracked: [] };
  const out = git(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...gatedPaths]).stdout;
  /** @type {string[]} */
  const modified = [];
  /** @type {string[]} */
  const untracked = [];
  for (const entry of out.split('\0').filter(Boolean)) {
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    if (x === '?' && y === '?') untracked.push(file);
    else if (y !== ' ' || (options.includeStaged && x !== ' ')) modified.push(file);
  }
  return { modified: modified.sort(), untracked: untracked.sort() };
}

/**
 * @param {{ modified: string[], untracked: string[] }} unchecked
 * @param {string} why
 */
function refuseUnchecked(unchecked, why) {
  if (unchecked.modified.length === 0 && unchecked.untracked.length === 0) return;
  const parts = [];
  if (unchecked.modified.length) parts.push(`unstaged changes: ${unchecked.modified.join(', ')}`);
  if (unchecked.untracked.length) parts.push(`untracked files: ${unchecked.untracked.join(', ')}`);
  throw new ScopeError(`${why} ${parts.join('; ')}`);
}

/**
 * Identifies the uncommitted state: the diff against HEAD plus each untracked file's content.
 * @param {string} repoRoot
 * @param {string[]} untracked
 */
function dirtyHash(repoRoot, untracked) {
  const hash = createHash('sha256').update(git(repoRoot, ['diff', '--no-color', '--no-ext-diff', 'HEAD']).stdout);
  if (untracked.length) {
    hash.update(untracked.join('\n'));
    hash.update(untrackedBlobIds(repoRoot, untracked).map((id) => `${id}\n`).join(''));
  }
  return hash.digest('hex').slice(0, 12);
}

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
function untrackedBlobIds(repoRoot, untracked) {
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

/** @param {number} n @param {string} noun */
const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** @template T @param {Record<string, T>} o */
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
