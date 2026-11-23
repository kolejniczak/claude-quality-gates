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
  keeps: new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'describe', 'blame', 'grep', 'shortlog', 'reflog', 'fetch', 'tag', 'push']),
  what: 'pushed',
  changedFirst: (earlier) =>
    `\`git ${earlier}\` runs before \`git push\` in this command, so the gate would check commits that are not the ones pushed. Run \`git ${earlier}\` on its own first, then \`git push\`.`,
  read: (call) => {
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

/** git push's options that take a value: short (the rest of the word or the next word) and long (`=` or the next word). */
const PUSH_SHORT_VALUES = 'o';
const PUSH_LONG_VALUES = ['--push-option', '--repo', '--receive-pack', '--exec'];
/** git push's short and long options that take no value, or one only after `=`. */
const PUSH_SHORT_FLAGS = 'ufqv46';
const PUSH_LONG_FLAGS = [
  '--set-upstream', '--force', '--force-with-lease', '--force-if-includes', '--tags', '--follow-tags', '--no-follow-tags', '--atomic',
  '--no-atomic', '--porcelain', '--quiet', '--verbose', '--progress', '--no-progress', '--verify', '--no-verify', '--thin', '--no-thin',
  '--signed', '--no-signed', '--recurse-submodules', '--no-recurse-submodules', '--no-force-with-lease', '--ipv4', '--ipv6', '--prune',
];
/** git push's options that send no commits: a dry run, a deletion. */
const PUSH_SHORT_NOTHING = 'nd';
const PUSH_LONG_NOTHING = ['--dry-run', '--delete'];
/** git push's options that push more than HEAD. */
const PUSH_LONG_MORE = ['--all', '--branches', '--mirror'];
/** The long options this module knows, those that refuse first and then those that send nothing. */
const PUSH_LONG = [...PUSH_LONG_MORE, ...PUSH_LONG_NOTHING, ...PUSH_LONG_VALUES, ...PUSH_LONG_FLAGS];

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
  while (i < args.length) {
    const word = args[i];
    if (word.text === '--') {
      read.positionals.push(...args.slice(i + 1));
      return read;
    }
    if (!/^-./.test(word.text)) {
      read.positionals.push(word);
      i += 1;
    } else i = word.text.startsWith('--') ? readLongPushOption(read, args, i) : readShortPushOptions(read, args, i);
  }
  return read;
}

/**
 * @param {PushArgs} read @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the option
 */
function readLongPushOption(read, args, i) {
  const [given, attached] = splitOption(args[i].text);
  const name = fullLongOption(given, PUSH_LONG);
  if (PUSH_LONG_MORE.includes(name)) throw pushesMore(name);
  if (PUSH_LONG_NOTHING.includes(name)) read.sendsNothing = true;
  if (PUSH_LONG_VALUES.includes(name)) return attached === undefined ? i + 2 : i + 1;
  if (PUSH_LONG_FLAGS.includes(name) || PUSH_LONG_NOTHING.includes(name)) return i + 1;
  throw new Unparsable(`an unknown git push option: ${args[i].text}`);
}

/**
 * A cluster of short options, like -uf; a value-taking one takes the rest of the word or the next word.
 * @param {PushArgs} read @param {Word[]} args @param {number} i
 * @returns {number} the index of the word after the cluster
 */
function readShortPushOptions(read, args, i) {
  const letters = args[i].text.slice(1);
  for (let k = 0; k < letters.length; k += 1) {
    if (PUSH_SHORT_VALUES.includes(letters[k])) return k === letters.length - 1 ? i + 2 : i + 1;
    if (PUSH_SHORT_NOTHING.includes(letters[k])) read.sendsNothing = true;
    else if (!PUSH_SHORT_FLAGS.includes(letters[k])) throw new Unparsable(`an unknown git push option: ${args[i].text}`);
  }
  return i + 1;
}

/**
 * The source of each refspec: the part before `:`, without a leading `+`; `tag <name>` is that
 * tag. A refspec with no source deletes a remote ref and sends nothing.
 * @param {string[]} refspecs
 */
function refspecSources(refspecs) {
  /** @type {string[]} */
  const sources = [];
  for (let i = 0; i < refspecs.length; i += 1) {
    if (refspecs[i] === 'tag' && i + 1 < refspecs.length) {
      i += 1;
      sources.push(`refs/tags/${refspecs[i]}`);
      continue;
    }
    if (refspecs[i].includes('*')) throw pushesMore(refspecs[i]);
    const source = refspecs[i].replace(/^\+/, '').split(':')[0];
    if (source !== '') sources.push(source);
  }
  return sources;
}

/** @param {string} what */
const pushesMore = (what) =>
  new Refusal(
    `\`git push ${what}\` pushes more than HEAD, so the gate cannot check what is pushed: it checks the commits HEAD adds. Push one branch at a time, from its checkout.`,
  );
