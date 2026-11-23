#!/usr/bin/env node
// The plugin's slash commands call this, never cli.mjs directly:
//
//   node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" <check|mutate> [args...]
//
// It runs from the repo Claude is working in (the skill's shell starts there), maps the command to
// the runner's arguments, and runs the runner. Both commands are report-only until the switch-on,
// so they exit 0 and their output carries the verdict. An unknown command exits 2.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './cli.mjs';

/** Each command's fixed runner arguments; the user's arguments follow them. @type {Record<string, string[]>} */
const COMMANDS = {
  // Everything the push hook runs, on the manual scope.
  check: ['--mode', 'manual', '--report-only'],
  // No argument, one path, or --all; the runner rejects anything else as a usage error.
  mutate: ['mutate', '--report-only'],
};

/**
 * The runner arguments for a slash command and the arguments the user gave it.
 * @param {string} command @param {string[]} args
 * @returns {string[]}
 */
export function runnerArgv(command, args) {
  const fixed = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!fixed) throw new Error(`unknown command: ${command}; commands are ${Object.keys(COMMANDS).join(', ')}`);
  return [...fixed, ...args];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command = '', ...args] = process.argv.slice(2);
  try {
    process.exitCode = await main(runnerArgv(command, args));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
