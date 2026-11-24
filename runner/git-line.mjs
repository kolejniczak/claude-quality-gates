// Walks a Bash command line for the hook and finds where one git subcommand (commit or push) runs.
// The answer is one of:
//   none    the subcommand does not run: the hook lets it through without running anything
//   gate    it runs: one item per call, as the rule reads it (its directory, as written: relative to
//           the hook's working directory, or absolute)
//   refuse  a call the gate cannot check: it would act on something other than what the gate sees
//           now, or in a repo the hook cannot name; `reason` says why and what to do instead
//   unsure  the line mentions git and the subcommand but cannot be read reliably; the hook gates the
//           working directory anyway
// A line that does not contain both "git" and the subcommand, in any case and ignoring quotes and
// backslashes, is none without being parsed. A command substitution is read as a line of its own:
// one that is not none makes the line unsure.

import { Unparsable, splitCommands } from './shell-words.mjs';

/**
 * @template T
 * @typedef {{ kind: 'none' } | { kind: 'gate', items: T[] } | { kind: 'refuse', reason: string } | { kind: 'unsure', reason: string }} LineRequest
 */

/**
 * @typedef {import('./shell-words.mjs').Word} Word
 * @typedef {{ dir: string, otherRepo: string | null, config: string[], subcommand: Word | undefined, args: Word[] }} GitCall
 *   otherRepo: the variable or option that points git at another repo, work tree or index, if any
 *   config: the keys the call sets with -c, in lower case
 */

/**
 * What the walk looks for, and what it makes of each call.
 * @template T
 * @typedef {object} GitRule
 * @property {string} subcommand the git subcommand the hook gates
 * @property {Set<string>} keeps git subcommands that may run earlier in the line without changing what the gate checks
 * @property {(earlier: string) => string} changedFirst the reason to refuse when another git subcommand runs earlier
 * @property {string} what what the subcommand acts on, for a refusal: "committed", "pushed"
 * @property {(call: GitCall) => T | null} read the gated item for a call, or null when the call needs no gate
 */

/** A call the gate cannot check; its message is the reason. */
export class Refusal extends Error {}

/** Commands that only run their arguments; the command after them is the one that runs. */
const TRANSPARENT = new Set(['env', 'command', 'exec', 'nohup', 'time', 'builtin']);
/** Shell reserved words that may start a command; the command after them is the one that runs. */
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
/** Commands that run a command line or command given as arguments, which this module does not follow. */
const RUNNERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'eval', 'xargs', 'timeout', 'sudo', 'nice', 'watch', 'pwsh', 'powershell', 'cmd', 'wsl', 'source', '.',
  'find', 'parallel', 'npx', 'node', 'python', 'python3', 'py', 'perl', 'ruby',
]);
/** Environment variables that point git at another repo, work tree or index. */
const OTHER_REPO_VARIABLES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']);

/**
 * @template T
 * @param {string} command a Bash command line
 * @param {GitRule<T>} rule
 * @returns {LineRequest<T>}
 */
export function recogniseGitLine(command, rule) {
  if (!mentions(command.replace(/["'\\]/g, ''), rule)) return { kind: 'none' };
  try {
    const items = gatedItems(splitCommands(command), rule);
    return items.length > 0 ? { kind: 'gate', items } : { kind: 'none' };
  } catch (e) {
    const kind = e instanceof Refusal ? 'refuse' : 'unsure';
    if (e instanceof Unparsable || e instanceof Refusal) return { kind, reason: e.message };
    throw e;
  }
}

/**
 * Whether a line mentions git with commit or push, in any case, ignoring quotes, backslashes and
 * backticks: how the hook and the guard read a PowerShell line, which they do not parse.
 * @param {string} command
 */
export function mentionsGitWrite(command) {
  const text = command.replace(/["'\\`]/g, '');
  return mentions(text, { subcommand: 'commit' }) || mentions(text, { subcommand: 'push' });
}

/** Whether a text contains "git" and the rule's subcommand, in any case. @param {string} text @param {{ subcommand: string }} rule */
const mentions = (text, { subcommand }) => /git/i.test(text) && text.toLowerCase().includes(subcommand);

/**
 * @template T
 * @typedef {{ rule: GitRule<T>, cwd: string, earlier: string | null, exported: string | null, items: T[] }} Walk
 *   exported: a variable that points git at another repo, exported earlier in the line
 */

/**
 * The items of the calls the line makes, following cd from command to command; each once.
 * @template T
 * @param {Word[][]} commands @param {GitRule<T>} rule
 * @returns {T[]}
 */
function gatedItems(commands, rule) {
  /** @type {Walk<T>} */
  const walk = { rule, cwd: '.', earlier: null, exported: null, items: [] };
  for (const words of commands) {
    for (const word of words) refuseGateInSubstitution(word, rule);
    const { assigned, rest } = withoutPrefixes(words, rule);
    if (rest.length > 0) visit(walk, assigned, rest);
  }
  const unique = new Map(walk.items.map((item) => [JSON.stringify(item), item]));
  return [...unique.values()];
}

/**
 * A word whose command substitution runs the subcommand is one this module does not follow.
 * @template T
 * @param {Word} word @param {GitRule<T>} rule
 */
function refuseGateInSubstitution(word, rule) {
  if (word.substitutions.some((inner) => recogniseGitLine(inner, rule).kind !== 'none')) {
    throw new Unparsable(`git run inside a command substitution: ${word.raw}`);
  }
}

/**
 * @template T
 * @param {Walk<T>} walk @param {string[]} assigned @param {Word[]} words
 */
function visit(walk, assigned, words) {
  const name = commandName(words[0]);
  if (Object.hasOwn(VISITORS, name)) VISITORS[name]({ walk, assigned, name, words });
  else if (RUNNERS.has(name)) refuseToFollow(name, words, walk.rule);
}

/** @param {{ name: string }} v */
const unfollowedDirectoryChange = ({ name }) => {
  throw new Unparsable(`a directory change by ${name}`);
};

/**
 * What each command this module follows does to the walk.
 * @type {Record<string, (v: { walk: Walk<unknown>, assigned: string[], name: string, words: Word[] }) => void>}
 */
const VISITORS = {
  cd: ({ walk, words }) => {
    walk.cwd = changeDirectory(walk.cwd, words.slice(1));
  },
  export: ({ walk, words }) => {
    walk.exported ??= words.slice(1).map((w) => /^[A-Za-z_][A-Za-z0-9_]*/.exec(w.text)?.[0] ?? '').find((name) => OTHER_REPO_VARIABLES.has(name)) ?? null;
  },
  pushd: unfollowedDirectoryChange,
  popd: unfollowedDirectoryChange,
  git: ({ walk, assigned, words }) => visitGit(walk, readGitCall(walk.cwd, assigned, words.slice(1))),
};

/**
 * Drop leading variable assignments, reserved words and transparent commands (with env's own
 * assignments). A transparent command given options is one this module does not follow.
 * @template T
 * @param {Word[]} words @param {GitRule<T>} rule
 * @returns {{ assigned: string[], rest: Word[] }}
 */
function withoutPrefixes(words, rule) {
  /** @type {string[]} */
  const assigned = [];
  let i = 0;
  for (; i < words.length && isPrefix(words[i].text); i += 1) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words[i].text);
    if (assignment) assigned.push(assignment[1]);
    else if (words[i + 1]?.text.startsWith('-') && TRANSPARENT.has(words[i].text)) refuseToFollow(`${words[i].text} with options`, words, rule);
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
export function literal(word) {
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
 * A runner whose arguments mention git and the subcommand runs a call this module cannot follow.
 * @template T
 * @param {string} name @param {Word[]} words @param {GitRule<T>} rule
 */
function refuseToFollow(name, words, rule) {
  if (mentions(words.map((w) => w.text).join(' '), rule)) throw new Unparsable(`git run through ${name}`);
}

/**
 * The gated subcommand adds its item, once checked; any other subcommand the rule does not keep
 * changes what the gate would check.
 * @template T
 * @param {Walk<T>} walk @param {GitCall} call
 */
function visitGit(walk, call) {
  const { rule } = walk;
  const subcommand = call.subcommand && literal(call.subcommand);
  if (subcommand === rule.subcommand) {
    const item = checkedItem(walk, call);
    if (item !== null) walk.items.push(item);
  } else if (subcommand && !rule.keeps.has(subcommand)) walk.earlier ??= subcommand;
}

/**
 * The rule's item for a call, once the call is known to act in a repo the hook can name, on what the gate sees now.
 * @template T
 * @param {Walk<T>} walk @param {GitCall} call
 */
function checkedItem({ rule, earlier, exported }, call) {
  const otherRepo = call.otherRepo ?? exported;
  if (otherRepo) {
    throw new Refusal(`${otherRepo} points git at another repo, work tree or index, so the hook cannot tell what is ${rule.what}. Run \`git ${rule.subcommand}\` without it.`);
  }
  if (earlier) throw new Refusal(rule.changedFirst(earlier));
  return rule.read(call);
}

/** git's own options: those that take the next word as their value, and those that take none. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);
const GIT_FLAGS = new Set([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice', '--no-lazy-fetch',
]);
const GIT_OTHER_REPO = new Set(['--git-dir', '--work-tree']);

/**
 * A git call's directory (after -C), whether it names another repo, its subcommand and arguments.
 * @param {string} cwd @param {string[]} assigned the variables set before git @param {Word[]} words the words after git
 * @returns {GitCall}
 */
function readGitCall(cwd, assigned, words) {
  /** @type {GitCall} */
  const call = { dir: cwd, otherRepo: assigned.find((name) => OTHER_REPO_VARIABLES.has(name)) ?? null, config: [], subcommand: undefined, args: [] };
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
  if (GIT_OTHER_REPO.has(name)) call.otherRepo ??= name;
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
  if (name === '-c') readConfigValue(call, value);
}

/**
 * A -c key=value: its key is recorded; an alias.* defines a subcommand this module cannot read.
 * @param {GitCall} call @param {Word | undefined} value
 */
function readConfigValue(call, value) {
  const key = (value?.text ?? '').split('=')[0].toLowerCase();
  if (key.startsWith('alias.')) throw new Unparsable(`a git alias defined on the command line: ${value?.text}`);
  call.config.push(key);
}

/** @param {Word | undefined} value */
function directoryValue(value) {
  if (!value) throw new Unparsable('git -C without a directory');
  return literal(value);
}

/** A long option's name and its value after `=`, if any. @param {string} text @returns {[string, string | undefined]} */
export function splitOption(text) {
  const eq = text.indexOf('=');
  return text.startsWith('--') && eq > 0 ? [text.slice(0, eq), text.slice(eq + 1)] : [text, undefined];
}

/**
 * The long option git takes a name for: itself, or the first of `options` it abbreviates (git
 * accepts a unique prefix). List the options that refuse first, so an ambiguous prefix refuses.
 * @param {string} name @param {string[]} options
 */
export function fullLongOption(name, options) {
  if (options.includes(name)) return name;
  return options.find((option) => option.startsWith(name)) ?? name;
}

/**
 * `dir` taken from `base`, as a shell would: an absolute dir (/…, \…, C:…, ~…) replaces it.
 * @param {string} base @param {string} dir
 */
function joinDir(base, dir) {
  if (base === '.' || /^(?:[/\\~]|[A-Za-z]:)/.test(dir)) return dir;
  return `${base}/${dir}`;
}
