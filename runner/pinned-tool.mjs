// A pinned global tool, found and checked: the configured command or the tool on PATH (or a
// fallback), and the version it reports, which must be the pinned one. The runner resolves every
// pinned tool through it, and doctor reports from it.

import { PINNED } from './pins.mjs';
import { ToolMissingError, ToolVersionError, errorMessage, findOnPath, parseVersion, runTool } from './exec.mjs';

/**
 * @typedef {import('./pins.mjs').PinnedName} PinnedName
 * @typedef {{ tools: import('./config.mjs').Config['tools'], cwd: string, env?: NodeJS.ProcessEnv, fallback?: string[] }} PinnedToolInput
 *   tools: the config's overrides; fallback: the command when the tool is not overridden and not on PATH
 */

/**
 * The command for a pinned tool, after checking its version. A tool that is not there, or does not
 * start, is a ToolMissingError; one at another version a ToolVersionError.
 * @param {PinnedName} name @param {PinnedToolInput} input
 * @returns {Promise<{ command: string[], version: string }>}
 */
export async function resolvePinnedTool(name, { tools, cwd, env = process.env, fallback }) {
  const command = toolCommand(name, tools, env, fallback);
  const run = await versionRun(name, command, cwd, env);
  return { command, version: checkedVersion(name, run) };
}

/**
 * The tool's command with its executable found on PATH: the configured one, else the tool itself, else the fallback.
 * @param {PinnedName} name @param {PinnedToolInput['tools']} tools @param {NodeJS.ProcessEnv} env @param {string[]} [fallback]
 */
function toolCommand(name, tools, env, fallback) {
  const command = tools[name]?.command ?? (findOnPath(name, env) ? [name] : fallback);
  const exe = command && findOnPath(command[0], env);
  if (!command || !exe) throw new ToolMissingError(name, PINNED[name].install);
  return [exe, ...command.slice(1)];
}

/**
 * The tool's version run; a tool that cannot start is missing.
 * @param {PinnedName} name @param {string[]} command @param {string} cwd @param {NodeJS.ProcessEnv} env
 */
async function versionRun(name, command, cwd, env) {
  const pin = PINNED[name];
  try {
    return await runTool(command, [...pin.versionArgs], { cwd, env, timeoutMs: 120_000 });
  } catch (e) {
    throw new ToolMissingError(name, `${pin.install} (${errorMessage(e)})`);
  }
}

/**
 * The version the run printed, when it is the pinned one; otherwise throws.
 * @param {PinnedName} name @param {import('./exec.mjs').ToolRun} run
 */
function checkedVersion(name, run) {
  const pin = PINNED[name];
  const version = parseVersion(`${run.stdout}\n${run.stderr}`);
  if (run.timedOut || version === null) {
    throw new Error(`${name}: cannot read its version from \`${run.commandLine}\` (exit ${run.exitCode}): ${(run.stdout + run.stderr).trim().slice(0, 300)}`);
  }
  if (version !== pin.version) {
    throw new ToolVersionError(`${name} ${version} is installed; the plugin pins ${pin.version}. Install: ${pin.install}`, version);
  }
  return version;
}
