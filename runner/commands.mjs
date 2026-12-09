#!/usr/bin/env node
// The plugin's slash commands call this, never cli.mjs directly:
//
//   node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" <check|mutate|audit|audit-after|init|doctor> [args...]
//
// It runs from the repo Claude is working in (the skill's shell starts there), maps the command to
// the runner's arguments, and runs the runner. Both commands are report-only until the switch-on,
// so they exit 0 and their output carries the verdict. A usage error is the runner's message with
// the slash command's usage, not the runner's: the user types the command, not the runner's flags.
// An argument that would change what the command is (another mode, another repo) is refused. An
// unknown command exits 2. audit and audit-after are the runner's part of the audit (audit.mjs).
// init does not run the runner: it previews the repo's set-up, or with --apply <id> writes what
// that preview showed; --ref <sha> pins the plugin's marketplace to a commit in place of its tag.
// doctor is the runner's doctor on this repo; like the others it exits 0, its output the verdict.

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { auditAfter, runAudit } from './audit.mjs';
import { main } from './cli.mjs';
import { errorMessage } from './exec.mjs';
import { git } from './git.mjs';
import { init } from './init/init.mjs';
import { COMMIT_SHA } from './init/plugin-wiring.mjs';

/**
 * A slash command: its fixed runner arguments, which the user's arguments follow; the flags the
 * user may not pass and the refusal they get; and its usage.
 * @typedef {{ argv: string[], fixedFlags: string[], refusal: string, usage: string }} Command
 */

/** @type {Record<string, Command>} */
const COMMANDS = {
  // Everything the push hook runs, on the manual scope.
  check: {
    argv: ['--mode', 'manual', '--report-only'],
    fixedFlags: ['--mode', '--repo'],
    refusal: 'check runs in this repo on the push checks; it takes no --mode or --repo',
    usage: 'usage: /quality-gates:check [--base <ref>] [--only <check,...>] [--require <check,...>]',
  },
  // No argument, one path, or --all; the runner rejects anything else as a usage error.
  mutate: {
    argv: ['mutate', '--report-only'],
    fixedFlags: ['--repo'],
    refusal: 'mutate runs in this repo; it takes no --repo',
    usage: 'usage: /quality-gates:mutate [path | --all]',
  },
};

const INIT_USAGE = 'usage: /quality-gates:init [--ref <commit sha>] [--apply <id>]';
const DOCTOR_USAGE = 'usage: /quality-gates:doctor';
/** init's flags, each with the value it needs. */
const INIT_FLAGS = /** @type {Record<string, string>} */ ({ '--apply': 'the id the preview printed', '--ref': 'a full commit SHA' });

/**
 * The commands that are not a runner run with fixed arguments: the audit's, which run more than
 * the runner's gates, and init.
 * @type {Record<string, (args: string[], log: (line: string) => void) => number | Promise<number>>}
 */
const OWN_COMMANDS = {
  audit: (args, log) => runAudit(args, { log, entry: fileURLToPath(import.meta.url) }),
  'audit-after': (args, log) => auditAfter(args, { log }),
  init: (args, log) => runInit(args, log),
  doctor: async (args, log) => {
    if (args.length) log(`doctor takes no arguments\n${DOCTOR_USAGE}`);
    else await main(['doctor'], { log, usage: DOCTOR_USAGE });
    return 0;
  },
};

/** @param {string} command @returns {Command} */
function lookup(command) {
  const found = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (Object.hasOwn(OWN_COMMANDS, command)) throw new Error(`${command} is not a runner command`);
  if (!found) throw new Error(`unknown command: ${command}; commands are ${[...Object.keys(COMMANDS), ...Object.keys(OWN_COMMANDS)].join(', ')}`);
  return found;
}

/**
 * What init's arguments ask for: a preview, or applying the preview with an id; either with the
 * marketplace pinned to a commit SHA in place of the plugin's tag.
 * @param {string[]} args @returns {{ apply?: string, ref?: string } | { usage: string }}
 */
function initRequest(args) {
  /** @type {Record<string, string>} */
  const request = {};
  for (let at = 0; at < args.length; at += 2) {
    const [flag, value] = [args[at], args[at + 1]];
    if (!Object.hasOwn(INIT_FLAGS, flag)) return { usage: `unexpected argument: ${flag}` };
    if (value === undefined) return { usage: `${flag} needs ${INIT_FLAGS[flag]}` };
    if (Object.hasOwn(request, flag.slice(2))) return { usage: `${flag} is given twice` };
    request[flag.slice(2)] = value;
  }
  const { ref } = request;
  if (ref !== undefined && !COMMIT_SHA.test(ref)) return { usage: `--ref takes a full 40-character commit SHA, not ${ref}; the plugin's own tag is the default` };
  return request;
}

/**
 * init in the repo holding the working directory. Like the other commands it exits 0: the
 * output says what happened.
 * @param {string[]} args @param {(line: string) => void} log
 */
async function runInit(args, log) {
  const request = initRequest(args);
  if ('usage' in request) {
    log(`${request.usage}\n${INIT_USAGE}`);
    return 0;
  }
  const top = git(process.cwd(), ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top.ok) {
    log(`init runs in a git repo; ${process.cwd()} is in none\n${INIT_USAGE}`);
    return 0;
  }
  await init({ repoRoot: resolve(top.stdout.trim()), apply: request.apply, ref: request.ref, env: process.env, now: () => new Date(), log });
  return 0;
}

/**
 * The runner arguments for a slash command and the arguments the user gave it.
 * @param {string} command @param {string[]} args
 * @returns {string[]}
 */
export function runnerArgv(command, args) {
  return [...lookup(command).argv, ...args];
}

/**
 * Run a slash command through the runner, logging what it logs, with the command's usage.
 * @param {string} command @param {string[]} args @param {(line: string) => void} log
 * @returns {Promise<number>} exit code
 */
export async function runCommand(command, args, log) {
  if (Object.hasOwn(OWN_COMMANDS, command)) return OWN_COMMANDS[command](args, log);
  const { fixedFlags, refusal, usage } = lookup(command);
  if (args.some((arg) => fixedFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    log(`${refusal}\n${usage}`);
    return 0;
  }
  return main(runnerArgv(command, args), { log, usage });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command = '', ...args] = process.argv.slice(2);
  try {
    process.exitCode = await runCommand(command, args, (line) => console.log(line));
  } catch (e) {
    console.error(errorMessage(e));
    process.exitCode = 2;
  }
}
