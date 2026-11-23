// Tells whether a Bash command line makes a git push, from which directories and of what, for the
// push hook. The answer is one of:
//   none    no git push that sends commits: the hook lets it through without running anything
//   gate    git push runs in each push's `dir` (as written: relative to the hook's working
//           directory, or absolute) and sends `sources`, the local refs it pushes (HEAD when it
//           names none)
//   refuse  a push the gate cannot check; `reason` says why and what to do instead
//   unsure  the line mentions git and push but cannot be read reliably; the hook gates the
//           working directory anyway
// git-line.mjs walks the line; this module says what a push may follow and what it sends.

import { Refusal, fullLongOption, literal, recogniseGitLine, splitOption } from './git-line.mjs';
import { Unparsable } from './shell-words.mjs';

/**
 * @typedef {import('./shell-words.mjs').Word} Word
 * @typedef {{ dir: string, sources: string[] }} Push
 * @typedef {{ kind: 'none' } | { kind: 'gate', pushes: Push[] } | { kind: 'refuse', reason: string } | { kind: 'unsure', reason: string }} PushRequest
 */

/** @type {import('./git-line.mjs').GitRule<Push>} */
const PUSH = {
  subcommand: 'push',
  keeps: new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'describe', 'blame', 'grep', 'shortlog', 'reflog', 'push']),
  what: 'pushed',
  changedFirst: (earlier) =>
    `\`git ${earlier}\` runs before \`git push\` in this command, so the gate would check commits that are not the ones pushed. Run \`git ${earlier}\` on its own first, then \`git push\`.`,
  read: (call) => {
    refusePushConfig(call.config);
    const sources = pushedSources(call.args);
    return sources && { dir: call.dir, sources };
  },
};

/**
 * @param {string} command a Bash command line
 * @returns {PushRequest}
 */
export function recognisePush(command) {
  const request = recogniseGitLine(command, PUSH);
  return request.kind === 'gate' ? { kind: 'gate', pushes: request.items } : request;
}

/**
 * What a git push option does to the reading: it takes a value (the rest of the word, after `=`,
 * or the next word), is a flag (with a value only after `=`), sends no commits (a dry run, a
 * deletion), or pushes more than HEAD.
 * @typedef {'value' | 'flag' | 'nothing' | 'more'} OptionKind
 */

/** @param {string[]} names @param {OptionKind} kind @returns {Record<string, OptionKind>} */
const kinds = (names, kind) => Object.fromEntries(names.map((name) => [name, kind]));

/** @type {Record<string, OptionKind>} */
const SHORT_KINDS = { ...kinds(['o'], 'value'), ...kinds(['u', 'f', 'q', 'v', '4', '6'], 'flag'), ...kinds(['n', 'd'], 'nothing') };
/** The long options, in the order an abbreviation is matched: those that refuse first, then those that send nothing. */
const LONG_KINDS = {
  ...kinds(['--all', '--branches', '--mirror', '--tags'], 'more'),
  ...kinds(['--dry-run', '--delete'], 'nothing'),
  ...kinds(['--push-option', '--repo', '--receive-pack', '--exec'], 'value'),
  ...kinds(
    [
      '--set-upstream', '--force', '--force-with-lease', '--force-if-includes', '--follow-tags', '--no-follow-tags', '--atomic',
      '--no-atomic', '--porcelain', '--quiet', '--verbose', '--progress', '--no-progress', '--verify', '--no-verify', '--thin', '--no-thin',
      '--signed', '--no-signed', '--recurse-submodules', '--no-recurse-submodules', '--no-force-with-lease', '--ipv4', '--ipv6', '--prune',
    ],
    'flag',
  ),
};
const LONG_NAMES = Object.keys(LONG_KINDS);

/**
 * The local refs a push sends: the source of each refspec after the remote, or HEAD when it names
 * none. Null when it sends no commits: a dry run, a deletion, or refspecs that each delete.
 * @param {Word[]} args the words after `push`
 * @returns {string[] | null}
 */
function pushedSources(args) {
  const read = readPushOptions(args);
  if (read.sendsNothing) return null;
  const refspecs = read.positionals.map(literal).slice(1);
  const sources = refspecSources(refspecs);
  if (refspecs.length === 0) return ['HEAD'];
  return sources.length > 0 ? sources : null;
}

/**
 * A push's options and positional words (the remote, then refspecs).
 * @typedef {{ positionals: Word[], sendsNothing: boolean }} PushArgs
 */

/**
 * @param {Word[]} args
 * @returns {PushArgs}
 */
function readPushOptions(args) {
  /** @type {PushArgs} */
  const read = { positionals: [], sendsNothing: false };
  let i = 0;
  while (i < args.length && args[i].text !== '--') i = readPushWord(read, args, i);
  read.positionals.push(...args.slice(i + 1));
  return read;
}

/**
 * Read the word at args[i]: a positional, or an option and its value.
 * @param {PushArgs} read @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after it
 */
function readPushWord(read, args, i) {
  const { text } = args[i];
  if (!/^-./.test(text)) {
    read.positionals.push(args[i]);
    return i + 1;
  }
  return text.startsWith('--') ? readLongPushOption(read, args, i) : readShortPushOptions(read, args, i);
}

/**
 * @param {PushArgs} read @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the option
 */
function readLongPushOption(read, args, i) {
  const [given, attached] = splitOption(args[i].text);
  const name = fullLongOption(given, LONG_NAMES);
  const kind = optionKind(LONG_KINDS, name, args[i]);
  if (kind === 'more') throw pushesMore(name);
  if (pushesSubmodules(name, attached)) throw pushesMore(`${name}=${attached}`);
  return takesValue(read, kind) && attached === undefined ? i + 2 : i + 1;
}

/**
 * A cluster of short options, like -uf; a value-taking one takes the rest of the word or the next word.
 * @param {PushArgs} read @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the cluster
 */
function readShortPushOptions(read, args, i) {
  const letters = args[i].text.slice(1);
  for (let k = 0; k < letters.length; k += 1) {
    if (takesValue(read, optionKind(SHORT_KINDS, letters[k], args[i]))) return k === letters.length - 1 ? i + 2 : i + 1;
  }
  return i + 1;
}

/**
 * The kind of a known option; an unknown one cannot be read.
 * @param {Record<string, OptionKind>} table @param {string} name @param {Word} word the word it is in
 */
function optionKind(table, name, word) {
  if (!Object.hasOwn(table, name)) throw new Unparsable(`an unknown git push option: ${word.text}`);
  return table[name];
}

/**
 * Record what an option of this kind does; whether it takes a value.
 * @param {PushArgs} read @param {OptionKind} kind
 */
function takesValue(read, kind) {
  read.sendsNothing ||= kind === 'nothing';
  return kind === 'value';
}

/**
 * The source of each refspec; `tag <name>` is that tag.
 * @param {string[]} refspecs
 */
function refspecSources(refspecs) {
  /** @type {string[]} */
  const sources = [];
  for (let i = 0; i < refspecs.length; i += 1) {
    const tag = refspecs[i] === 'tag' && i + 1 < refspecs.length;
    if (tag) i += 1;
    sources.push(...(tag ? [`refs/tags/${refspecs[i]}`] : refspecSource(refspecs[i])));
  }
  return sources;
}

/**
 * A refspec's source: the part before `:`, without a leading `+`. A refspec with no source deletes
 * a remote ref and sends nothing; a pattern pushes every ref it matches.
 * @param {string} refspec
 * @returns {string[]}
 */
function refspecSource(refspec) {
  if (refspec.includes('*')) throw pushesMore(refspec);
  const source = refspec.replace(/^\+/, '').split(':')[0];
  return source === '' ? [] : [source];
}

/** Config keys that change what a push sends: push.default, and a remote's push refspecs and mirror flag. */
const PUSH_CONFIG = /^(?:push\.default|remote\..+\.(?:push|mirror))$/;

/**
 * Refuse a push whose -c settings change what it sends.
 * @param {string[]} keys the keys set with -c, in lower case
 */
export function refusePushConfig(keys) {
  const key = keys.find((k) => PUSH_CONFIG.test(k));
  if (key) {
    throw new Refusal(`\`-c ${key}\` changes what \`git push\` sends, so the gate cannot check what is pushed. Run \`git push\` without it.`);
  }
}

/** Whether --recurse-submodules with this value pushes submodule commits. @param {string} name @param {string | undefined} value */
const pushesSubmodules = (name, value) => name === '--recurse-submodules' && (value === 'on-demand' || value === 'only');

/** @param {string} what */
const pushesMore = (what) =>
  new Refusal(
    `\`git push ${what}\` pushes more than HEAD, so the gate cannot check what is pushed: it checks the commits HEAD adds. Push one branch at a time, from its checkout.`,
  );
