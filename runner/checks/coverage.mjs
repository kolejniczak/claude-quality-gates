// The coverage a test check hands to the CRAP check that scores from it. The handoff is run-local
// and typed: it never enters the public result, and a consumer reaches it only through the
// producer's public status, so coverage from a run that did not pass is never scored.

/**
 * Coverage by the check that produces it; paths are absolute.
 * @typedef {{
 *   vitest: { package: string, file: string }[],
 *   'dotnet-tests': { dir: string },
 * }} CoverageByProducer
 * @typedef {keyof CoverageByProducer} CoverageProducer
 * @typedef {CoverageByProducer[CoverageProducer]} Coverage
 */

/**
 * The producer's coverage when it passed in this run; otherwise the consumer's outcome.
 * @template {CoverageProducer} P
 * @param {Pick<import('../run.mjs').CheckContext, 'results' | 'handoffs'>} ctx
 * @param {P} producer
 * @returns {{ coverage: CoverageByProducer[P] } | { outcome: import('../run.mjs').Outcome }}
 */
export function upstreamCoverage(ctx, producer) {
  const result = ctx.results.get(producer);
  if (!result) return { outcome: { status: 'ERROR', error: `the ${producer} check did not run in this run, so there is no coverage` } };
  if (result.status === 'SKIP') return { outcome: { status: 'SKIP', skipReason: `${producer} skipped: ${result.skipReason}` } };
  if (result.status !== 'PASS') return { outcome: { status: 'ERROR', error: `${producer} is ${result.status}; coverage from this run is not trusted` } };
  const coverage = ctx.handoffs.get(producer);
  if (!coverage) return { outcome: { status: 'ERROR', error: `${producer} recorded no coverage` } };
  // runCheck stores a check's handoff under its own name, and each producer hands off its own type.
  return { coverage: /** @type {CoverageByProducer[P]} */ (coverage) };
}
