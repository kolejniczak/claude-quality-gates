import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { KILL_SETTLE_MS, killProcessTree } from './process-tree.mjs';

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
  const exts = pathExtensions(env);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase());
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The extensions an executable on PATH may have: on Windows those in PATHEXT (a bare name is not
 * executable there), elsewhere only the bare name.
 * @param {NodeJS.ProcessEnv} env
 */
function pathExtensions(env) {
  if (process.platform !== 'win32') return [''];
  return (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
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

export { KILL_SETTLE_MS };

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
  const commandLine = [exe, ...all].map(quote).join(' ');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    /** @type {RunState} */
    const run = { child: spawnTool(exe, all, commandLine, options), stdout: '', stderr: '', timedOut: false, settled: false };
    run.child.stdout?.setEncoding('utf8').on('data', (d) => (run.stdout += d));
    run.child.stderr?.setEncoding('utf8').on('data', (d) => (run.stderr += d));
    /** @param {number | null} code */
    const finish = (code) => {
      if (!settle(run)) return;
      void killOutcome(run).then(({ survivors, notes }) => {
        addNotes(run, notes);
        const { stdout, stderr, timedOut } = run;
        resolve({ exitCode: code, stdout, stderr, timedOut, survivors, durationMs: Date.now() - started, commandLine });
      });
    };
    run.timer = setTimeout(() => onTimeout(run, finish), options.timeoutMs);
    run.child.on('error', (e) => {
      if (settle(run)) reject(e);
    });
    run.child.on('close', (code) => finish(code));
  });
}

/**
 * A run in progress: its child, the output so far, and its timers.
 * @typedef {{
 *   child: import('node:child_process').ChildProcess,
 *   stdout: string,
 *   stderr: string,
 *   timedOut: boolean,
 *   settled: boolean,
 *   kill?: import('./process-tree.mjs').TreeKill, // the kill of the timed-out process tree
 *   timer?: NodeJS.Timeout,
 *   grace?: NodeJS.Timeout,
 * }} RunState
 */

/**
 * Spawn the tool: a .cmd or .bat file on Windows needs a shell, which takes one command line.
 * Elsewhere the tool leads its own process group, so the tree kill reaches its descendants.
 * @param {string} exe
 * @param {string[]} args
 * @param {string} commandLine
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv }} options
 */
function spawnTool(exe, args, commandLine, { cwd, env }) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) return spawn(commandLine, { cwd, env, shell: true, windowsHide: true });
  return spawn(exe, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32' });
}

/**
 * Mark the run settled and stop its timers; false when it had already settled.
 * @param {RunState} run
 */
function settle(run) {
  if (run.settled) return false;
  run.settled = true;
  clearTimeout(run.timer);
  clearTimeout(run.grace);
  return true;
}

/**
 * The run outlived its timeout: kill its process tree, then give it KILL_GRACE_MS to close.
 * @param {RunState} run
 * @param {(code: number | null) => void} finish
 */
function onTimeout(run, finish) {
  run.timedOut = true;
  run.kill = killProcessTree(run.child.pid);
  addNotes(run, run.kill.notes);
  run.grace = setTimeout(() => abandon(run, finish), KILL_GRACE_MS);
}

/**
 * The survivors of the run's kill once it settled, and the notes about them; none without a timeout.
 * @param {RunState} run
 * @returns {Promise<import('./process-tree.mjs').KillOutcome>}
 */
const killOutcome = async (run) => (run.kill ? run.kill.settled() : { survivors: [], notes: [] });

/**
 * Add notes to the run's stderr, each on a line of its own.
 * @param {RunState} run
 * @param {string[]} notes
 */
function addNotes(run, notes) {
  for (const note of notes) run.stderr += `\n[quality-gates] ${note}`;
}

/**
 * The process or a descendant outlived the kill and holds the pipes: stop waiting for it.
 * @param {RunState} run
 * @param {(code: number | null) => void} finish
 */
function abandon(run, finish) {
  const { child } = run;
  addNotes(run, [`pid ${child.pid} did not close ${KILL_GRACE_MS}ms after the kill; abandoned`]);
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
  finish(null);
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

/**
 * The message of a caught value, which need not be an Error.
 * @param {unknown} e
 */
export const errorMessage = (e) => (e instanceof Error ? e.message : String(e));
