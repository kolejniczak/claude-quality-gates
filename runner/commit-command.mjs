// Tells whether a Bash command line makes a git commit, and in which directories, for the commit
// hook. The answer is one of:
//   none    no git commit: the hook lets it through without running anything
//   gate    git commit runs in each of `dirs` (as written: relative to the hook's working
//           directory, or absolute), on the index as it is now
//   refuse  a commit the gate cannot check: it would commit something other than the index as it
//           is now, or in a repo the hook cannot name; `reason` says why and what to do instead
//   unsure  the line mentions git and commit but cannot be read reliably; the hook gates the
//           working directory anyway
// git-line.mjs walks the line; this module says what a commit may follow and what it commits.

import { Refusal, fullLongOption, literal, recogniseGitLine, splitOption } from './git-line.mjs';

/**
 * @typedef {{ kind: 'none' } | { kind: 'gate', dirs: string[] } | { kind: 'refuse', reason: string } | { kind: 'unsure', reason: string }} CommitRequest
 * @typedef {import('./shell-words.mjs').Word} Word
 */

/** git subcommands that leave the index alone, so they may run before a commit in the same line. */
const INDEX_KEEPING = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'describe',
  'blame', 'grep', 'shortlog', 'reflog', 'fetch', 'remote', 'branch', 'tag', 'config', 'version', 'help', 'push', 'commit',
]);

/** @type {import('./git-line.mjs').GitRule<string>} */
const COMMIT = {
  subcommand: 'commit',
  keeps: INDEX_KEEPING,
  what: 'committed',
  changedFirst: (earlier) =>
    `\`git ${earlier}\` runs before \`git commit\` in this command, so the gate would check an index that is not the one committed. Run \`git ${earlier}\` on its own first, then \`git commit\`.`,
  read: (call) => {
    checkCommitArgs(call.args);
    return call.dir;
  },
};

/**
 * @param {string} command a Bash command line
 * @returns {CommitRequest}
 */
export function recogniseCommit(command) {
  const request = recogniseGitLine(command, COMMIT);
  return request.kind === 'gate' ? { kind: 'gate', dirs: request.items } : request;
}

/** git commit's options that take a value, short (the rest of the word or the next word) and long. */
const COMMIT_SHORT_VALUES = 'mFCct';
const COMMIT_LONG_VALUES = [
  '--message', '--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date', '--template', '--cleanup', '--trailer',
];
/** git commit's short options whose value, if any, is the rest of the word. */
const COMMIT_SHORT_OPTIONAL = 'uS';
/** git commit's options that commit something other than the index as it is. */
const COMMIT_SHORT_BYPASS = 'aiop';
const COMMIT_LONG_BYPASS = ['--all', '--include', '--only', '--patch', '--interactive', '--pathspec-from-file'];
/** The long options this module knows, those that bypass the index first. */
const COMMIT_LONG = [...COMMIT_LONG_BYPASS, ...COMMIT_LONG_VALUES];

/**
 * Refuse a commit whose arguments commit more than the index: -a, -i, -o, -p and their kin, or paths.
 * @param {Word[]} args the words after `commit`
 */
function checkCommitArgs(args) {
  let i = 0;
  while (i < args.length) {
    const word = args[i];
    if (word.text === '--') return refusePaths(args.slice(i + 1));
    if (!/^-./.test(word.text)) return refusePaths([word]);
    i = word.text.startsWith('--') ? readLongCommitOption(args, i) : readShortCommitOptions(args, i);
  }
}

/**
 * @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the option
 */
function readLongCommitOption(args, i) {
  const [given, attached] = splitOption(args[i].text);
  const name = fullLongOption(given, COMMIT_LONG);
  if (COMMIT_LONG_BYPASS.includes(name)) throw bypass(name);
  return COMMIT_LONG_VALUES.includes(name) && attached === undefined ? i + 2 : i + 1;
}

/**
 * A cluster of short options, like -qm; a value-taking one takes the rest of the word or the next word.
 * @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the cluster
 */
function readShortCommitOptions(args, i) {
  const letters = args[i].text.slice(1);
  for (let k = 0; k < letters.length; k += 1) {
    if (COMMIT_SHORT_BYPASS.includes(letters[k])) throw bypass(`-${letters[k]}`);
    if (COMMIT_SHORT_OPTIONAL.includes(letters[k])) return i + 1;
    if (COMMIT_SHORT_VALUES.includes(letters[k])) return k === letters.length - 1 ? i + 2 : i + 1;
  }
  return i + 1;
}

/** @param {string} flag */
const bypass = (flag) =>
  new Refusal(
    `\`git commit ${flag}\` commits more than the index, so the gate cannot check what is committed. Stage the changes first, then run \`git commit\` without ${flag}.`,
  );

/**
 * Paths after the options: a commit of their working-tree content. None, after `--`, is a plain commit.
 * @param {Word[]} paths
 */
function refusePaths(paths) {
  if (paths.length === 0) return;
  // A path that expands cannot be read: unsure rather than refused.
  paths.forEach(literal);
  throw new Refusal(
    '`git commit` with paths commits their working-tree content, not the index, so the gate cannot check what is committed. Stage them first, then run `git commit` without paths.',
  );
}
