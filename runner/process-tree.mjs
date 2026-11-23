import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** How long taskkill or a process-table listing may take before it counts as failed. */
export const TOOL_TIMEOUT_MS = 10000;

/**
 * One process in the table; `created` is 0 when the listing has no creation time.
 * @typedef {{ pid: number, ppid: number, created: number }} ProcessRow
 */

const systemRoot = () => process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';

/** How long a killed process may take to exit before it is reported as a survivor. */
export const KILL_SETTLE_MS = 1000;

/**
 * What the kill needs from the operating system. `systemOs` is the real one; tests script their own.
 * @typedef {{
 *   table: () => ProcessRow[] | null, // the process table, or null when it cannot be read
 *   killTree: (root: number) => boolean, // kill a process and its descendants: whether the kill was delivered
 *   signal: (pid: number, signal: NodeJS.Signals | 0) => void, // as process.kill: throws its errno error
 *   procStat: (pid: number) => string, // /proc/<pid>/stat; throws when it cannot be read
 *   hasProc: () => boolean, // whether the system has /proc
 * }} ProcessOs
 */

/**
 * The real operating system: taskkill or a process-group kill, the process table, signal 0 and /proc.
 * @type {ProcessOs}
 */
export const systemOs = {
  table: () => readProcessTable(),
  killTree: (root) => killTree(root),
  signal: (pid, signal) => void process.kill(pid, signal),
  procStat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
  hasProc: () => existsSync('/proc/self'),
};

/**
 * The pids still running once a kill settled, and the notes worth showing about them.
 * @typedef {{ survivors: number[], notes: string[] }} KillOutcome
 */

/**
 * A kill in progress: the notes about the kill itself, and `settled`, which waits up to
 * KILL_SETTLE_MS for the killed processes to exit.
 * @typedef {{ notes: string[], settled: () => Promise<KillOutcome> }} TreeKill
 */

/**
 * Kill a process and its descendants: kill the tree, and the root itself when the tree kill fails,
 * then each descendant. The tree is listed first: once the root dies, POSIX reparents its
 * descendants out of reach. When the table cannot be read, only the root is killed, with a note.
 * @param {number | undefined} root
 * @param {ProcessOs} [os]
 * @returns {TreeKill}
 */
export function killProcessTree(root, os = systemOs) {
  if (!root) return { notes: [], settled: () => survivorsOf([], os) };
  const listed = listProcessTree(root, os);
  const tree = listed ?? [root];
  const notes = listed ? [] : [`could not list the descendants of pid ${root}; they may outlive the kill unreported`];
  if (!os.killTree(root)) {
    notes.push(`could not kill the process tree of pid ${root}; killing its ${tree.length} processes one by one`);
    killPid(root, os);
  }
  // Also after a tree kill that worked: a descendant that left the POSIX process group survives it.
  for (const pid of tree.slice(1)) killPid(pid, os);
  return { notes, settled: () => survivorsOf(tree, os) };
}

/**
 * The processes of `tree` still running after up to KILL_SETTLE_MS: a kill lands asynchronously.
 * @param {number[]} tree @param {ProcessOs} os
 * @returns {Promise<KillOutcome>}
 */
async function survivorsOf(tree, os) {
  const survivors = await waitForExit(tree, KILL_SETTLE_MS, os);
  return { survivors, notes: survivors.length ? [`still running after the kill: pid ${survivors.join(', ')}`] : [] };
}

/** @param {number} pid @param {ProcessOs} os */
function killPid(pid, os) {
  try {
    os.signal(pid, 'SIGKILL');
  } catch {
    // Already gone, or not ours to kill: isAlive reports it if it is still running.
  }
}

/**
 * The processes among `pids` still running after up to `ms` of waiting for them to exit.
 * @param {number[]} pids @param {number} ms @param {ProcessOs} os
 * @returns {Promise<number[]>}
 */
async function waitForExit(pids, ms, os) {
  const deadline = Date.now() + ms;
  const running = (/** @type {number} */ pid) => isAlive(pid, os);
  let alive = pids.filter(running);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    alive = alive.filter(running);
  }
  return alive;
}

/**
 * Whether a process is still running. A killed process stays in the Linux process table as a
 * zombie until its parent reaps it, and signal 0 still reaches it, but it runs nothing.
 * @param {number} pid
 * @param {ProcessOs} [os]
 */
export function isAlive(pid, os = systemOs) {
  try {
    os.signal(pid, 0);
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
  return !hasExited(pid, os);
}

/**
 * Whether /proc shows the process as a zombie, or no longer lists it: reaped after signal 0 reached it.
 * @param {number} pid @param {ProcessOs} os
 */
function hasExited(pid, os) {
  try {
    return /\) [ZX]/.test(os.procStat(pid));
  } catch (e) {
    // Without /proc (Windows, macOS) signal 0 is the only probe.
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' && os.hasProc();
  }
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
 * A process and its descendants, root first, from one fresh snapshot of the process table.
 * Null when the table cannot be read.
 * @param {number | undefined} root
 * @param {ProcessOs} [os]
 * @returns {number[] | null}
 */
export function listProcessTree(root, os = systemOs) {
  if (!root) return [];
  const rows = os.table();
  return rows ? processTree(root, rows) : null;
}

/**
 * Whether `row` is a child of `parent`. A child must be no older than its parent, so a reused
 * parent pid does not adopt older processes; a row that names itself as its parent is not a child.
 * @param {ProcessRow} row @param {number} parent @param {number} parentCreated
 */
const isChildOf = (row, parent, parentCreated) => row.ppid === parent && row.pid !== parent && row.created >= parentCreated;

/**
 * A process and its descendants in `rows`, root first, breadth first, each pid once.
 * @param {number} root
 * @param {ProcessRow[]} rows
 * @returns {number[]}
 */
export function processTree(root, rows) {
  const createdOf = new Map(rows.map((r) => [r.pid, r.created]));
  const tree = [root];
  for (let i = 0; i < tree.length; i++) {
    const parent = tree[i];
    const parentCreated = createdOf.get(parent) ?? 0;
    const children = rows.filter((r) => isChildOf(r, parent, parentCreated)).map((r) => r.pid);
    for (const pid of children) if (!tree.includes(pid)) tree.push(pid);
  }
  return tree;
}

/**
 * The process table, listed the platform's way: PowerShell's Get-CimInstance on Windows (with
 * creation times), `ps` elsewhere (without). Null when the listing fails.
 * @returns {ProcessRow[] | null}
 */
function readProcessTable() {
  const listing = process.platform === 'win32' ? listWindowsProcesses() : listPosixProcesses();
  if (listing.error || listing.status !== 0) return null;
  return parseProcessTable(String(listing.stdout));
}

function listWindowsProcesses() {
  const powershell = join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }';
  return spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: TOOL_TIMEOUT_MS, encoding: 'utf8' });
}

function listPosixProcesses() {
  return spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { timeout: TOOL_TIMEOUT_MS, encoding: 'utf8' });
}

/**
 * Rows of `pid ppid [created]`, one per line; a line without an integer pid and ppid is skipped,
 * and a missing or non-numeric creation time reads as 0.
 * @param {string} text
 * @returns {ProcessRow[]}
 */
export function parseProcessTable(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid))
    .map(([pid, ppid, created]) => ({ pid, ppid, created: Number.isFinite(created) ? created : 0 }));
}
