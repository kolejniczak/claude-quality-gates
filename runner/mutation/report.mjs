// Reads a mutation-testing-elements report (both Stryker tools write one) and turns it into a
// result, per the spec's table:
//   zero evaluated mutants                         SKIP (file count and reason; never PASS)
//   config not applied, wrong file selection        ERROR
//   every evaluated mutant killed (or timed out)    PASS
//   any survivor or no-coverage mutant              FAIL
// A suppression without a mutator and a reason, or a blanket `all`, also FAILs.
// A run that writes no report because it found no mutant is judged here too: evaluateZeroMutants.

import { decode, formatFailure, listOf, number, optional, recordOf, shape, string } from '../decode.mjs';

/** @template D @typedef {import('../decode.mjs').Infer<D>} Infer */

/**
 * @typedef {{ killed: number, survived: number, noCoverage: number, timeout: number, ignored: number, compileError: number, runtimeError: number, pending: number }} Counts
 */

// The part of a mutation-testing-elements report the gate reads.
const position = shape({ line: number, column: number });
/**
 * A mutant as the mutation-testing-elements schema requires it: id, status, mutator and a start
 * and end location (the parity tool keys mutants by location and replacement).
 */
const mutant = shape({
  id: string,
  status: string,
  mutatorName: string,
  replacement: optional(string),
  location: shape({ start: position, end: position }),
});
const mutationReport = shape({
  thresholds: optional(shape({ high: optional(number), low: optional(number) })),
  files: recordOf(shape({ mutants: optional(listOf(mutant)) })),
});

/**
 * @typedef {Infer<typeof position>} Position
 * @typedef {Infer<typeof mutant>} Mutant
 * @typedef {Infer<typeof mutationReport>} MutationReport
 */

/** @param {unknown} m */
export const isMutant = (m) => decode(mutant, m).ok;

/**
 * The report, checked; a string is the error message, naming the first bad field.
 * @param {string} tool
 * @param {unknown} report
 * @returns {MutationReport | string}
 */
function readReport(tool, report) {
  const result = decode(mutationReport, report);
  return result.ok ? result.value : `${tool}'s report is malformed: ${formatFailure(result)}`;
}

// Statuses that mean a test run judged the mutant. Files outside the --mutate filter may still
// list compile errors and ignored mutants.
const TESTED = new Set(['Killed', 'Survived', 'NoCoverage', 'Timeout', 'RuntimeError']);

const STATUS = /** @type {const} */ ({
  Killed: 'killed', Survived: 'survived', NoCoverage: 'noCoverage', Timeout: 'timeout', Ignored: 'ignored',
  CompileError: 'compileError', RuntimeError: 'runtimeError', Pending: 'pending',
});

/**
 * @typedef {import('../run.mjs').Outcome} Outcome
 * @typedef {import('../run.mjs').Finding} Finding
 * @typedef {{ suppressions: import('./suppressions.mjs').Suppression[], problems: import('./suppressions.mjs').SuppressionProblem[] }} Audit
 * @typedef {{ file: string, mutants: Mutant[] }} RequestedFile a requested file and its mutants
 */

/**
 * The result of a mutation run: the first error in the order below, else SKIP, FAIL or PASS.
 * @param {{
 *   tool: string,
 *   report: unknown,
 *   requested: string[],
 *   toRepo: (key: string) => string,
 *   exitCode: number | null,
 *   breakExit: number,
 *   audit: Audit,
 * }} input
 * @returns {Outcome}
 */
export function evaluateMutation({ tool, report: raw, requested, toRepo, exitCode, breakExit, audit }) {
  const report = readReport(tool, raw);
  if (typeof report === 'string') return error(report);
  const thresholds = thresholdProblem(tool, report);
  if (thresholds) return error(thresholds);
  const files = mutantsByRepoPath(report, toRepo);
  const selection = selectionProblem(tool, files, requested);
  if (selection) return error(selection);

  // Every requested file is in the map now, so each lookup finds a list.
  const selected = requested.map((file) => ({ file, mutants: /** @type {Mutant[]} */ (files.get(file)) }));
  const counts = countMutants(selected.map((f) => f.mutants));
  if (typeof counts === 'string') return error(counts);
  const run = runProblem(tool, counts, exitCode, breakExit);
  if (run) return error(run);
  return verdict({ tool, requested, counts, audit, survivors: findingsOf(selected) });
}

/**
 * The result of a run that wrote no report because the tool instrumented `instrumented` files and
 * found no mutant in them: ERROR when that is not every requested file, else as for a report
 * with no mutant (FAIL on a suppression problem, otherwise SKIP).
 * @param {{ tool: string, instrumented: number, requested: string[], audit: Audit }} input
 * @returns {Outcome}
 */
export function evaluateZeroMutants({ tool, instrumented, requested, audit }) {
  if (instrumented !== requested.length) {
    return error(`${tool} instrumented ${instrumented} of ${requested.length} planned files: the mutate selection missed some`);
  }
  return verdict({ tool, requested, counts: noMutants(), audit, survivors: [] });
}

/**
 * SKIP when nothing was evaluated and nothing was found, else FAIL on a survivor or a suppression
 * problem, else PASS.
 * @param {{ tool: string, requested: string[], counts: Counts, audit: Audit, survivors: Finding[] }} run
 * @returns {Outcome}
 */
function verdict({ tool, requested, counts, audit, survivors }) {
  const findings = [...survivors, ...audit.problems.map((p) => ({ file: p.file, line: p.line, message: p.message }))];
  const details = detailsOf(requested, counts, audit);
  if (evaluatedOf(counts) === 0 && findings.length === 0) return { status: 'SKIP', skipReason: skipReasonOf(tool, requested.length, counts), details };
  return { status: findings.length ? 'FAIL' : 'PASS', findings, details };
}

/** @param {string} message @returns {Outcome} */
function error(message) {
  return { status: 'ERROR', error: message };
}

/**
 * Why the report does not carry the gate's 100/100 thresholds, or undefined when it does.
 * @param {string} tool @param {MutationReport} report
 * @returns {string | undefined}
 */
function thresholdProblem(tool, report) {
  const { high, low } = report.thresholds ?? {};
  if (high === 100 && low === 100) return undefined;
  return `${tool}'s report has thresholds high ${high}, low ${low}, not 100/100: the gate's configuration was not applied`;
}

/**
 * The report's mutants by the repo path of their file.
 * @param {MutationReport} report @param {(key: string) => string} toRepo
 * @returns {Map<string, Mutant[]>}
 */
const mutantsByRepoPath = (report, toRepo) =>
  new Map(Object.entries(report.files).map(([key, f]) => [toRepo(key), f.mutants ?? []]));

/**
 * Why the report's files are not the requested ones: a requested file is missing, or a file
 * nobody asked for has tested mutants. Undefined when the selection is right.
 * @param {string} tool @param {Map<string, Mutant[]>} files @param {string[]} requested
 * @returns {string | undefined}
 */
function selectionProblem(tool, files, requested) {
  const missing = requested.find((f) => !files.has(f));
  if (missing !== undefined) return `${missing} is not in the report: wrong file selection, or the file belongs to nothing ${tool} mutated`;
  const extra = [...files].find(([f, mutants]) => !requested.includes(f) && mutants.some((m) => TESTED.has(m.status)));
  if (extra) return `${extra[0]} has tested mutants but was not asked for: the file selection is wider than planned`;
  return undefined;
}

/**
 * Why the counts and the exit code say the run went wrong: mutants left pending, or an exit code
 * that disagrees with the survivors. Undefined when the run makes sense.
 * @param {string} tool @param {Counts} counts @param {number | null} exitCode @param {number} breakExit
 * @returns {string | undefined}
 */
function runProblem(tool, counts, exitCode, breakExit) {
  if (counts.pending > 0) return `${tool} left ${counts.pending} mutant(s) pending: the run did not finish`;
  const survivors = counts.survived + counts.noCoverage;
  if (exitCode === 0 && survivors > 0) return `${tool} exited 0 with ${survivors} survivor(s): the break threshold did not apply`;
  if (exitCode === breakExit && survivors === 0) return `${tool} exited ${exitCode} without a survivor; see command.log`;
  return undefined;
}

/**
 * A finding for each survivor and no-coverage mutant, by file and then by line.
 * @param {RequestedFile[]} selected
 * @returns {Finding[]}
 */
const findingsOf = (selected) =>
  selected
    .flatMap(({ file, mutants }) => mutants.filter(isSurvivor).map((m) => survivorFinding(file, m)))
    .sort(byFileThenLine);

/** @param {Mutant} m */
const isSurvivor = (m) => m.status === 'Survived' || m.status === 'NoCoverage';

/** @param {string} file @param {Mutant} m @returns {Finding} */
function survivorFinding(file, m) {
  const at = m.location.start;
  return { file, line: at.line, mutator: m.mutatorName, message: `${m.status}: ${m.mutatorName} mutant at ${at.line}:${at.column}` };
}

/** @param {Finding} a @param {Finding} b */
function byFileThenLine(a, b) {
  if (a.file === b.file) return Number(a.line) - Number(b.line);
  return String(a.file) < String(b.file) ? -1 : 1;
}

/** @param {string[]} requested @param {Counts} counts @param {Audit} audit */
const detailsOf = (requested, counts, audit) => ({
  files: requested,
  counts,
  newSuppressions: audit.suppressions.filter((s) => s.isNew).map((s) => `${s.file}:${s.line} ${s.mutators.join(',')}: ${s.reason}`),
  suppressions: audit.suppressions.length,
});

/** @param {Counts} counts */
const evaluatedOf = (counts) => counts.killed + counts.survived + counts.noCoverage + counts.timeout;

/**
 * Why nothing was evaluated: every mutant was invalid, or there were none.
 * @param {string} tool @param {number} fileCount the number of requested files @param {Counts} counts
 */
function skipReasonOf(tool, fileCount, counts) {
  const files = `${fileCount} file${fileCount === 1 ? '' : 's'} in scope`;
  const invalid = counts.compileError + counts.runtimeError;
  if (invalid > 0) {
    return `${files}, but none of its ${invalid} mutants could be tested (${counts.compileError} compile errors, ${counts.runtimeError} runtime errors)`;
  }
  return `${files}, but ${tool} produced no mutant to test (0 evaluated)`;
}

/** @returns {Counts} every status at 0 */
const noMutants = () => ({ killed: 0, survived: 0, noCoverage: 0, timeout: 0, ignored: 0, compileError: 0, runtimeError: 0, pending: 0 });

/**
 * Mutants by status, or an error message for a status the schema does not know.
 * @param {{ id?: string, status: string }[][]} mutantLists only the status is counted
 * @returns {Counts | string}
 */
export function countMutants(mutantLists) {
  const counts = noMutants();
  for (const mutants of mutantLists) {
    for (const m of mutants) {
      const key = STATUS[/** @type {keyof typeof STATUS} */ (m.status)];
      if (!key) return `mutant ${m.id} has unknown status ${m.status}`;
      counts[key]++;
    }
  }
  return counts;
}
