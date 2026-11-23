// Tells whether a Bash command line makes a git commit, and in which directories, for the commit
// hook. The answer is one of:
//   none    no git commit: the hook lets it through without running anything
//   gate    git commit runs in each of `dirs` (as written: relative to the hook's working
//           directory, or absolute), on the index as it is now
//   refuse  a commit the gate cannot check: it would commit something other than the index as it
//           is now, or in a repo the hook cannot name; `reason` says why and what to do instead
//   unsure  the line mentions git and commit but cannot be read reliably; the hook gates the
//           working directory anyway
// A line that does not contain both "git" and "commit", in any case and ignoring quotes and
// backslashes, is none without being parsed. A command substitution is read as a line of its own:
// one that is not none makes the line unsure.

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
/** Shell reserved words that may start a command; the command after them is the one that runs. */
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
/** Commands that run a command line or command given as arguments, which this module does not follow. */
const RUNNERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'eval', 'xargs', 'timeout', 'sudo', 'nice', 'watch', 'pwsh', 'powershell', 'cmd', 'wsl', 'source', '.',
  'find', 'parallel', 'npx', 'node', 'python', 'python3', 'py', 'perl', 'ruby',
]);
/** git subcommands that leave the index alone, so they may run before a commit in the same line. */
const INDEX_KEEPING = new Set([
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
  if (!mentionsCommit(command.replace(/["'\\]/g, ''))) return NONE;
  try {
    const dirs = commitDirs(splitCommands(command));
    return dirs.length > 0 ? { kind: 'gate', dirs } : NONE;
  } catch (e) {
    const kind = e instanceof Refusal ? 'refuse' : 'unsure';
    if (e instanceof Unparsable || e instanceof Refusal) return { kind, reason: e.message };
    throw e;
  }
}

/** Whether a text contains "git" and "commit", in any case. @param {string} text */
const mentionsCommit = (text) => /git/i.test(text) && /commit/i.test(text);

/**
 * The directories the line commits in, following cd from command to command.
 * @param {Word[][]} commands
 * @returns {string[]}
 */
function commitDirs(commands) {
  const walk = { cwd: '.', /** @type {string | null} */ indexChanger: null, /** @type {string[]} */ dirs: [] };
  for (const words of commands) {
    words.forEach(refuseCommitInSubstitution);
    const { assigned, rest } = withoutPrefixes(words);
    if (rest.length > 0) visit(walk, assigned, rest);
  }
  return [...new Set(walk.dirs)];
}

/**
 * A word whose command substitution runs anything but a plain command line without a commit is
 * one this module does not follow.
 * @param {Word} word
 */
function refuseCommitInSubstitution(word) {
  if (word.substitutions.some((inner) => recogniseCommit(inner).kind !== 'none')) {
    throw new Unparsable(`git run inside a command substitution: ${word.raw}`);
  }
}

/**
 * @typedef {{ cwd: string, indexChanger: string | null, dirs: string[] }} Walk
 * @param {Walk} walk @param {string[]} assigned @param {Word[]} words
 */
function visit(walk, assigned, words) {
  const name = commandName(words[0]);
  if (Object.hasOwn(VISITORS, name)) VISITORS[name]({ walk, assigned, name, words });
  else if (RUNNERS.has(name)) refuseToFollow(name, words);
}

/** @param {{ name: string }} v */
const unfollowedDirectoryChange = ({ name }) => {
  throw new Unparsable(`a directory change by ${name}`);
};

/**
 * What each command this module follows does to the walk.
 * @type {Record<string, (v: { walk: Walk, assigned: string[], name: string, words: Word[] }) => void>}
 */
const VISITORS = {
  cd: ({ walk, words }) => {
    walk.cwd = changeDirectory(walk.cwd, words.slice(1));
  },
  pushd: unfollowedDirectoryChange,
  popd: unfollowedDirectoryChange,
  git: ({ walk, assigned, words }) => visitGit(walk, assigned, readGitCall(walk.cwd, words.slice(1))),
};

/**
 * Drop leading variable assignments, reserved words and transparent commands (with env's own
 * assignments). A transparent command given options is one this module does not follow.
 * @param {Word[]} words
 * @returns {{ assigned: string[], rest: Word[] }}
 */
function withoutPrefixes(words) {
  /** @type {string[]} */
  const assigned = [];
  let i = 0;
  for (; i < words.length && isPrefix(words[i].text); i += 1) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words[i].text);
    if (assignment) assigned.push(assignment[1]);
    else if (words[i + 1]?.text.startsWith('-') && TRANSPARENT.has(words[i].text)) refuseToFollow(`${words[i].text} with options`, words);
  }
  return { assigned, rest: words.slice(i) };
}

/** Whether a word is an assignment, a reserved word or a transparent command. @param {string} text */
const isPrefix = (text) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(text) || RESERVED.has(text) || TRANSPARENT.has(text);

/** The command a word runs, as a lower-case name without its directory or .exe. @param {Word} word */
function commandName(word) {
  const base = literal(word).split(/[\\/]/).at(-1) ?? '';
  return base.toLowerCase().replace(/\.exe$/, '');
}

/** A word's text; a word that expands when the command runs cannot be read. @param {Word} word */
function literal(word) {
  if (word.dynamic) throw new Unparsable(`a word that expands when the command runs: ${word.raw}`);
  return word.text;
}

/**
 * The directory after a cd with these arguments.
 * @param {string} cwd @param {Word[]} args
 */
function changeDirectory(cwd, args) {
  const target = args.find((a) => a.dynamic || !/^-[LPe@]+$/.test(a.text));
  const dir = target ? literal(target) : '';
  if (dir === '' || dir === '-') throw new Unparsable(`a directory change by ${['cd', dir].join(' ').trim()}`);
  return joinDir(cwd, dir);
}

/**
 * A runner whose arguments mention git and commit runs a commit this module cannot follow.
 * @param {string} name @param {Word[]} words
 */
function refuseToFollow(name, words) {
  if (mentionsCommit(words.map((w) => w.text).join(' '))) throw new Unparsable(`git run through ${name}`);
}

/**
 * A commit adds its directory, once checked; any other subcommand that is not read-only changes the index.
 * @param {Walk} walk @param {string[]} assigned @param {GitCall} call
 */
function visitGit(walk, assigned, call) {
  const subcommand = call.subcommand && literal(call.subcommand);
  if (subcommand === 'commit') walk.dirs.push(checkedCommitDir(walk, assigned, call));
  else if (subcommand && !INDEX_KEEPING.has(subcommand)) walk.indexChanger ??= subcommand;
}

/**
 * The directory a commit runs in, once it is known to commit the index as it is now in a repo the hook can name.
 * @param {Walk} walk @param {string[]} assigned @param {GitCall} call
 */
function checkedCommitDir(walk, assigned, call) {
  const otherRepo = assigned.find((name) => OTHER_REPO_VARIABLES.has(name)) ?? call.otherRepo;
  if (otherRepo) throw new Refusal(`${otherRepo} points git at another repo, work tree or index, so the hook cannot tell what is committed. Run \`git commit\` without it.`);
  if (walk.indexChanger) throw indexChangedFirst(walk.indexChanger);
  checkCommitArgs(call.args);
  return call.dir;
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
  readGitValue(call, name, words[i + 1]);
  return i + 2;
}

/**
 * The value of a git option given as the next word: -C moves the call; -c alias.* defines a
 * subcommand this module cannot read.
 * @param {GitCall} call @param {string} name @param {Word | undefined} value
 */
function readGitValue(call, name, value) {
  if (name === '-C') call.dir = joinDir(call.dir, directoryValue(value));
  if (name === '-c' && value?.text.startsWith('alias.')) throw new Unparsable(`a git alias defined on the command line: ${value.text}`);
}

/** @param {Word | undefined} value */
function directoryValue(value) {
  if (!value) throw new Unparsable('git -C without a directory');
  return literal(value);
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
/** git commit's short options whose value, if any, is the rest of the word. */
const COMMIT_SHORT_OPTIONAL = 'uS';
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
  const name = fullLongOption(given);
  if (COMMIT_LONG_BYPASS.has(name)) throw bypass(name);
  return COMMIT_LONG_VALUES.has(name) && attached === undefined ? i + 2 : i + 1;
}

/**
 * The long option git takes a name for: itself, or the first option it abbreviates (git accepts a
 * unique prefix), checking the ones that bypass the index first, so an ambiguous prefix refuses.
 * @param {string} name
 */
function fullLongOption(name) {
  if (COMMIT_LONG_BYPASS.has(name) || COMMIT_LONG_VALUES.has(name)) return name;
  return [...COMMIT_LONG_BYPASS, ...COMMIT_LONG_VALUES].find((option) => option.startsWith(name)) ?? name;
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

/**
 * `dir` taken from `base`, as a shell would: an absolute dir (/…, \…, C:…, ~…) replaces it.
 * @param {string} base @param {string} dir
 */
function joinDir(base, dir) {
  if (base === '.' || /^(?:[/\\~]|[A-Za-z]:)/.test(dir)) return dir;
  return `${base}/${dir}`;
}
