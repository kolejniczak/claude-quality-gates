import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/** How long taskkill or a process-table listing may take before it counts as failed. */
const TOOL_TIMEOUT_MS = 10000;

/**
 * One process in the table; `created` is 0 when the listing has no creation time.
 * @typedef {{ pid: number, ppid: number, created: number }} ProcessRow
 */

const systemRoot = () => process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';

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
 * @returns {number[] | null}
 */
export function listProcessTree(root) {
  if (!root) return [];
  const rows = readProcessTable();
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
