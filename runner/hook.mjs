#!/usr/bin/env node
// The plugin's PreToolUse hook on Bash and PowerShell calls this (hooks/hooks.json):
//
//   node ${CLAUDE_PLUGIN_ROOT}/runner/hook.mjs      with Claude Code's hook JSON on stdin
//
// A command that makes no git commit and no git push passes straight through: exit 0, no output,
// nothing run. A commit runs the runner's commit checks on the index of each repo it commits in; a
// push runs the push checks on the commits HEAD adds in each repo it pushes from. A pass exits 0
// and shows the runs (scope included) as a systemMessage; a block exits 2 with the reason on
// stderr, which Claude Code gives Claude. It fails closed: unreadable hook input, a commit or push
// outside a git repo, a refused commit or push, and a runner error or crash all exit 2 with the
// cause. (Claude Code lets the command through on any other exit, so nothing here may exit
// otherwise; the hook's `onFailure: block` covers a crash before this code runs, and a timeout.)

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './cli.mjs';
import { recogniseCommit } from './commit-command.mjs';
import { errorMessage } from './exec.mjs';
import { mentionsGitWrite } from './git-line.mjs';
import { git, revParse } from './git.mjs';
import { isObject, parseJson } from './json.mjs';
import { recognisePush } from './push-command.mjs';

/** What the hook does: exit code, stdout and stderr. @typedef {{ code: 0 | 2, stdout: string, stderr: string }} HookResult */
/**
 * One gate run the command asks for: the mode, the directory, and for a push the refs it sends.
 * @typedef {{ mode: 'commit' | 'push', dir: string, sources: string[] }} Job
 */

/** @param {string} reason @returns {HookResult} */
const block = (reason) => ({ code: 2, stdout: '', stderr: `${reason}\n` });

/**
 * The hook's answer to one hook input.
 * @param {string} stdin Claude Code's hook JSON
 * @returns {Promise<HookResult>}
 */
export async function runHook(stdin) {
  const input = readInput(stdin);
  if ('problem' in input) return block(`quality-gates cannot read the hook input, so it blocks: ${input.problem}.`);
  if (input.tool === 'PowerShell') return powershell(input.command);
  const commit = recogniseCommit(input.command);
  const push = recognisePush(input.command);
  if (commit.kind === 'refuse') return block(`quality-gates refused this commit: ${commit.reason}`);
  if (push.kind === 'refuse') return block(`quality-gates refused this push: ${push.reason}`);
  const jobs = [...commitJobs(commit), ...pushJobs(push)];
  if (jobs.length === 0) return { code: 0, stdout: '', stderr: '' };
  const notice = [...new Set([commit, push].flatMap(unsureNotice))];
  return gate(
    jobs.map((job) => ({ ...job, dir: toPath(input.cwd, job.dir) })),
    notice,
  );
}

/**
 * A PowerShell command: the gate does not parse PowerShell, so a line that mentions git with commit
 * or push is refused, and any other passes straight through.
 * @param {string} command
 * @returns {HookResult}
 */
function powershell(command) {
  if (!mentionsGitWrite(command)) return { code: 0, stdout: '', stderr: '' };
  return block(
    'quality-gates refused this command: it runs git commit or git push through PowerShell, which the gate cannot read. '
      + 'Run git commit and git push through the Bash tool, where the gates check them.',
  );
}

/** @param {import('./commit-command.mjs').CommitRequest} request @returns {Job[]} */
function commitJobs(request) {
  if (request.kind === 'gate') return request.dirs.map((dir) => ({ mode: 'commit', dir, sources: [] }));
  return request.kind === 'unsure' ? [{ mode: 'commit', dir: '.', sources: [] }] : [];
}

/** @param {import('./push-command.mjs').PushRequest} request @returns {Job[]} */
function pushJobs(request) {
  if (request.kind === 'gate') return request.pushes.map(({ dir, sources }) => ({ mode: 'push', dir, sources }));
  return request.kind === 'unsure' ? [{ mode: 'push', dir: '.', sources: ['HEAD'] }] : [];
}

/** The line shown before the runs when a request could not be read reliably. @param {{ kind: string, reason?: string }} request */
const unsureNotice = (request) =>
  request.kind === 'unsure' ? [`quality-gates cannot read this command reliably (${request.reason}), so it gates the working directory.`] : [];

/**
 * The tool, command and working directory in a PreToolUse hook input for Bash or PowerShell, or why
 * there are none.
 * @param {string} stdin
 * @returns {{ tool: 'Bash' | 'PowerShell', command: string, cwd: string } | { problem: string }}
 */
function readInput(stdin) {
  let raw;
  try {
    raw = parseJson(stdin);
  } catch {
    return { problem: 'it is not JSON' };
  }
  if (!isObject(raw)) return { problem: 'it is not an object' };
  if (raw.hook_event_name !== 'PreToolUse') return { problem: 'hook_event_name is not PreToolUse' };
  const tool = raw.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return { problem: 'tool_name is neither Bash nor PowerShell' };
  const command = isObject(raw.tool_input) ? raw.tool_input.command : undefined;
  if (typeof command !== 'string') return { problem: 'tool_input.command is not a string' };
  if (typeof raw.cwd !== 'string') return { problem: 'cwd is not a string' };
  return { tool, command, cwd: raw.cwd };
}

/**
 * A directory as the command wrote it, as a path: ~ is the home folder, and on Windows a Git Bash
 * path (/c/…) is the drive path (C:/…).
 * @param {string} cwd @param {string} dir
 */
function toPath(cwd, dir) {
  const home = dir.replace(/^~(?=[/\\]|$)/, homedir());
  const drive = process.platform === 'win32' ? home.replace(/^\/([A-Za-z])(?=\/|$)/, (/** @type {string} */ _, /** @type {string} */ d) => `${d.toUpperCase()}:`) : home;
  return resolve(cwd, drive);
}

/**
 * Run the gate for each job in its repo, once per mode and repo; any block blocks the command.
 * @param {Job[]} jobs directories as paths @param {string[]} notice lines shown before the runs
 * @returns {Promise<HookResult>}
 */
async function gate(jobs, notice) {
  /** @type {Map<string, { mode: Job['mode'], root: string }>} */
  const runs = new Map();
  for (const job of jobs) {
    const root = repoRoot(job);
    if (typeof root !== 'string') return root;
    runs.set(`${job.mode}\0${root}`, { mode: job.mode, root });
  }
  const lines = [...notice];
  let blocked = false;
  for (const { mode, root } of runs.values()) {
    const code = await main(['--mode', mode, '--repo', root], { log: (line) => lines.push(line) });
    blocked ||= code !== 0;
  }
  const what = [...new Set(jobs.map((job) => job.mode))].join(' and ');
  if (blocked) return block([`quality-gates blocked this ${what}.`, ...lines].join('\n'));
  return { code: 0, stdout: `${JSON.stringify({ systemMessage: lines.join('\n') })}\n`, stderr: '' };
}

/**
 * The top of the job's repo, once a push is known to send HEAD; otherwise the block.
 * @param {Job} job
 * @returns {string | HookResult}
 */
function repoRoot({ mode, dir, sources }) {
  const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  const verb = mode === 'commit' ? 'commits in' : 'pushes from';
  if (!top.ok) return block(`quality-gates blocked this ${mode}: ${dir} is not in a git work tree, so the gate cannot tell which repo it ${verb}.`);
  const root = resolve(top.stdout.trim());
  const problem = mode === 'push' ? pushProblem(root, sources) : undefined;
  return problem === undefined ? root : block(`quality-gates refused this push: ${problem}`);
}

/**
 * Why the gate cannot check a push from this repo of these refs: the repo's config makes it send
 * more than HEAD, or a ref is not HEAD's commit; undefined when it can.
 * @param {string} root @param {string[]} sources
 */
function pushProblem(root, sources) {
  const setting = widePushSetting(root);
  if (setting) {
    return `the git config of ${root} sets ${setting.key} ${setting.value}, so \`git push\` sends more than HEAD and the gate cannot check what is pushed: it checks the commits HEAD adds. Unset it (\`git config --unset ${setting.key}\`) to push through the gate.`;
  }
  const other = otherThanHead(root, sources);
  if (other === undefined) return undefined;
  return `\`git push\` sends ${other}, which is not HEAD in ${root}, so the gate cannot check what is pushed: it checks the commits HEAD adds. Check out ${other} and push from there.`;
}

/**
 * A setting in the repo's git config that makes a push send more than HEAD: push.default
 * matching, a remote's push refspecs, or a mirror remote.
 * @param {string} root
 */
function widePushSetting(root) {
  const listed = git(root, ['config', '--get-regexp', '^(push\\.default|remote\\..+\\.(push|mirror))$'], { allowFail: true });
  const settings = listed.stdout.split('\n').filter(Boolean).map((line) => {
    const space = line.indexOf(' ');
    return { key: line.slice(0, space), value: line.slice(space + 1) };
  });
  return settings.find(sendsMoreThanHead);
}

/** @param {{ key: string, value: string }} setting */
const sendsMoreThanHead = ({ key, value }) =>
  key.endsWith('.push') || (key === 'push.default' ? value === 'matching' : value === 'true');

/**
 * The first ref a push sends that does not name HEAD's commit (or names no commit); undefined when each is HEAD.
 * @param {string} root @param {string[]} sources
 */
function otherThanHead(root, sources) {
  const named = sources.filter((source) => source !== 'HEAD');
  if (named.length === 0) return undefined;
  const head = revParse(root, 'HEAD');
  return named.find((source) => {
    const commit = revParse(root, source);
    return commit === null || commit !== head;
  });
}

/** Read all of stdin. */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  /** @type {HookResult} */
  let result;
  try {
    result = await runHook(await readStdin());
  } catch (e) {
    result = block(`quality-gates blocked this command: the hook crashed: ${e instanceof Error ? (e.stack ?? e.message) : errorMessage(e)}`);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
