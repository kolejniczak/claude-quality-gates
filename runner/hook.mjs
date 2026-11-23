#!/usr/bin/env node
// The plugin's PreToolUse hook on Bash calls this (hooks/hooks.json):
//
//   node ${CLAUDE_PLUGIN_ROOT}/runner/hook.mjs      with Claude Code's hook JSON on stdin
//
// A command that makes no git commit passes straight through: exit 0, no output, nothing run.
// A commit runs the runner's commit checks on the index of each repo it commits in. A pass exits 0
// and shows the run (scope included) as a systemMessage; a block exits 2 with the reason on
// stderr, which Claude Code gives Claude. It fails closed: unreadable hook input, a commit outside
// a git repo, a refused commit, and a runner error or crash all exit 2 with the cause. (Claude Code
// lets the command through on any other exit, so nothing here may exit otherwise; the hook's
// `onFailure: block` covers a crash before this code runs, and a timeout.)

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './cli.mjs';
import { recogniseCommit } from './commit-command.mjs';
import { errorMessage } from './exec.mjs';
import { git } from './git.mjs';
import { isObject, parseJson } from './json.mjs';

/** What the hook does: exit code, stdout and stderr. @typedef {{ code: 0 | 2, stdout: string, stderr: string }} HookResult */

/** @param {string} reason @returns {HookResult} */
const block = (reason) => ({ code: 2, stdout: '', stderr: `${reason}\n` });

/**
 * The hook's answer to one hook input.
 * @param {string} stdin Claude Code's hook JSON
 * @returns {Promise<HookResult>}
 */
export async function runHook(stdin) {
  const input = readInput(stdin);
  if ('problem' in input) return block(`quality-gates cannot read the hook input, so it blocks: ${input.problem}.`);
  const request = recogniseCommit(input.command);
  if (request.kind === 'none') return { code: 0, stdout: '', stderr: '' };
  if (request.kind === 'refuse') return block(`quality-gates refused this commit: ${request.reason}`);
  const dirs = request.kind === 'gate' ? request.dirs : ['.'];
  const notice = request.kind === 'unsure' ? [`quality-gates cannot read this command reliably (${request.reason}), so it gates the working directory.`] : [];
  return gate(dirs.map((dir) => toPath(input.cwd, dir)), notice);
}

/**
 * The command and working directory in a PreToolUse hook input for Bash, or why there are none.
 * @param {string} stdin
 * @returns {{ command: string, cwd: string } | { problem: string }}
 */
function readInput(stdin) {
  let raw;
  try {
    raw = parseJson(stdin);
  } catch {
    return { problem: 'it is not JSON' };
  }
  if (!isObject(raw)) return { problem: 'it is not an object' };
  if (raw.hook_event_name !== 'PreToolUse') return { problem: 'hook_event_name is not PreToolUse' };
  if (raw.tool_name !== 'Bash') return { problem: 'tool_name is not Bash' };
  const command = isObject(raw.tool_input) ? raw.tool_input.command : undefined;
  if (typeof command !== 'string') return { problem: 'tool_input.command is not a string' };
  if (typeof raw.cwd !== 'string') return { problem: 'cwd is not a string' };
  return { command, cwd: raw.cwd };
}

/**
 * A directory as the command wrote it, as a path: ~ is the home folder, and on Windows a Git Bash
 * path (/c/…) is the drive path (C:/…).
 * @param {string} cwd @param {string} dir
 */
function toPath(cwd, dir) {
  const home = dir.replace(/^~(?=[/\\]|$)/, homedir());
  const drive = process.platform === 'win32' ? home.replace(/^\/([A-Za-z])(?=\/|$)/, (/** @type {string} */ _, /** @type {string} */ d) => `${d.toUpperCase()}:`) : home;
  return resolve(cwd, drive);
}

/**
 * Run the commit checks in the repo of each directory; any block blocks the command.
 * @param {string[]} dirs @param {string[]} notice lines shown before the runs
 * @returns {Promise<HookResult>}
 */
async function gate(dirs, notice) {
  const roots = [];
  for (const dir of dirs) {
    const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
    if (!top.ok) return block(`quality-gates blocked this commit: ${dir} is not in a git work tree, so the gate cannot tell which repo it commits in.`);
    roots.push(resolve(top.stdout.trim()));
  }
  const lines = [...notice];
  let blocked = false;
  for (const root of new Set(roots)) {
    const code = await main(['--mode', 'commit', '--repo', root], { log: (line) => lines.push(line) });
    blocked ||= code !== 0;
  }
  if (blocked) return block(['quality-gates blocked this commit.', ...lines].join('\n'));
  return { code: 0, stdout: `${JSON.stringify({ systemMessage: lines.join('\n') })}\n`, stderr: '' };
}

/** Read all of stdin. */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  /** @type {HookResult} */
  let result;
  try {
    result = await runHook(await readStdin());
  } catch (e) {
    result = block(`quality-gates blocked this commit: the hook crashed: ${e instanceof Error ? (e.stack ?? e.message) : errorMessage(e)}`);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
