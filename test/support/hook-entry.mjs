// Runs the hook for the hook tests, with the parts of the output that change from run to run
// blanked: `hook` calls runHook in this process, so coverage sees it (the push gate's ts-crap
// needs coverage for runner/hook.mjs); `entry` runs the script as Claude Code does, hook JSON on
// stdin from a fresh directory, for the tests of the entry itself.

import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runHook } from '../../runner/hook.mjs';

const ENTRY = resolve('runner/hook.mjs');

/** The hook input for a Bash command. @param {string} command @param {string} cwd */
export const bashInput = (command, cwd) =>
  JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'd' }, tool_use_id: 't' });

/** The hook input for a PowerShell command. @param {string} command @param {string} cwd */
export const powershellInput = (command, cwd) =>
  JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command, description: 'd' }, tool_use_id: 't' });

/** A fresh directory outside any repo. */
export const elsewhere = () => mkdtempSync(join(tmpdir(), 'qg-elsewhere-'));

/**
 * The parts of the hook's output that change from run to run, blanked: durations, run folders,
 * the config hash (the config's own, not what the hook tests test) and stack frames.
 * @param {string} text
 */
const blank = (text) =>
  text
    .replace(/\[\d+\.\ds,/g, '[Ns,')
    .replace(/quality-gates([\\/])\d[\w-]*-(?:commit|push)/g, 'quality-gates$1RUN')
    .replace(/config {2}[0-9a-f]{12}/g, 'config  HASH')
    .replace(/^ {4}at .*\n/gm, '');

/**
 * Run the hook entry: hook JSON on stdin, from a fresh directory.
 * @param {string} stdin
 */
export function entry(stdin) {
  const r = spawnSync(process.execPath, [ENTRY], { cwd: elsewhere(), input: stdin, encoding: 'utf8' });
  return { status: r.status, stdout: blank(r.stdout), stderr: blank(r.stderr) };
}

/**
 * The hook's answer to hook JSON, from runHook in this process, in the shape `entry` gives.
 * @param {string} stdin
 */
export async function hook(stdin) {
  const r = await runHook(stdin);
  return { status: r.code, stdout: blank(r.stdout), stderr: blank(r.stderr) };
}

/** A Windows path as Git Bash writes it (C:\a\b -> /c/a/b); other paths as they are. @param {string} dir */
export function gitBashPath(dir) {
  return process.platform === 'win32' ? dir.replace(/^([A-Za-z]):/, (/** @type {string} */ _, /** @type {string} */ d) => `/${d.toLowerCase()}`).replaceAll('\\', '/') : dir;
}
