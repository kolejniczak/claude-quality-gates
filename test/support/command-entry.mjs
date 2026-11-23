import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

/** The plugin's command entry, as the skills call it. */
export const ENTRY = resolve('runner/commands.mjs');

/**
 * Run the command entry the way a skill's shell line does: from the repo, with argv; with `env`
 * in place of this process's environment when given.
 * @param {string} cwd @param {string[]} args @param {NodeJS.ProcessEnv} [env]
 */
export function entry(cwd, args, env) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * A run's output as lines, with each check's duration and the run folder's timestamp blanked.
 * @param {string} output
 */
export const runLines = (output) => output.replace(/\[\d+\.\ds,/g, '[Ns,').replace(/quality-gates\/[\w-]+-manual\//g, 'quality-gates/RUN/').split('\n');
