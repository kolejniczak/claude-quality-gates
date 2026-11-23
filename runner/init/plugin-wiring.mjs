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
const COMMIT_SHA = /^[0-9a-f]{40}$/;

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
const only = (change) => ({ changes: change ? [change] : [], notes: [] });

/**
 * The guard as the plugin ships it; one that differs is an update, shown with its diff.
 * @param {string} repoRoot @param {Plugin} plugin @returns {PlanPart}
 */
export function guardPlan(repoRoot, plugin) {
  const before = readText(repoRoot, GUARD_PATH);
  if (before === plugin.guard) return only(undefined);
  if (before !== null) return only({ path: GUARD_PATH, before, after: plugin.guard, why: "update the install guard to the plugin's copy" });
  const summary = `(a copy of the plugin's ${SHIPPED_GUARD}, ${linesOf(plugin.guard).length} lines)`;
  return only({ path: GUARD_PATH, before, after: plugin.guard, why: "the install guard, a copy of the plugin's", summary });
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

/** @param {unknown} hook */
const isGuardHook = (hook) => isObject(hook) && JSON.stringify([hook.command, hook.args]).includes('quality-gates-guard.mjs');

/**
 * Where the guard runs in a hook group with this matcher: its index in the group's hooks, or -1.
 * @param {unknown} group @param {string | undefined} matcher
 */
const guardIndex = (group, matcher) => (isObject(group) && group.matcher === matcher && Array.isArray(group.hooks) ? group.hooks.findIndex(isGuardHook) : -1);

/**
 * An event's hook groups with the guard in them: updated where it is, else in a group of its own
 * at the end.
 * @param {Record<string, unknown>} hooks @param {string} event @param {string | undefined} matcher @param {object} hook
 */
function wiredEvent(hooks, event, matcher, hook) {
  const value = hooks[event] ?? [];
  if (!Array.isArray(value)) throw new Error(`${SETTINGS_PATH}: hooks.${event} is not a list`);
  const groups = /** @type {unknown[]} */ (value);
  const at = groups.findIndex((group) => guardIndex(group, matcher) >= 0);
  if (at < 0) return [...groups, { ...(matcher ? { matcher } : {}), hooks: [hook] }];
  const group = /** @type {{ hooks: unknown[] }} */ (groups[at]);
  return groups.with(at, { ...group, hooks: group.hooks.with(guardIndex(group, matcher), hook) });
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
  const pinned = objectAt(marketplace, 'source').ref;
  if (asked) return asked;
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
 * The committed settings wired to the plugin; settings init cannot read are a note.
 * @param {string} repoRoot @param {Plugin} plugin @param {string | undefined} ref a ref asked for
 * @returns {PlanPart}
 */
export function settingsPlan(repoRoot, plugin, ref) {
  try {
    return only(wiredSettings(repoRoot, plugin, ref));
  } catch (e) {
    return { changes: [], notes: [`${errorMessage(e)}: init leaves it alone`] };
  }
}

/**
 * CLAUDE.md with the required-gates line at its end, once; created when there is none.
 * @param {string} repoRoot @returns {PlanPart}
 */
export function claudeMdPlan(repoRoot) {
  const before = readText(repoRoot, CLAUDE_MD);
  if (before !== null && linesOf(before).includes(REQUIRED_GATES_LINE)) return only(undefined);
  const eol = eolOf(before);
  const kept = before === null || before === '' || before.endsWith('\n') ? (before ?? '') : `${before}${eol}`;
  return only({ path: CLAUDE_MD, before, after: `${kept}${REQUIRED_GATES_LINE}${eol}`, why: 'the required-gates line' });
}
