// Which checks init turns on: each one that applies to the repo's stacks and whose tools doctor
// finds at their pins. codescene also needs a CodeScene token, and a CRAP check needs the test
// check whose coverage it reads. The config turns each other check off (`enabled: false`). On a
// repo with a config, init proposes turning checks on or off as a diff of it, and calls out each
// check it would turn off: an enabled check whose tool is gone still ERRORs and blocks until then.

import { rowsByCheck } from '../doctor.mjs';
import { isObject } from '../json.mjs';
import { CHECKS } from '../run.mjs';
import { jsonLike } from './text-file.mjs';

const CONFIG_PATH = '.claude/quality-gates.json';
/** The title of the preview's checks section. */
export const CHECKS_TITLE = 'checks (to turn one that is off on: fix what it says, then rerun init)';
/** @type {Problem} */
const NO_TOKEN = { what: 'no CodeScene token', fix: 'set CS_ACCESS_TOKEN' };

/** The test check whose coverage each CRAP check reads. @type {Partial<Record<CheckName, CheckName>>} */
const COVERAGE_FROM = { crap: 'dotnet-tests', 'ts-crap': 'vitest' };

/**
 * @typedef {import('../config.mjs').CheckName} CheckName
 * @typedef {import('./text-file.mjs').PlanPart} PlanPart
 * @typedef {{ what: string, fix?: string }} Problem what keeps a check off, and what to do about it
 * @typedef {{ name: CheckName, problems: Problem[] }} CheckState a check that applies, on when it has no problem
 */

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
    const from = COVERAGE_FROM[name];
    if (from && states.find((s) => s.name === from)?.problems.length) problems.push({ what: `it reads the coverage of ${from}, which is off` });
    states.push({ name, problems });
  }
  return states;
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
  const on = states.filter((s) => !s.problems.length).map((s) => s.name);
  const off = states.filter((s) => s.problems.length);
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
  const { value, on, off } = withStates(current.raw, states);
  if (!on.length && !off.length) return { changes: [], notes: [] };
  const one = off.length === 1;
  const offNow = `turn off ${off.join(', ')}, which ${one ? 'is' : 'are'} on now`;
  const why = [...(on.length ? [`turn on ${on.join(', ')}`] : []), ...(off.length ? [offNow] : [])].join('; ');
  const notes = off.length
    ? [
        one
          ? `init turns off ${off[0]}, which is on now (checks says why): applying this takes it out of the gates; until then it ERRORs and blocks. To keep it on, fix what checks says and rerun init.`
          : `init turns off ${off.join(', ')}, which are on now (checks says why): applying this takes them out of the gates; until then they ERROR and block. To keep them on, fix what checks says and rerun init.`,
      ]
    : [];
  return { changes: [{ path: CONFIG_PATH, before: current.text, after: jsonLike(current.text, value), why }], notes };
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
    const found = checks[name];
    const policy = isObject(found) ? { ...found } : {};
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
