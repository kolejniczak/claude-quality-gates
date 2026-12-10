// Fake global tools on PATH, for code that finds a tool on PATH itself rather than through the
// config's `tools`.
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * This process's environment with PATH set to `dirs` alone (Windows' `Path` dropped, so there is
 * one PATH).
 * @param {...string} dirs
 */
export function pathEnv(...dirs) {
  const others = Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH');
  return { ...Object.fromEntries(others), PATH: dirs.join(delimiter) };
}

/**
 * pathEnv without CS_ACCESS_TOKEN, whatever this process has: CodeScene is not logged in.
 * @param {...string} dirs
 * @returns {NodeJS.ProcessEnv}
 */
export function tokenlessEnv(...dirs) {
  return Object.fromEntries(Object.entries(pathEnv(...dirs)).filter(([key]) => key !== 'CS_ACCESS_TOKEN'));
}

/**
 * A temp folder holding one launcher per tool, each running a Node script with the tool's body
 * (which sees `args`, `arg(flag)`, `fs` and `path`). The launcher is a .cmd on Windows, a shell
 * script elsewhere.
 * @param {Record<string, string>} tools name -> script body
 * @returns {string} the folder
 */
export function pathTools(tools) {
  const dir = mkdtempSync(join(tmpdir(), 'qg-path-tools-'));
  for (const [name, body] of Object.entries(tools)) {
    const script = join(dir, `${name}.mjs`);
    writeFileSync(
      script,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const args = process.argv.slice(2);',
        '/** @param {string} flag */ const arg = (flag) => args[args.indexOf(flag) + 1];',
        body,
      ].join('\n'),
    );
    if (process.platform === 'win32') {
      writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
    } else {
      writeFileSync(join(dir, name), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
      chmodSync(join(dir, name), 0o755);
    }
  }
  return dir;
}
