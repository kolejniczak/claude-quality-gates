import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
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

/** A tool run that outlived its check's timeout; the runner's exec throws it. */
export class TimeoutError extends Error {}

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
 * @typedef {{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean, survivors: number[], durationMs: number, commandLine: string }} ToolRun
 * survivors: pids of the timed-out process tree still running when the run settled (always empty
 * without a timeout).
 */

/** How long a timed-out run waits for its process to close after the kill before giving up on it. */
export const KILL_GRACE_MS = 3000;

/** How long a killed process may take to exit before it is reported as a survivor. */
export const KILL_SETTLE_MS = 1000;

/** How long taskkill or a process-table listing may take before it counts as failed. */
const TOOL_TIMEOUT_MS = 10000;

/**
 * Run a command with a timeout. A timeout kills the whole process tree, and when the tree kill
 * fails, each process in it one by one. The run settles at the timeout plus at most KILL_GRACE_MS
 * and KILL_SETTLE_MS (plus the time to list the tree) even when a process survives every kill; the
 * processes still running then are reported in `survivors`.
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
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let grace;
    /** @type {number[]} the timed-out process and its descendants */
    let tree = [];
    child.stdout?.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d) => (stderr += d));
    /** @param {number | null} code */
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // A kill lands asynchronously: give the killed processes a moment to exit before reporting them.
      void waitForExit(tree, KILL_SETTLE_MS).then((survivors) => {
        if (survivors.length) stderr += `\n[quality-gates] still running after the kill: pid ${survivors.join(', ')}`;
        resolve({ exitCode: code, stdout, stderr, timedOut, survivors, durationMs: Date.now() - started, commandLine });
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // Listed before the kill: once the root dies, POSIX reparents its descendants out of reach.
      const listed = processTree(child.pid);
      if (!listed) stderr += `\n[quality-gates] could not list the descendants of pid ${child.pid}; they may outlive the kill unreported`;
      tree = listed ?? (child.pid ? [child.pid] : []);
      if (!killTree(child.pid)) {
        stderr += `\n[quality-gates] could not kill the process tree of pid ${child.pid}; killing its ${tree.length} processes one by one`;
        if (child.pid) killPid(child.pid);
      }
      // Also after a tree kill that worked: a descendant that left the POSIX process group survives it.
      for (const pid of tree.slice(1)) killPid(pid);
      grace = setTimeout(() => {
        // The process or a descendant outlived the kill and holds the pipes: stop waiting for it.
        stderr += `\n[quality-gates] pid ${child.pid} did not close ${KILL_GRACE_MS}ms after the kill; abandoned`;
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(null);
      }, KILL_GRACE_MS);
    }, options.timeoutMs);
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      reject(e);
    });
    child.on('close', (code) => finish(code));
  });
}

/**
 * Kill a process and its descendants. On Windows taskkill is called by its full path, so a PATH
 * without System32 cannot make it fail.
 * @param {number | undefined} pid
 * @returns {boolean} whether the kill was delivered (or the process was already gone)
 */
export function killTree(pid) {
  if (!pid) return true;
  if (process.platform === 'win32') {
    const taskkill = join(systemRoot(), 'System32', 'taskkill.exe');
    const r = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: TOOL_TIMEOUT_MS });
    // 128: the process is not found, i.e. it has already exited.
    return !r.error && (r.status === 0 || r.status === 128);
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'ESRCH';
  }
}

/**
 * A process and its descendants, root first, from one snapshot of the process table. On Windows a
 * child must be no older than its parent, so a reused parent pid does not adopt older processes.
 * Null when the table cannot be read.
 * @param {number | undefined} root
 * @returns {number[] | null}
 */
export function processTree(root) {
  if (!root) return [];
  const rows = processTable();
  if (!rows) return null;
  /** @type {Map<number, { ppid: number, created: number }>} */
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const tree = [root];
  for (let i = 0; i < tree.length; i++) {
    const parent = tree[i];
    const parentCreated = byPid.get(parent)?.created ?? 0;
    for (const r of rows) {
      if (r.ppid === parent && r.pid !== parent && r.created >= parentCreated && !tree.includes(r.pid)) tree.push(r.pid);
    }
  }
  return tree;
}

/** @returns {{ pid: number, ppid: number, created: number }[] | null} */
function processTable() {
  const listing =
    process.platform === 'win32'
      ? spawnSync(
          join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }'],
          { windowsHide: true, timeout: TOOL_TIMEOUT_MS, encoding: 'utf8' },
        )
      : spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { timeout: TOOL_TIMEOUT_MS, encoding: 'utf8' });
  if (listing.error || listing.status !== 0) return null;
  return String(listing.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid))
    .map(([pid, ppid, created]) => ({ pid, ppid, created: Number.isFinite(created) ? created : 0 }));
}

/** @param {number} pid */
function killPid(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone, or not ours to kill: isAlive reports it if it is still running.
  }
}

/**
 * The processes among `pids` still running after up to `ms` of waiting for them to exit.
 * @param {number[]} pids
 * @param {number} ms
 * @returns {Promise<number[]>}
 */
export async function waitForExit(pids, ms) {
  const deadline = Date.now() + ms;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    alive = alive.filter(isAlive);
  }
  return alive;
}

/**
 * Whether a process is still running. A killed process stays in the Linux process table as a
 * zombie until its parent reaps it, and signal 0 still reaches it, but it runs nothing.
 * @param {number} pid
 */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
  return !isZombie(pid);
}

/** @param {number} pid */
function isZombie(pid) {
  try {
    return /\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false; // no /proc (Windows, macOS), or the process is gone
  }
}

const systemRoot = () => process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';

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

/**
 * The message of a caught value, which need not be an Error.
 * @param {unknown} e
 */
export const errorMessage = (e) => (e instanceof Error ? e.message : String(e));
