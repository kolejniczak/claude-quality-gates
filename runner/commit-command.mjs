// Tells whether a Bash command line makes a git commit, and in which directories, for the commit
// hook. The answer is one of:
//   none    no git commit: the hook lets it through without running anything
//   gate    git commit runs in each of `dirs` (as written: relative to the hook's working
//           directory, or absolute), on the index as it is now
//   refuse  a commit the gate cannot check: it would commit something other than the index as it
//           is now, or in a repo the hook cannot name; `reason` says why and what to do instead
//   unsure  the line mentions git and commit but cannot be read reliably; the hook gates the
//           working directory anyway
// A line that does not contain both "git" and "commit", in any case, is none without being parsed.

import { Unparsable, splitCommands } from './shell-words.mjs';

/**
 * @typedef {{ kind: 'none' } | { kind: 'gate', dirs: string[] } | { kind: 'refuse', reason: string } | { kind: 'unsure', reason: string }} CommitRequest
 * @typedef {import('./shell-words.mjs').Word} Word
 * @typedef {{ dir: string, otherRepo: string | null, subcommand: Word | undefined, args: Word[] }} GitCall
 */

class Refusal extends Error {}

/** @type {CommitRequest} */
const NONE = { kind: 'none' };

/** Commands that only run their arguments; the command after them is the one that runs. */
const TRANSPARENT = new Set(['env', 'command', 'exec', 'nohup', 'time', 'builtin']);
/** Commands that run a command line or command given as arguments, which this module does not follow. */
const RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'eval', 'xargs', 'timeout', 'sudo', 'nice', 'watch', 'pwsh', 'powershell', 'cmd', 'wsl', 'source', '.']);
/** Commands that change directory in a way this module does not follow. */
const DIRECTORY_STACK = new Set(['pushd', 'popd']);
/** git subcommands that leave the index alone, so they may run before a commit in the same line. */
const READ_ONLY = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'describe',
  'blame', 'grep', 'shortlog', 'reflog', 'fetch', 'remote', 'branch', 'tag', 'config', 'version', 'help', 'push', 'commit',
]);
/** Environment variables that point git at another repo, work tree or index. */
const OTHER_REPO_VARIABLES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']);

/**
 * @param {string} command a Bash command line
 * @returns {CommitRequest}
 */
export function recogniseCommit(command) {
  if (!/git/i.test(command) || !/commit/i.test(command)) return NONE;
  try {
    const dirs = commitDirs(splitCommands(command));
    return dirs.length > 0 ? { kind: 'gate', dirs } : NONE;
  } catch (e) {
    if (e instanceof Refusal) return { kind: 'refuse', reason: e.message };
    if (e instanceof Unparsable) return { kind: 'unsure', reason: e.message };
    throw e;
  }
}

/**
 * The directories the line commits in, following cd from command to command.
 * @param {Word[][]} commands
 * @returns {string[]}
 */
function commitDirs(commands) {
  const walk = { cwd: '.', /** @type {string | null} */ indexChanger: null, /** @type {string[]} */ dirs: [] };
  for (const words of commands) {
    const { assigned, rest } = withoutPrefixes(words);
    if (rest.length > 0) visit(walk, assigned, rest);
  }
  return [...new Set(walk.dirs)];
}

/**
 * @typedef {{ cwd: string, indexChanger: string | null, dirs: string[] }} Walk
 * @param {Walk} walk @param {string[]} assigned @param {Word[]} words
 */
function visit(walk, assigned, words) {
  const name = commandName(words[0]);
  if (name === 'cd') walk.cwd = changeDirectory(walk.cwd, words.slice(1));
  else if (DIRECTORY_STACK.has(name)) throw new Unparsable(`a directory change by ${name}`);
  else if (RUNNERS.has(name)) refuseToFollow(name, words);
  else if (name === 'git') visitGit(walk, assigned, readGitCall(walk.cwd, words.slice(1)));
}

/**
 * Drop leading variable assignments and transparent commands (with env's own assignments).
 * @param {Word[]} words
 * @returns {{ assigned: string[], rest: Word[] }}
 */
function withoutPrefixes(words) {
  /** @type {string[]} */
  const assigned = [];
  let i = 0;
  for (; i < words.length; i += 1) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words[i].text);
    if (assignment) assigned.push(assignment[1]);
    else if (!TRANSPARENT.has(words[i].text)) break;
  }
  return { assigned, rest: words.slice(i) };
}

/** The command a word runs, as a lower-case name without its directory or .exe. @param {Word} word */
function commandName(word) {
  if (word.dynamic) throw expands(word);
  const base = word.text.split(/[\\/]/).at(-1) ?? '';
  return base.toLowerCase().replace(/\.exe$/, '');
}

/** @param {Word} word */
const expands = (word) => new Unparsable(`a word that expands when the command runs: ${word.raw}`);

/**
 * The directory after a cd with these arguments.
 * @param {string} cwd @param {Word[]} args
 */
function changeDirectory(cwd, args) {
  const target = args.find((a) => a.dynamic || !/^-[LPe@]+$/.test(a.text));
  if (!target) throw new Unparsable('a directory change by cd');
  if (target.dynamic) throw expands(target);
  if (target.text === '-') throw new Unparsable('a directory change by cd -');
  return joinDir(cwd, target.text);
}

/**
 * A runner whose arguments mention git and commit runs a commit this module cannot follow.
 * @param {string} name @param {Word[]} words
 */
function refuseToFollow(name, words) {
  const text = words.map((w) => w.text).join(' ');
  if (text.includes('git') && text.includes('commit')) throw new Unparsable(`git run through ${name}`);
}

/**
 * @param {Walk} walk @param {string[]} assigned @param {GitCall} call
 */
function visitGit(walk, assigned, call) {
  const { subcommand } = call;
  if (!subcommand) return;
  if (subcommand.dynamic) throw expands(subcommand);
  if (subcommand.text !== 'commit') {
    if (!READ_ONLY.has(subcommand.text)) walk.indexChanger ??= subcommand.text;
    return;
  }
  const otherRepo = assigned.find((name) => OTHER_REPO_VARIABLES.has(name)) ?? call.otherRepo;
  if (otherRepo) throw new Refusal(`${otherRepo} points git at another repo, work tree or index, so the hook cannot tell what is committed. Run \`git commit\` without it.`);
  if (walk.indexChanger) throw indexChangedFirst(walk.indexChanger);
  checkCommitArgs(call.args);
  walk.dirs.push(call.dir);
}

/** @param {string} subcommand */
const indexChangedFirst = (subcommand) =>
  new Refusal(
    `\`git ${subcommand}\` runs before \`git commit\` in this command, so the gate would check an index that is not the one committed. Run \`git ${subcommand}\` on its own first, then \`git commit\`.`,
  );

/** git's own options: those that take the next word as their value, and those that take none. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);
const GIT_FLAGS = new Set([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice', '--no-lazy-fetch',
]);
const GIT_OTHER_REPO = new Set(['--git-dir', '--work-tree']);

/**
 * A git call's directory (after -C), whether it names another repo, its subcommand and arguments.
 * @param {string} cwd @param {Word[]} words the words after git
 * @returns {GitCall}
 */
function readGitCall(cwd, words) {
  /** @type {GitCall} */
  const call = { dir: cwd, otherRepo: null, subcommand: undefined, args: [] };
  let i = 0;
  while (i < words.length && words[i].text.startsWith('-')) {
    i = readGitOption(call, words, i);
  }
  call.subcommand = words[i];
  call.args = words.slice(i + 1);
  return call;
}

/**
 * Read the git option at words[i] into the call; the index of the word after it.
 * @param {GitCall} call @param {Word[]} words @param {number} i
 */
function readGitOption(call, words, i) {
  const [name, attached] = splitOption(words[i].text);
  if (GIT_FLAGS.has(name)) return i + 1;
  if (!GIT_VALUE_OPTIONS.has(name)) throw new Unparsable(`an unknown git option: ${words[i].text}`);
  if (GIT_OTHER_REPO.has(name)) call.otherRepo = name;
  if (attached !== undefined) return i + 1;
  const value = words[i + 1];
  if (name === '-C') call.dir = joinDir(call.dir, directoryValue(value));
  return i + 2;
}

/** @param {Word | undefined} value */
function directoryValue(value) {
  if (!value) throw new Unparsable('git -C without a directory');
  if (value.dynamic) throw expands(value);
  return value.text;
}

/** A long option's name and its value after `=`, if any. @param {string} text @returns {[string, string | undefined]} */
function splitOption(text) {
  const eq = text.indexOf('=');
  return text.startsWith('--') && eq > 0 ? [text.slice(0, eq), text.slice(eq + 1)] : [text, undefined];
}

/** git commit's options that take a value, short (the rest of the word or the next word) and long. */
const COMMIT_SHORT_VALUES = 'mFCct';
const COMMIT_LONG_VALUES = new Set([
  '--message', '--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date', '--template', '--cleanup', '--trailer',
]);
/** git commit's options that commit something other than the index as it is. */
const COMMIT_SHORT_BYPASS = 'aiop';
const COMMIT_LONG_BYPASS = new Set(['--all', '--include', '--only', '--patch', '--interactive', '--pathspec-from-file']);

/**
 * Refuse a commit whose arguments commit more than the index: -a, -i, -o, -p and their kin, or paths.
 * @param {Word[]} args the words after `commit`
 */
function checkCommitArgs(args) {
  let i = 0;
  while (i < args.length) {
    const word = args[i];
    if (word.text === '--') return refusePaths(args.slice(i + 1));
    if (!word.text.startsWith('-') || word.text === '-') return refusePaths([word]);
    i = word.text.startsWith('--') ? readLongCommitOption(args, i) : readShortCommitOptions(args, i);
  }
}

/**
 * @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the option
 */
function readLongCommitOption(args, i) {
  const [name, attached] = splitOption(args[i].text);
  if (COMMIT_LONG_BYPASS.has(name)) throw bypass(name);
  return COMMIT_LONG_VALUES.has(name) && attached === undefined ? i + 2 : i + 1;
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
  const dynamic = paths.find((p) => p.dynamic);
  if (dynamic) throw expands(dynamic);
  throw new Refusal(
    '`git commit` with paths commits their working-tree content, not the index, so the gate cannot check what is committed. Stage them first, then run `git commit` without paths.',
  );
}

/**
 * `dir` taken from `base`, as a shell would: an absolute dir (/…, \…, C:…, ~…) replaces it.
 * @param {string} base @param {string} dir
 */
function joinDir(base, dir) {
  if (base === '.' || /^(?:[/\\~]|[A-Za-z]:)/.test(dir)) return dir;
  return `${base}/${dir}`;
}
