/** @typedef {import('./gate-repo.mjs').RunReport['results'][number]} CheckResult */

/**
 * What the check decided: its result without the run's bookkeeping (timing, scope, config hash).
 * @param {CheckResult} r
 */
export const outcome = (r) => ({
  status: r.status,
  toolVersion: r.toolVersion,
  findings: r.findings,
  notes: r.notes,
  skipReason: r.skipReason,
  error: r.error,
  reportPath: r.reportPath,
  details: r.details,
});

/**
 * A whole outcome as `outcome` gives it: no findings, notes, skip reason, error, report or details
 * unless `fields` sets them.
 * @param {{ status: CheckResult['status'] } & Record<string, unknown>} fields (a value may be a matcher)
 */
export const wholeOutcome = (fields) => ({
  toolVersion: null,
  findings: [],
  notes: [],
  skipReason: null,
  error: null,
  reportPath: null,
  details: undefined,
  ...fields,
});
