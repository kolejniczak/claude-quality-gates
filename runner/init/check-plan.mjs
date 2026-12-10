// Which checks init turns on: each one that applies to the repo's stacks and whose tools doctor
// finds at their pins. codescene also needs a CodeScene token, and a check that runs on another
// (a CRAP check on its test check's coverage, stryker-js on vitest) needs that one on. The config
// turns each other check off (`enabled: false`). On a repo with a config, init proposes turning
// checks on or off as a diff of it, and calls out each one: an enabled check whose tool is gone
// still ERRORs and blocks until then, and a check turned off by hand may be off on purpose.

import { CONFIG_PATH } from '../config.mjs';
import { rowsByCheck } from '../doctor.mjs';
import { isObject } from '../json.mjs';
import { CHECKS } from '../run.mjs';
import { deleteIn, setIn } from './json-text.mjs';
import { jsonLike } from './text-file.mjs';

/** The title of the preview's checks section. */
export const CHECKS_TITLE = 'checks (to turn one that is off on: fix what it says, then rerun init)';
/** @type {Problem} */
const NO_TOKEN = { what: 'no CodeScene token', fix: 'set CS_ACCESS_TOKEN (init does not count a cs auth login session)' };

/** The check each check runs on, and how. @type {Partial<Record<CheckName, { check: CheckName, how: string }>>} */
const RUNS_ON = {
  crap: { check: 'dotnet-tests', how: 'it reads the coverage of' },
  'ts-crap': { check: 'vitest', how: 'it reads the coverage of' },
  'stryker-js': { check: 'vitest', how: 'it runs the tests with' },
};

/**
 * @typedef {import('../config.mjs').CheckName} CheckName
 * @typedef {import('./text-file.mjs').PlanPart} PlanPart
 * @typedef {{ what: string, fix?: string }} Problem what keeps a check off, and what to do about it
 * @typedef {{ name: CheckName, problems: Problem[] }} CheckState a check that applies, on when it has no problem
 */

/** Whether nothing keeps a check off. @param {CheckState} state */
const isOn = (state) => !state.problems.length;

/**
 * Each check that applies to the config's stacks, in run order, with what keeps it off.
 * @param {{ repoRoot: string, config: import('../config.mjs').Config, env: NodeJS.ProcessEnv }} repo
 * @returns {Promise<CheckState[]>}
 */
export async function checkStates(repo) {
  const applying = CHECKS.filter((check) => check.applies(repo.config));
  const rows = await rowsByCheck(applying, repo);
  /** @type {CheckState[]} */
  const states = [];
  for (const { name } of applying) {
    const problems = (rows.get(name) ?? []).filter((row) => row.status !== 'OK').map(rowProblem);
    if (name === 'codescene' && !repo.env.CS_ACCESS_TOKEN) problems.push(NO_TOKEN);
    states.push({ name, problems: [...problems, ...baseOff(name, states)] });
  }
  return states;
}

/**
 * The problem of a check whose base check (RUNS_ON) is off; none when it has no base or that is on.
 * @param {CheckName} name @param {CheckState[]} states the states so far: a base runs first
 * @returns {Problem[]}
 */
function baseOff(name, states) {
  const base = RUNS_ON[name];
  if (!base) return [];
  const state = states.find((s) => s.name === base.check);
  return state && !isOn(state) ? [{ what: `${base.how} ${base.check}, which is off` }] : [];
}

/**
 * What a doctor row that is not OK says keeps its check off.
 * @param {import('../doctor.mjs').Row} row @returns {Problem}
 */
function rowProblem({ status, tool, pinned, found, fix }) {
  if (status === 'MISSING') return { what: `${tool} not found (pinned ${pinned})`, fix };
  if (status === 'WRONG') return { what: `${tool} found ${found}, pinned ${pinned}`, fix };
  return { what: `${tool} cannot be checked`, fix };
}

/** The preview's checks section. @param {CheckState[]} states */
export function checkLines(states) {
  const on = states.filter(isOn).map((s) => s.name);
  const off = states.filter((s) => !isOn(s));
  const problemLines = (/** @type {Problem} */ p) => [`         ${p.what}`, ...(p.fix ? [`           ${p.fix}`] : [])];
  return [CHECKS_TITLE, `  on   ${on.join(', ') || 'none'}`, ...off.flatMap((s) => [`  off  ${s.name}`, ...s.problems.flatMap(problemLines)])];
}

/**
 * The config change: a new config for the stacks with the checks that are off turned off, or in a
 * repo with a config, each check turned on or off as `states` says.
 * @param {{ text: string, raw: Record<string, unknown> } | null} current the config there, when it loads
 * @param {object} stacks the stacks a new config is for @param {CheckState[]} states
 * @returns {PlanPart}
 */
export function configPlan(current, stacks, states) {
  if (!current) {
    const after = jsonLike(null, withStates({ stacks }, states).value);
    return { changes: [{ path: CONFIG_PATH, before: null, after, why: "the gates' config, for the stacks above and the checks below" }], notes: [] };
  }
  const { on, off } = withStates(current.raw, states);
  if (!on.length && !off.length) return { changes: [], notes: [] };
  const why = [...(on.length ? [`turn on ${on.join(', ')}`] : []), ...(off.length ? [`turn off ${off.join(', ')}, which ${grammar(off).is} on now`] : [])].join('; ');
  const notes = [...(on.length ? [turnOnNote(on)] : []), ...(off.length ? [turnOffNote(off)] : [])];
  return { changes: [{ path: CONFIG_PATH, before: current.text, after: withEnabled(current.text, on, off), why }], notes };
}

/**
 * The config's text with only these checks' `enabled` changed, the rest as it is: `enabled: false`
 * added to each check in `off`, and taken from each in `on` (with an entry that leaves empty).
 * @param {string} text @param {CheckName[]} on @param {CheckName[]} off
 */
function withEnabled(text, on, off) {
  const turnedOff = off.reduce((out, name) => setIn(out, ['checks', name, 'enabled'], false), text);
  return on.reduce((out, name) => deleteIn(out, ['checks', name, 'enabled']), turnedOff);
}

/** The words that agree with a list of checks: one, or several. @param {CheckName[]} names */
const grammar = (names) =>
  names.length === 1
    ? { is: 'is', it: 'it', its: 'its', errors: 'ERRORs and blocks' }
    : { is: 'are', it: 'them', its: 'their', errors: 'ERROR and block' };

/** The call-out for checks a rerun turns off. @param {CheckName[]} off */
function turnOffNote(off) {
  const g = grammar(off);
  return `init turns off ${off.join(', ')}, which ${g.is} on now (checks says why): applying this takes ${g.it} out of the gates; until then ${g.it === 'it' ? 'it' : 'they'} ${g.errors}. To keep ${g.it} on, fix what checks says and rerun init.`;
}

/** The call-out for checks a rerun turns on: they may be off on purpose. @param {CheckName[]} on */
function turnOnNote(on) {
  const g = grammar(on);
  return `init turns on ${on.join(', ')}, which ${g.is} off now, because ${g.its} tools are there: if ${g.it === 'it' ? 'it is' : 'they are'} off on purpose, apply this and set ${g.its} enabled back to false by hand.`;
}

/**
 * The raw config with each check's `enabled` as `states` says: a check off gets `enabled: false`,
 * a check on loses it. Other settings, and checks `states` does not name, are kept.
 * @param {Record<string, unknown>} raw @param {CheckState[]} states
 * @returns {{ value: Record<string, unknown>, on: CheckName[], off: CheckName[] }} on, off: the checks it turns on and off
 */
function withStates(raw, states) {
  const checks = isObject(raw.checks) ? { ...raw.checks } : {};
  /** @type {CheckName[]} */ const on = [];
  /** @type {CheckName[]} */ const off = [];
  for (const { name, problems } of states) {
    const set = checks[name];
    const policy = isObject(set) ? { ...set } : {};
    const wanted = !problems.length;
    if (wanted === (policy.enabled !== false)) continue;
    (wanted ? on : off).push(name);
    if (wanted) delete policy.enabled;
    else policy.enabled = false;
    if (Object.keys(policy).length) checks[name] = policy;
    else delete checks[name];
  }
  // Spread over raw, checks keeps its place in the file; a checks left empty goes.
  const value = Object.keys(checks).length ? { ...raw, checks } : Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'checks'));
  return { value, on, off };
}
