import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * Global tools the plugin pins, with how to install the pinned version. The runner never
 * installs anything.
 */
export const PINNED = /** @type {const} */ ({
  gitleaks: {
    version: '8.30.1',
    versionArgs: ['version'],
    install: 'go install github.com/zricethezav/gitleaks/v8@v8.30.1  (or the v8.30.1 release binary: https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)',
  },
  'osv-scanner': {
    version: '2.7.1',
    versionArgs: ['--version'],
    install: 'go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1  (or the v2.7.1 release binary: https://github.com/google/osv-scanner/releases/tag/v2.7.1)',
  },
  cs: {
    version: '1.0.58',
    versionArgs: ['version'],
    install: 'the CodeScene CLI 1.0.58: PowerShell install-cs-tool.ps1 1.0.58 from https://downloads.codescene.io/enterprise/cli/install-cs-tool.ps1 (https://codescene.io/docs/cli/index.html)',
  },
  semgrep: {
    version: '1.185.0',
    versionArgs: ['--version'],
    install: 'pipx install semgrep==1.185.0 (Windows: Python 3.10+, and set PYTHONUTF8=1); Docker image semgrep/semgrep:1.185.0 as a fallback',
  },
  jscpd: { version: '5.4.2', versionArgs: ['--version'], install: 'Node with npx and network access (the runner starts npx --yes jscpd@5.4.2)' },
});

export class ToolMissingError extends Error {
  /** @param {string} tool @param {string} install @param {string} [where] where it was looked for */
  constructor(tool, install, where = 'not found on PATH') {
    super(`${tool} is not installed (${where}). Install: ${install}`);
    this.tool = tool;
  }
}

/**
 * Locate an executable on PATH (with PATHEXT on Windows).
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function findOnPath(name, env = process.env) {
  if (isAbsolute(name)) return isFile(name) ? name : null;
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase());
      if (isFile(candidate) && (process.platform !== 'win32' || ext !== '')) return candidate;
    }
  }
  return null;
}

/** @param {string} p */
function isFile(p) {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * @typedef {{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, commandLine: string }} ToolRun
 */

/**
 * Run a command with a timeout. A timeout kills the whole process tree.
 * @param {string[]} command executable (resolved) and its leading arguments
 * @param {string[]} args
 * @param {{ cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<ToolRun>}
 */
export function runTool(command, args, options) {
  const [exe, ...lead] = command;
  const all = [...lead, ...args];
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
  const commandLine = [exe, ...all].map(quote).join(' ');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = viaShell
      ? spawn(commandLine, { cwd: options.cwd, env: options.env, shell: true, windowsHide: true })
      : spawn(exe, all, { cwd: options.cwd, env: options.env, windowsHide: true, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, options.timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - started, commandLine });
    });
  });
}

/** @param {number | undefined} pid */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** @param {string} arg */
function quote(arg) {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '\\"')}"`;
}

/**
 * First x.y.z in a tool's version output.
 * @param {string} text
 */
export function parseVersion(text) {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null;
}

/**
 * The last lines of a tool's output, for an error message.
 * @param {string} text
 */
export const tail = (text) => text.trim().split(/\r?\n/).slice(-15).join('\n').slice(-2000);
