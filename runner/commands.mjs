#!/usr/bin/env node
// The plugin's slash commands call this, never cli.mjs directly:
//
//   node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" <check|mutate|audit|audit-after> [args...]
//
// It runs from the repo Claude is working in (the skill's shell starts there), maps the command to
// the runner's arguments, and runs the runner. Both commands are report-only until the switch-on,
// so they exit 0 and their output carries the verdict. A usage error is the runner's message with
// the slash command's usage, not the runner's: the user types the command, not the runner's flags.
// An argument that would change what the command is (another mode, another repo) is refused. An
// unknown command exits 2. audit and audit-after are the runner's part of the audit (audit.mjs).

import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { auditAfter, runAudit } from './audit.mjs';
import { main } from './cli.mjs';
import { errorMessage } from './exec.mjs';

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

/**
 * The audit's commands, which run more than the runner's gates.
 * @type {Record<string, (args: string[], log: (line: string) => void) => number | Promise<number>>}
 */
const AUDIT = {
  audit: (args, log) => runAudit(args, { log, entry: fileURLToPath(import.meta.url) }),
  'audit-after': (args, log) => auditAfter(args, { log }),
};

/** @param {string} command @returns {Command} */
function lookup(command) {
  const found = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!found) throw new Error(`unknown command: ${command}; commands are ${[...Object.keys(COMMANDS), ...Object.keys(AUDIT)].join(', ')}`);
  return found;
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
  if (Object.hasOwn(AUDIT, command)) return AUDIT[command](args, log);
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
