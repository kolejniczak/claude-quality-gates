// /quality-gates:init: set a repo up for the gates. It previews every file change as a diff and
// writes nothing; `--apply <id>` writes the changes the preview with that id showed, and refuses
// when the plan has changed since. A second run on a set-up repo proposes no change. init never
// installs a tool: its global-tools section is doctor's rows for them, each missing or wrong one
// with its install command.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from '../config.mjs';
import { formatRow, pinnedRow } from '../doctor.mjs';
import { errorMessage } from '../exec.mjs';
import { trackedFiles } from '../git.mjs';
import { detectStacks } from './detect.mjs';
import { unifiedDiff } from './diff.mjs';
import { editorconfigPlan } from './editorconfig.mjs';
import { gitignorePlan } from './gitignore.mjs';
import { osvAdoption } from './osv-adoption.mjs';
import { claudeMdPlan, guardPlan, readPlugin, settingsPlan } from './plugin-wiring.mjs';
import { toolPinPlan } from './tool-pins.mjs';

const CONFIG_PATH = '.claude/quality-gates.json';
const DEFAULT_OUTPUT = '.metrics/quality-gates';
const GLOBAL_TOOLS = /** @type {const} */ (['gitleaks', 'osv-scanner', 'semgrep', 'cs']);
/** The plugin this init belongs to: two folders up from runner/init. */
const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * @typedef {import('./text-file.mjs').FileChange} FileChange
 * @typedef {import('./detect.mjs').Stacks} Stacks
 * @typedef {{
 *   repoRoot: string, apply?: string, ref?: string, plugin?: string,
 *   env: NodeJS.ProcessEnv, now: () => Date, log: (line: string) => void,
 * }} InitInput `ref`: the marketplace ref to pin (a commit SHA); `plugin`: the plugin's folder, by default this one
 * @typedef {{
 *   stacks: Stacks, source: string, changes: FileChange[], notes: string[], outputDir: string,
 *   osv: { paths: string[], config: string }, tools: Record<string, { command: string[] }>,
 * }} Plan
 */

/**
 * The repo's current config, if it has one that loads; a note when it has one that does not.
 * @param {string} repoRoot
 * @returns {{ config?: import('../config.mjs').Config, notes: string[] }}
 */
function currentConfig(repoRoot) {
  if (!existsSync(join(repoRoot, CONFIG_PATH))) return { notes: [] };
  try {
    return { config: loadConfig(repoRoot).config, notes: [] };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { notes: [`${CONFIG_PATH} is kept, but it does not load, so init works from the detected stacks: ${errorMessage(e)}`] };
  }
}

/**
 * The config change for detected stacks: none when the repo has a config or no stack.
 * @param {string} repoRoot @param {Stacks} stacks @returns {{ changes: FileChange[], notes: string[] }}
 */
function configPlan(repoRoot, stacks) {
  if (existsSync(join(repoRoot, CONFIG_PATH))) return { changes: [], notes: [] };
  if (!Object.keys(stacks).length) return { changes: [], notes: ['no stack detected: init writes no config'] };
  const after = `${JSON.stringify({ stacks }, null, 2)}\n`;
  return { changes: [{ path: CONFIG_PATH, before: null, after, why: "the gates' config, for the stacks above" }], notes: [] };
}

/**
 * Everything init would change in the repo, and what it notices but leaves alone.
 * @param {InitInput} input @returns {Plan}
 */
function planFor({ repoRoot, plugin: pluginRoot = PLUGIN_ROOT, ref }) {
  const plugin = readPlugin(pluginRoot);
  const detected = detectStacks(trackedFiles(repoRoot));
  const current = currentConfig(repoRoot);
  const stacks = current.config?.stacks ?? detected.stacks;
  const outputDir = current.config?.outputDir ?? DEFAULT_OUTPUT;
  const osvPolicy = current.config?.checks['osv-scanner'];
  const parts = [configPlan(repoRoot, detected.stacks), gitignorePlan(repoRoot, outputDir), editorconfigPlan(repoRoot, stacks), toolPinPlan(repoRoot, stacks)];
  parts.push(guardPlan(repoRoot, plugin), settingsPlan(repoRoot, plugin, ref), claudeMdPlan(repoRoot));
  return {
    stacks,
    source: current.config ? `from ${CONFIG_PATH}` : 'detected',
    changes: parts.flatMap((part) => part.changes),
    notes: [...current.notes, ...detected.notes, ...parts.flatMap((part) => part.notes)],
    outputDir,
    osv: { paths: osvPolicy?.paths ?? ['.'], config: osvPolicy?.config ?? 'osv-scanner.toml' },
    tools: current.config?.tools ?? {},
  };
}

/** The id of a plan's changes: what `--apply` must name. @param {FileChange[]} changes */
export const planId = (changes) => createHash('sha256').update(JSON.stringify(changes.map((c) => [c.path, c.after]))).digest('hex').slice(0, 12);

/** @param {Stacks} stacks */
function stackLines(stacks) {
  const lines = [
    ...(stacks.dotnet ? [`  dotnet      ${stacks.dotnet.paths.join(', ')} (solution ${stacks.dotnet.solution})`] : []),
    ...(stacks.typescript ? [`  typescript  ${stacks.typescript.paths.join(', ')}`] : []),
    ...(stacks.python ? [`  python      ${stacks.python.paths.join(', ')}: not gated (no recipe)`] : []),
  ];
  return lines.length ? lines : ['  none'];
}

/** A change's diff, or its summary where the preview gives one. @param {FileChange} c */
const diffOf = (c) => (c.summary ? ['--- /dev/null', `+++ b/${c.path}`, `  ${c.summary}`] : unifiedDiff(c.path, c.before, c.after));

/** @param {FileChange[]} changes */
function changeLines(changes) {
  if (!changes.length) return ['  none: this repo is set up for the gates'];
  return changes.map((c) => `  ${c.before === null ? 'create' : 'modify'}  ${c.path}: ${c.why}`);
}

/**
 * Each global tool's doctor row: found (configured or on PATH) at its pin, or its install command.
 * @param {Plan} plan @param {InitInput} input
 */
async function toolLines(plan, { repoRoot, env }) {
  const lines = [];
  for (const name of GLOBAL_TOOLS) lines.push(...formatRow(await pinnedRow(name, { tools: plan.tools, cwd: repoRoot, env })));
  return lines.map((line) => `  ${line}`);
}

/**
 * The preview: stacks, changes with their diffs, notes, global tools and the OSV adoption report.
 * @param {Plan} plan @param {string[]} adoption @param {string[]} tools the global-tools section @param {InitInput} input
 */
function preview(plan, adoption, tools, input) {
  const [title, ...report] = adoption;
  return [
    `quality-gates init in ${input.repoRoot} (preview: nothing is written)`,
    '',
    `stacks (${plan.source})`,
    ...stackLines(plan.stacks),
    '',
    'changes',
    ...changeLines(plan.changes),
    ...plan.changes.flatMap((c) => ['', ...diffOf(c)]),
    ...(plan.notes.length ? ['', 'notes', ...plan.notes.map((n) => `  ${n}`)] : []),
    '',
    'global tools',
    ...tools,
    '',
    title,
    ...report.map((line) => `  ${line}`),
    ...(plan.changes.length ? ['', `To write these changes, run: /quality-gates:init ${input.ref ? `--ref ${input.ref} ` : ''}--apply ${planId(plan.changes)}`] : []),
  ];
}

/**
 * Write the plan's changes and the adoption report; the lines saying what was written.
 * @param {Plan} plan @param {string[]} adoption @param {string} repoRoot
 */
function write(plan, adoption, repoRoot) {
  const report = { path: `${plan.outputDir}/osv-adoption.txt`, after: `${adoption.join('\n')}\n` };
  return [...plan.changes, report].map(({ path, after }) => {
    const file = join(repoRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, after);
    return `wrote ${path}`;
  });
}

/**
 * Preview, or with `apply`, write what the preview with that id showed.
 * @param {InitInput} input
 * @returns {Promise<number>} 0, or 1 when `apply` names another plan
 */
export async function init(input) {
  const plan = planFor(input);
  const adoption = await osvAdoption({
    repoRoot: input.repoRoot,
    paths: plan.osv.paths,
    configPath: plan.osv.config,
    command: plan.tools['osv-scanner']?.command,
    env: input.env,
    today: input.now(),
  });
  const print = (/** @type {string[]} */ out) => out.forEach((line) => input.log(line));
  if (input.apply !== undefined && input.apply === planId(plan.changes)) {
    print([`quality-gates init in ${input.repoRoot}`, ...write(plan, adoption, input.repoRoot)]);
    return 0;
  }
  // Only a preview shows the global tools, so only a preview runs them.
  const shown = preview(plan, adoption, await toolLines(plan, input), input);
  if (input.apply === undefined) {
    print(shown);
    return 0;
  }
  print([`--apply ${input.apply} does not match the changes init plans now: nothing is written. Check this preview and apply its id.`, '', ...shown]);
  return 1;
}
