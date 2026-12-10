// /quality-gates:init: set a repo up for the gates. It previews every file change as a diff and
// writes nothing; `--apply <id>` writes the changes the preview with that id showed, and refuses
// when the plan has changed since. A second run on a set-up repo proposes no change. init never
// installs a tool: it turns on only the checks whose tools doctor finds at their pins, and its
// checks section gives the install command for each tool that keeps a check off.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, withDefaults } from '../config.mjs';
import { errorMessage } from '../exec.mjs';
import { trackedFiles } from '../git.mjs';
import { parseJson } from '../json.mjs';
import { checkLines, checkStates, configPlan } from './check-plan.mjs';
import { detectStacks } from './detect.mjs';
import { unifiedDiff } from './diff.mjs';
import { editorconfigPlan } from './editorconfig.mjs';
import { gitignorePlan } from './gitignore.mjs';
import { osvAdoption } from './osv-adoption.mjs';
import { claudeMdPlan, guardPlan, readPlugin, settingsPlan } from './plugin-wiring.mjs';
import { toolPinPlan } from './tool-pins.mjs';

const CONFIG_PATH = '.claude/quality-gates.json';
const DEFAULT_OUTPUT = '.metrics/quality-gates';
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
 *   checks: import('./check-plan.mjs').CheckState[],
 * }} Plan
 */

/**
 * The repo's current config, if it has one that loads, with its text and its JSON as written; a
 * note when it has one that does not.
 * @param {string} repoRoot
 * @returns {{ config?: import('../config.mjs').Config, file?: { text: string, raw: Record<string, unknown> }, notes: string[] }}
 */
function currentConfig(repoRoot) {
  if (!existsSync(join(repoRoot, CONFIG_PATH))) return { notes: [] };
  try {
    const { config, path } = loadConfig(repoRoot);
    const text = readFileSync(path, 'utf8');
    // loadConfig checked it against the schema: it is a JSON object.
    return { config, file: { text, raw: /** @type {Record<string, unknown>} */ (parseJson(text)) }, notes: [] };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { notes: [`${CONFIG_PATH} is kept, but it does not load, so init works from the detected stacks: ${errorMessage(e)}`] };
  }
}

/**
 * The config change: none when the repo has a config that does not load, or no config and no
 * stack; else the config the checks' states call for.
 * @param {string} repoRoot @param {ReturnType<typeof currentConfig>} current @param {Stacks} stacks
 * @param {import('./check-plan.mjs').CheckState[]} states
 * @returns {import('./text-file.mjs').PlanPart}
 */
function configChange(repoRoot, current, stacks, states) {
  if (current.file) return configPlan(current.file, stacks, states);
  if (existsSync(join(repoRoot, CONFIG_PATH))) return { changes: [], notes: [] };
  if (!Object.keys(stacks).length) return { changes: [], notes: ['no stack detected: init writes no config'] };
  return configPlan(null, stacks, states);
}

/**
 * Everything init would change in the repo, and what it notices but leaves alone.
 * @param {InitInput} input @returns {Promise<Plan>}
 */
async function planFor({ repoRoot, plugin: pluginRoot = PLUGIN_ROOT, ref, env }) {
  const plugin = readPlugin(pluginRoot);
  const detected = detectStacks(trackedFiles(repoRoot));
  const current = currentConfig(repoRoot);
  const stacks = current.config?.stacks ?? detected.stacks;
  const outputDir = current.config?.outputDir ?? DEFAULT_OUTPUT;
  const osvPolicy = current.config?.checks['osv-scanner'];
  const config = current.config ?? withDefaults({ stacks });
  const checks = await checkStates({ repoRoot, config, env });
  const parts = [configChange(repoRoot, current, stacks, checks), gitignorePlan(repoRoot, outputDir), editorconfigPlan(repoRoot, stacks), toolPinPlan(repoRoot, stacks)];
  parts.push(guardPlan(repoRoot, plugin), settingsPlan(repoRoot, plugin, ref), claudeMdPlan(repoRoot));
  return {
    stacks,
    source: current.config ? `from ${CONFIG_PATH}` : 'detected',
    changes: parts.flatMap((part) => part.changes),
    notes: [...current.notes, ...detected.notes, ...parts.flatMap((part) => part.notes)],
    outputDir,
    osv: { paths: osvPolicy?.paths ?? ['.'], config: osvPolicy?.config ?? 'osv-scanner.toml' },
    tools: current.config?.tools ?? {},
    checks,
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
 * The preview: stacks, changes with their diffs, notes, the checks on and off, and the OSV adoption report.
 * @param {Plan} plan @param {string[]} adoption @param {InitInput} input
 */
function preview(plan, adoption, input) {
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
    ...checkLines(plan.checks),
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
  const plan = await planFor(input);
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
  const shown = preview(plan, adoption, input);
  if (input.apply === undefined) {
    print(shown);
    return 0;
  }
  print([`--apply ${input.apply} does not match the changes init plans now: nothing is written. Check this preview and apply its id.`, '', ...shown]);
  return 1;
}
