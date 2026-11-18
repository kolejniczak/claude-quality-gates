// Reads a mutation-testing-elements report (both Stryker tools write one) and turns it into a
// result, per the spec's table:
//   zero evaluated mutants                         SKIP (file count and reason; never PASS)
//   config not applied, wrong file selection        ERROR
//   every evaluated mutant killed (or timed out)    PASS
//   any survivor or no-coverage mutant              FAIL
// A suppression without a mutator and a reason, or a blanket `all`, also FAILs.

import { isNumber, isObject, optional, optionalString } from '../json.mjs';

/**
 * @typedef {{ killed: number, survived: number, noCoverage: number, timeout: number, ignored: number, compileError: number, runtimeError: number, pending: number }} Counts
 */

/**
 * The part of a mutation-testing-elements report the gate reads.
 * @typedef {{ line: number, column: number }} Position
 * @typedef {{ id: string, status: string, mutatorName: string, replacement?: string, location: { start: Position, end: Position } }} Mutant
 * @typedef {{ thresholds?: { high?: number, low?: number }, files: Record<string, { mutants?: Mutant[] }> }} MutationReport
 */

/** @param {unknown} p */
const isPosition = (p) => isObject(p) && isNumber(p.line) && isNumber(p.column);

/**
 * A mutant as the mutation-testing-elements schema requires it: id, status, mutator and a start
 * and end location (the parity tool keys mutants by location and replacement).
 * @param {unknown} m
 */
export const isMutant = (m) =>
  isObject(m) &&
  typeof m.id === 'string' &&
  typeof m.status === 'string' &&
  typeof m.mutatorName === 'string' &&
  optionalString(m.replacement) &&
  isObject(m.location) &&
  isPosition(m.location.start) &&
  isPosition(m.location.end);

/** @param {unknown} v */
const optionalNumber = optional(isNumber);

/**
 * The report, checked: thresholds, files, and each mutant's id, status, mutatorName and
 * location.start. A string is the error message.
 * @param {string} tool
 * @param {unknown} report
 * @returns {MutationReport | string}
 */
function readReport(tool, report) {
  if (!isObject(report) || !isObject(report.files)) return `${tool}'s report has no files`;
  const { thresholds } = report;
  if (thresholds !== undefined && !(isObject(thresholds) && optionalNumber(thresholds.high) && optionalNumber(thresholds.low))) {
    return `${tool}'s report has thresholds that are not numbers: ${JSON.stringify(thresholds)}`;
  }
  for (const [key, file] of Object.entries(report.files)) {
    if (!isObject(file) || (file.mutants !== undefined && !Array.isArray(file.mutants))) return `${tool}'s report has no mutants list for ${key}`;
    /** @type {unknown[]} */
    const mutants = file.mutants ?? [];
    const bad = mutants.find((m) => !isMutant(m));
    if (bad !== undefined) {
      return `${tool}'s report has a mutant without id, status, mutatorName or location in ${key}: ${JSON.stringify(bad).slice(0, 200)}`;
    }
  }
  return /** @type {MutationReport} */ (report);
}

// Statuses that mean a test run judged the mutant. Files outside the --mutate filter may still
// list compile errors and ignored mutants.
const TESTED = new Set(['Killed', 'Survived', 'NoCoverage', 'Timeout', 'RuntimeError']);

const STATUS = /** @type {const} */ ({
  Killed: 'killed', Survived: 'survived', NoCoverage: 'noCoverage', Timeout: 'timeout', Ignored: 'ignored',
  CompileError: 'compileError', RuntimeError: 'runtimeError', Pending: 'pending',
});

/**
 * @param {{
 *   tool: string,
 *   report: unknown,
 *   requested: string[],
 *   toRepo: (key: string) => string,
 *   exitCode: number | null,
 *   breakExit: number,
 *   audit: { suppressions: import('./suppressions.mjs').Suppression[], problems: import('./suppressions.mjs').SuppressionProblem[] },
 * }} input
 * @returns {import('../run.mjs').Outcome}
 */
export function evaluateMutation({ tool, report: raw, requested, toRepo, exitCode, breakExit, audit }) {
  /** @param {string} error @returns {import('../run.mjs').Outcome} */
  const error = (error) => ({ status: 'ERROR', error });
  const report = readReport(tool, raw);
  if (typeof report === 'string') return error(report);
  const { high, low } = report.thresholds ?? {};
  if (high !== 100 || low !== 100) {
    return error(`${tool}'s report has thresholds high ${high}, low ${low}, not 100/100: the gate's configuration was not applied`);
  }

  /** @type {Map<string, Mutant[]>} */
  const files = new Map(Object.entries(report.files).map(([key, f]) => [toRepo(key), f.mutants ?? []]));
  for (const f of requested) {
    if (!files.has(f)) return error(`${f} is not in the report: wrong file selection, or the file belongs to nothing ${tool} mutated`);
  }
  for (const [f, mutants] of files) {
    if (!requested.includes(f) && mutants.some((m) => TESTED.has(m.status))) {
      return error(`${f} has tested mutants but was not asked for: the file selection is wider than planned`);
    }
  }

  const counted = countMutants(requested.map((f) => files.get(f) ?? []));
  if (typeof counted === 'string') return error(counted);
  const counts = counted;
  /** @type {import('../run.mjs').Finding[]} */
  const findings = [];
  for (const f of requested) {
    for (const m of files.get(f) ?? []) {
      if (m.status === 'Survived' || m.status === 'NoCoverage') {
        const at = m.location.start;
        findings.push({ file: f, line: at.line, mutator: m.mutatorName, message: `${m.status}: ${m.mutatorName} mutant at ${at.line}:${at.column}` });
      }
    }
  }
  findings.sort((a, b) => (a.file === b.file ? Number(a.line) - Number(b.line) : String(a.file) < String(b.file) ? -1 : 1));
  if (counts.pending > 0) return error(`${tool} left ${counts.pending} mutant(s) pending: the run did not finish`);
  const survivors = counts.survived + counts.noCoverage;
  if (exitCode === 0 && survivors > 0) return error(`${tool} exited 0 with ${survivors} survivor(s): the break threshold did not apply`);
  if (exitCode === breakExit && survivors === 0) return error(`${tool} exited ${exitCode} without a survivor; see command.log`);

  findings.push(...audit.problems.map((p) => ({ file: p.file, line: p.line, message: p.message })));
  const details = {
    files: requested,
    counts,
    newSuppressions: audit.suppressions.filter((s) => s.isNew).map((s) => `${s.file}:${s.line} ${s.mutators.join(',')}: ${s.reason}`),
    suppressions: audit.suppressions.length,
  };
  const evaluated = counts.killed + counts.survived + counts.noCoverage + counts.timeout;
  if (evaluated === 0 && findings.length === 0) {
    const n = requested.length;
    const files = `${n} file${n === 1 ? '' : 's'} in scope`;
    const invalid = counts.compileError + counts.runtimeError;
    const skipReason = invalid > 0
      ? `${files}, but none of its ${invalid} mutants could be tested (${counts.compileError} compile errors, ${counts.runtimeError} runtime errors)`
      : `${files}, but ${tool} produced no mutant to test (0 evaluated)`;
    return { status: 'SKIP', skipReason, details };
  }
  return { status: findings.length ? 'FAIL' : 'PASS', findings, details };
}

/**
 * Mutants by status, or an error message for a status the schema does not know.
 * @param {{ id?: string, status: string }[][]} mutantLists only the status is counted
 * @returns {Counts | string}
 */
export function countMutants(mutantLists) {
  /** @type {Counts} */
  const counts = { killed: 0, survived: 0, noCoverage: 0, timeout: 0, ignored: 0, compileError: 0, runtimeError: 0, pending: 0 };
  for (const mutants of mutantLists) {
    for (const m of mutants) {
      const key = STATUS[/** @type {keyof typeof STATUS} */ (m.status)];
      if (!key) return `mutant ${m.id} has unknown status ${m.status}`;
      counts[key]++;
    }
  }
  return counts;
}
