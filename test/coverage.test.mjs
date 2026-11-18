// The coverage a test check hands to its CRAP check, behind the test check's public status.
import { describe, expect, test } from 'vitest';
import { upstreamCoverage } from '../runner/checks/coverage.mjs';
import { combine } from '../runner/checks/ts-packages.mjs';

/**
 * A run's results and handoffs, holding only what upstreamCoverage reads.
 * @param {Partial<import('../runner/run.mjs').CheckResult> | null} vitest the vitest result, or null when it did not run
 * @param {import('../runner/checks/coverage.mjs').Coverage} [handoff]
 */
function runState(vitest, handoff) {
  const results = new Map(vitest ? [['vitest', /** @type {import('../runner/run.mjs').CheckResult} */ ({ check: 'vitest', skipReason: null, ...vitest })]] : []);
  const handoffs = new Map(handoff ? [['vitest', handoff]] : []);
  return { results, handoffs };
}

const COVERAGE = [{ package: 'web', file: '/repo/out/web/coverage/coverage-final.json' }];

describe('upstreamCoverage', () => {
  test('a producer that did not run in this run is ERROR', () => {
    expect(upstreamCoverage(runState(null), 'vitest')).toEqual({
      outcome: { status: 'ERROR', error: 'the vitest check did not run in this run, so there is no coverage' },
    });
  });

  test('a producer that skipped makes the consumer SKIP with its reason', () => {
    expect(upstreamCoverage(runState({ status: 'SKIP', skipReason: 'no change under web in scope' }), 'vitest')).toEqual({
      outcome: { status: 'SKIP', skipReason: 'vitest skipped: no change under web in scope' },
    });
  });

  test.each(['FAIL', 'ERROR'])('a producer that is %s is ERROR, even with a handoff', (status) => {
    const result = upstreamCoverage(runState({ status: /** @type {'FAIL' | 'ERROR'} */ (status) }, COVERAGE), 'vitest');
    expect(result).toEqual({ outcome: { status: 'ERROR', error: `vitest is ${status}; coverage from this run is not trusted` } });
  });

  test('a producer that passed without handing off coverage is ERROR', () => {
    expect(upstreamCoverage(runState({ status: 'PASS' }), 'vitest')).toEqual({ outcome: { status: 'ERROR', error: 'vitest recorded no coverage' } });
  });

  test('a producer that passed gives its coverage', () => {
    expect(upstreamCoverage(runState({ status: 'PASS' }, COVERAGE), 'vitest')).toEqual({ coverage: COVERAGE });
  });
});

describe('combine', () => {
  test('hands off the coverage of every package', () => {
    const web = { package: 'web', file: '/out/web/coverage-final.json' };
    const api = { package: 'api', file: '/out/api/coverage-final.json' };
    const combined = combine([
      { status: 'PASS', coverage: [web] },
      { status: 'PASS', coverage: [api] },
    ]);
    expect(combined).toMatchObject({ status: 'PASS', coverage: [web, api] });
  });
});
