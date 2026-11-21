import { isStackSource } from '../file-kinds.mjs';
import { toolStep } from '../tool-step.mjs';
import { decodeOrThrow, listOf, number, oneOf, optional, shape, string, tupleStartingWith } from '../decode.mjs';
import { parseJson } from '../json.mjs';

/** @template D @typedef {import('../decode.mjs').Infer<D>} Infer */

// Semgrep's JSON output: the part the check and the C# trial tool read.
const semgrepResult = shape({
  check_id: string,
  path: string,
  start: shape({ line: number }),
  end: optional(shape({ line: number })),
  extra: optional(shape({ message: optional(string), severity: optional(string) })),
});
const semgrepError = shape({
  type: optional(oneOf(string, tupleStartingWith(string))),
  level: optional(string),
  path: optional(string),
  rule_id: optional(string),
  message: optional(string),
});
const semgrepReport = shape({
  version: optional(string),
  results: listOf(semgrepResult),
  errors: listOf(semgrepError),
  paths: optional(shape({ scanned: optional(listOf(string)) })),
});

/**
 * @typedef {Infer<typeof semgrepResult>} SemgrepResult
 * @typedef {Infer<typeof semgrepError>} SemgrepError
 * @typedef {Infer<typeof semgrepReport>} SemgrepReport
 */

/**
 * Semgrep's report, checked field by field; a malformed one throws, naming the first bad field.
 * @param {string} text
 * @returns {SemgrepReport}
 */
export const readSemgrepReport = (text) => decodeOrThrow(semgrepReport, parseJson(text));

/** A semgrep error's type; PartialParsing comes as ["PartialParsing", locations]. @param {SemgrepError} e */
export const errorType = (e) => (Array.isArray(e.type) ? e.type[0] : (e.type ?? '?'));

/** @type {import('../run.mjs').Check} */
export const semgrep = {
  name: 'semgrep',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  run: (ctx) =>
    toolStep(ctx, 'semgrep', async (step) => {
      const files = Object.keys(ctx.scope.changes).filter((f) => isStackSource(ctx.config, ['typescript'], f));
      if (files.length === 0) return { status: 'SKIP', skipReason: 'no changed TypeScript source file in scope' };

      const reportFile = step.reportAt('semgrep.json');
      const configs = ctx.config.checks.semgrep.configs;
      // `--` ends the options: a file named -… is a path, not a flag.
      const args = ['scan', ...configs.flatMap((c) => ['--config', c]), '--metrics=off', '--disable-version-check', '--json', '--output', reportFile, '--', ...files];
      // Without --error, semgrep exits 0 with or without findings; anything else is its own
      // failure. Semgrep on Windows needs UTF-8 mode.
      await step.exec(args, { exitCodes: [0], env: { ...process.env, PYTHONUTF8: '1' } });
      const report = step.readReport(semgrepReport);
      failUnlessAllScanned(step, report, files);

      // Findings on changed lines fail; the rest of a touched file is counted, not judged.
      const failing = report.results.filter((r) => touchesChange(ctx.scope.changes, r));
      const findings = failing.map(toFinding);
      return { status: findings.length ? 'FAIL' : 'PASS', findings, details: { files, configs, onUnchangedLines: report.results.length - failing.length } };
    }),
};

/**
 * Ends the check with ERROR unless semgrep looked at all of `files`: it reported an error (a file
 * it could not parse, or a rule that failed), or it skipped a file.
 * @param {import('../tool-step.mjs').ToolStep} step
 * @param {SemgrepReport} report
 * @param {string[]} files
 */
function failUnlessAllScanned(step, report, files) {
  const problems = report.errors.filter((e) => e.level !== 'info');
  if (problems.length > 0) {
    const shown = problems.slice(0, 5).map((e) => `${errorType(e)} in ${e.path ?? e.rule_id ?? '?'}: ${e.message ?? ''}`.trim());
    step.fail(`semgrep reported ${problems.length} error(s): ${shown.join('; ')}`);
  }
  const scanned = new Set((report.paths?.scanned ?? []).map((p) => p.replaceAll('\\', '/')));
  const missed = files.filter((f) => !scanned.has(f));
  if (missed.length > 0) step.fail(`semgrep did not scan ${missed.join(', ')} (ignored or too large?)`);
}

/**
 * Whether a result touches a changed line: a whole-file change touches every result, and a result with no end covers its start line only.
 * @param {Record<string, import('../scope.mjs').FileChange>} changes
 * @param {SemgrepResult} r
 * @returns {boolean}
 */
const touchesChange = (changes, r) => {
  const change = changes[r.path.replaceAll('\\', '/')];
  if (change === 'all') return true;
  const from = r.start.line;
  const to = r.end?.line ?? from;
  return Array.isArray(change) && change.some((l) => l >= from && l <= to);
};

/**
 * A result as a finding: a missing severity shows as "?", and only the message's first line is kept.
 * @param {SemgrepResult} r
 * @returns {import('../run.mjs').Finding}
 */
const toFinding = (r) => ({
  file: r.path.replaceAll('\\', '/'),
  line: r.start.line,
  rule: r.check_id,
  message: `${r.extra?.severity ?? '?'} ${r.check_id}: ${(r.extra?.message ?? '').split('\n')[0]}`,
});
