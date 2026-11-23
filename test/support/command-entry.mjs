import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

/** The plugin's command entry, as the skills call it. */
export const ENTRY = resolve('runner/commands.mjs');

/**
 * Run the command entry the way a skill's shell line does: from the repo, with argv.
 * @param {string} cwd @param {string[]} args
 */
export function entry(cwd, args) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
