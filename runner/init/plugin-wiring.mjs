// What wires a repo to the plugin: the install guard copied into the repo, the committed
// .claude/settings.json (the marketplace pinned to a ref, the plugin enabled, the guard registered
// at SessionStart and before Bash), and the required-gates line in CLAUDE.md. Every existing
// setting and hook is kept; an older guard registration is updated where it is.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../exec.mjs';
import { MARKETPLACE, PLUGIN } from '../guard.mjs';
import { isObject } from '../json.mjs';
import { eolOf, jsonLike, linesOf, objectAt, readObject, readText } from './text-file.mjs';

const GUARD_PATH = '.claude/hooks/quality-gates-guard.mjs';
const SHIPPED_GUARD = 'guard/quality-gates-guard.mjs';
const SETTINGS_PATH = '.claude/settings.json';
const CLAUDE_MD = 'CLAUDE.md';
const GUARD_TIMEOUT_S = 60;
/** A full commit SHA, which init accepts in place of the plugin's tag. */
export const COMMIT_SHA = /^[0-9a-f]{40}$/;

export const REQUIRED_GATES_LINE =
  '- Quality gates are required here: Claude\'s git commit and git push go through the quality-gates plugin\'s checks. Do not work around a blocked commit or push; fix what the checks report. If a session says "quality gates NOT active", fix the plugin install before committing.';

/**
 * @typedef {import('./text-file.mjs').FileChange} FileChange
 * @typedef {import('./text-file.mjs').PlanPart} PlanPart
 * @typedef {{ version: string, url: string, guard: string }} Plugin what init needs from the plugin:
 *   its version, its repo's git URL and its guard script
 */

/**
 * The plugin at `root`: its manifest's version and repository, and its guard.
 * @param {string} root @returns {Plugin}
 */
export function readPlugin(root) {
  const manifest = readObject(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'), 'the plugin manifest');
  const { version, repository } = manifest;
  if (typeof version !== 'string' || typeof repository !== 'string') throw new Error('the plugin manifest has no version or repository');
  return { version, url: repository.endsWith('.git') ? repository : `${repository}.git`, guard: readFileSync(join(root, SHIPPED_GUARD), 'utf8') };
}

/** @param {FileChange | undefined} change @returns {PlanPart} */
const partOf = (change) => ({ changes: change ? [change] : [], notes: [] });

/**
 * The guard as the plugin ships it; one that differs is an update, shown with its diff.
 * @param {string} repoRoot @param {Plugin} plugin @returns {PlanPart}
 */
export function guardPlan(repoRoot, plugin) {
  const before = readText(repoRoot, GUARD_PATH);
  if (before === plugin.guard) return partOf(undefined);
  if (before !== null) return partOf({ path: GUARD_PATH, before, after: plugin.guard, why: "update the install guard to the plugin's copy" });
  const summary = `(a copy of the plugin's ${SHIPPED_GUARD}, ${linesOf(plugin.guard).length} lines)`;
  return partOf({ path: GUARD_PATH, before, after: plugin.guard, why: "the install guard, a copy of the plugin's", summary });
}

/**
 * The guard's hook entry: the guard expects this version, and the ref when it is not the
 * version's tag.
 * @param {Plugin} plugin @param {string} ref
 */
const guardHook = (plugin, ref) => ({
  type: 'command',
  command: 'node',
  args: [`\${CLAUDE_PROJECT_DIR}/${GUARD_PATH}`, '--expect-version', plugin.version, ...(ref === `v${plugin.version}` ? [] : ['--expect-ref', ref])],
  timeout: GUARD_TIMEOUT_S,
  onFailure: 'block',
});

/** A list in parsed JSON, or an empty one. @param {unknown} value @returns {unknown[]} */
const listOf = (value) => (Array.isArray(value) ? /** @type {unknown[]} */ (value) : []);

/** Whether a hook entry runs the guard: its path is among the hook's arguments. @param {unknown} hook */
const isGuardHook = (hook) => isObject(hook) && listOf(hook.args).some((arg) => typeof arg === 'string' && arg.endsWith(GUARD_PATH));

/** A hook group with every guard entry in it replaced by `hook`; a group without one, as it is. @param {unknown} group @param {object} hook */
function withGuard(group, hook) {
  if (!isObject(group)) return group;
  const hooks = listOf(group.hooks);
  return hooks.some(isGuardHook) ? { ...group, hooks: hooks.map((h) => (isGuardHook(h) ? hook : h)) } : group;
}

/**
 * An event's hook groups with the guard in them: every registration updated where it is, whatever
 * its matcher, else one in a group of its own at the end.
 * @param {Record<string, unknown>} hooks @param {string} event @param {string | undefined} matcher @param {object} hook
 */
function wiredEvent(hooks, event, matcher, hook) {
  const value = hooks[event] ?? [];
  if (!Array.isArray(value)) throw new Error(`${SETTINGS_PATH}: hooks.${event} is not a list`);
  const groups = /** @type {unknown[]} */ (value);
  const updated = groups.map((group) => withGuard(group, hook));
  return updated.some((group, at) => group !== groups[at]) ? updated : [...groups, { ...(matcher ? { matcher } : {}), hooks: [hook] }];
}

/** @param {unknown} value the settings' hooks @param {object} hook */
function wiredHooks(value, hook) {
  if (value !== undefined && !isObject(value)) throw new Error(`${SETTINGS_PATH}: hooks is not an object`);
  const hooks = value ?? {};
  return { ...hooks, SessionStart: wiredEvent(hooks, 'SessionStart', undefined, hook), PreToolUse: wiredEvent(hooks, 'PreToolUse', 'Bash', hook) };
}

/**
 * The ref to pin: the one asked for, else a commit SHA the settings pin already, else the
 * version's tag.
 * @param {Record<string, unknown>} marketplace the settings' entry for the marketplace @param {Plugin} plugin @param {string | undefined} asked
 */
function refFor(marketplace, plugin, asked) {
  if (asked) return asked;
  const pinned = objectAt(marketplace, 'source').ref;
  return typeof pinned === 'string' && COMMIT_SHA.test(pinned) ? pinned : `v${plugin.version}`;
}

/**
 * The settings wired to the plugin, or undefined when they are already.
 * @param {string} repoRoot @param {Plugin} plugin @param {string | undefined} asked a ref asked for
 * @returns {FileChange | undefined}
 */
function wiredSettings(repoRoot, plugin, asked) {
  const before = readText(repoRoot, SETTINGS_PATH);
  const settings = readObject(before, SETTINGS_PATH);
  const marketplaces = objectAt(settings, 'extraKnownMarketplaces');
  const ref = refFor(objectAt(marketplaces, MARKETPLACE), plugin, asked);
  const marketplace = { ...objectAt(marketplaces, MARKETPLACE), source: { source: 'git', url: plugin.url, ref } };
  const wired = {
    ...settings,
    extraKnownMarketplaces: { ...marketplaces, [MARKETPLACE]: marketplace },
    enabledPlugins: { ...objectAt(settings, 'enabledPlugins'), [PLUGIN]: true },
    hooks: wiredHooks(settings.hooks, guardHook(plugin, ref)),
  };
  if (JSON.stringify(wired) === JSON.stringify(settings)) return undefined;
  const why = `pin the ${MARKETPLACE} marketplace to ${ref}, enable quality-gates, run the guard at SessionStart and before Bash`;
  return { path: SETTINGS_PATH, before, after: jsonLike(before, wired), why };
}

/**
 * The committed settings wired to the plugin. Settings init cannot read stop init: left alone,
 * they would leave the guard unregistered, and a session would not say the gates are off.
 * @param {string} repoRoot @param {Plugin} plugin @param {string | undefined} ref a ref asked for
 * @returns {PlanPart}
 */
export function settingsPlan(repoRoot, plugin, ref) {
  try {
    return partOf(wiredSettings(repoRoot, plugin, ref));
  } catch (e) {
    throw new Error(`${errorMessage(e)}: init cannot wire the plugin into it, so it writes nothing; fix it and run init again`);
  }
}

/**
 * CLAUDE.md with the required-gates line at its end, once; created when there is none.
 * @param {string} repoRoot @returns {PlanPart}
 */
export function claudeMdPlan(repoRoot) {
  const before = readText(repoRoot, CLAUDE_MD);
  if (before !== null && linesOf(before).includes(REQUIRED_GATES_LINE)) return partOf(undefined);
  const eol = eolOf(before);
  const kept = before === null || before === '' || before.endsWith('\n') ? (before ?? '') : `${before}${eol}`;
  return partOf({ path: CLAUDE_MD, before, after: `${kept}${REQUIRED_GATES_LINE}${eol}`, why: 'the required-gates line' });
}
