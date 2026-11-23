// Tool versions pinned in the repo: Stryker.NET and ReportGenerator in the .NET tool manifest,
// jscpd in each TypeScript package. init never installs them; it says what to run afterwards.

import { posix } from 'node:path';
import { errorMessage } from '../exec.mjs';
import { isObject, parseJson } from '../json.mjs';
import { jsonLike, readText } from './text-file.mjs';

/** The .NET tools the gates run, at the versions the plugin pins, and their commands. */
export const DOTNET_TOOLS = [
  { name: 'dotnet-stryker', version: '5.0.0', command: 'dotnet-stryker' },
  { name: 'dotnet-reportgenerator-globaltool', version: '5.5.11', command: 'reportgenerator' },
];

export const JSCPD_VERSION = '5.4.2';

/**
 * @typedef {import('./text-file.mjs').FileChange} FileChange
 * @typedef {{ changes: FileChange[], notes: string[] }} PinPlan
 */

/** @param {string} dir @param {string} file */
const inFolder = (dir, file) => (dir === '.' ? file : `${dir}/${file}`);

/**
 * The tool manifest dotnet finds from the solution folder up to the repo root, or where init
 * creates one: `.config/dotnet-tools.json` in the solution folder.
 * @param {string} repoRoot @param {string} solutionDir
 */
function manifestPath(repoRoot, solutionDir) {
  for (let dir = solutionDir; ; dir = posix.dirname(dir)) {
    const found = ['dotnet-tools.json', '.config/dotnet-tools.json'].map((f) => inFolder(dir, f)).find((f) => readText(repoRoot, f) !== null);
    if (found) return found;
    if (dir === '.') return inFolder(solutionDir, '.config/dotnet-tools.json');
  }
}

/** @param {string} text @param {string} path @returns {unknown} */
function parseNamed(text, path) {
  try {
    return parseJson(text);
  } catch (e) {
    throw new Error(`${path} is not valid JSON: ${errorMessage(e)}`);
  }
}

/**
 * A JSON object file, parsed; a file that does not exist is `empty`.
 * @param {string | null} text @param {string} path @param {Record<string, unknown>} [empty]
 * @returns {Record<string, unknown>}
 */
function readObject(text, path, empty = {}) {
  if (text === null) return empty;
  const value = parseNamed(text, path);
  if (!isObject(value)) throw new Error(`${path} is not a JSON object`);
  return value;
}

/** The object at `key`, or an empty one. @param {Record<string, unknown>} value @param {string} key @returns {Record<string, unknown>} */
const objectAt = (value, key) => {
  const found = value[key];
  return isObject(found) ? found : {};
};

/**
 * A manifest's tool entry at the pinned version: the entry with its version changed, or a new one.
 * @param {unknown} entry @param {typeof DOTNET_TOOLS[number]} tool
 */
const pinnedEntry = (entry, tool) =>
  isObject(entry) ? { ...entry, version: tool.version } : { version: tool.version, commands: [tool.command], rollForward: false };

/**
 * The .NET tool manifest with both tools at their pinned versions.
 * @param {string} repoRoot @param {string} solutionDir @returns {FileChange | undefined}
 */
function dotnetPins(repoRoot, solutionDir) {
  const path = manifestPath(repoRoot, solutionDir);
  const before = readText(repoRoot, path);
  const manifest = readObject(before, path, { version: 1, isRoot: true, tools: {} });
  const tools = objectAt(manifest, 'tools');
  const pinned = DOTNET_TOOLS.filter((tool) => objectAt(tools, tool.name).version !== tool.version);
  if (!pinned.length) return undefined;
  const updated = { ...tools, ...Object.fromEntries(pinned.map((tool) => [tool.name, pinnedEntry(tools[tool.name], tool)])) };
  const why = `pin ${pinned.map((t) => `${t.name} ${t.version}`).join(', ')}; then run dotnet tool restore`;
  return { path, before, after: jsonLike(before, { ...manifest, tools: updated }), why };
}

/**
 * The package's package.json with jscpd pinned: where it is listed already, else in
 * devDependencies.
 * @param {string} repoRoot @param {string} dir @returns {FileChange | undefined}
 */
function jscpdPin(repoRoot, dir) {
  const path = inFolder(dir, 'package.json');
  const before = readText(repoRoot, path);
  const manifest = readObject(before, path);
  const section = ['dependencies', 'devDependencies'].find((s) => 'jscpd' in objectAt(manifest, s)) ?? 'devDependencies';
  const deps = objectAt(manifest, section);
  if (deps.jscpd === JSCPD_VERSION) return undefined;
  const after = jsonLike(before, { ...manifest, [section]: { ...deps, jscpd: JSCPD_VERSION } });
  return { path, before, after, why: `pin jscpd ${JSCPD_VERSION}; then run npm install in ${dir}` };
}

/**
 * Runs `plan`, turning a file it cannot read into a note.
 * @param {() => FileChange | undefined} plan @returns {PinPlan}
 */
function attempt(plan) {
  try {
    const change = plan();
    return { changes: change ? [change] : [], notes: [] };
  } catch (e) {
    return { changes: [], notes: [`${errorMessage(e)}: init leaves it alone`] };
  }
}

/**
 * The tool pins init proposes for the repo's stacks.
 * @param {string} repoRoot @param {import('./detect.mjs').Stacks} stacks
 * @returns {PinPlan}
 */
export function toolPinPlan(repoRoot, stacks) {
  const dotnet = stacks.dotnet;
  const plans = [
    ...(dotnet ? [attempt(() => dotnetPins(repoRoot, posix.dirname(dotnet.solution)))] : []),
    ...(stacks.typescript?.paths ?? []).map((dir) => attempt(() => jscpdPin(repoRoot, dir))),
  ];
  return { changes: plans.flatMap((p) => p.changes), notes: plans.flatMap((p) => p.notes) };
}
