// Status-neutral notes: carried into the result, printed, and never part of the verdict.
import { describe, expect, test } from 'vitest';
import { formatResult, runCheck, verdict } from '../runner/run.mjs';

/**
 * Runs a fake check that returns `outcome`, the way the runner runs a real one.
 * @param {import('../runner/run.mjs').Outcome} outcome
 * @param {{ required?: boolean }} [policy]
 * @returns {Promise<import('../runner/run.mjs').CheckResult>}
 */
function resultOf(outcome, { required = true } = {}) {
  const check = /** @type {import('../runner/run.mjs').Check} */ (/** @type {unknown} */ ({
    name: 'fake-check',
    kind: 'change-scoped',
    applies: () => true,
    run: () => Promise.resolve(outcome),
  }));
  const ctx = /** @type {import('../runner/run.mjs').CheckContext} */ (/** @type {unknown} */ ({
    configHash: 'hash',
    scope: { description: 'manual: test', stateId: 'commit:abc' },
    policy: { required },
    handoffs: new Map(),
  }));
  return runCheck(check, ctx);
}

describe('status-neutral notes', () => {
  test('a check that returns notes has them in its result', async () => {
    const result = await resultOf({ status: 'PASS', notes: ['src/a.ts was not scored; the repo accepts that'] });
    expect(result).toMatchObject({ status: 'PASS', notes: ['src/a.ts was not scored; the repo accepts that'] });
  });

  test('a check that returns none has an empty list', async () => {
    expect((await resultOf({ status: 'PASS' })).notes).toEqual([]);
  });

  test('a SKIP without a reason becomes ERROR but keeps its notes', async () => {
    expect(await resultOf({ status: 'SKIP', skipReason: '', notes: ['a.ts waived'] })).toMatchObject({ status: 'ERROR', notes: ['a.ts waived'] });
  });

  test('the terminal output prints each note on its own note: line', async () => {
    const result = await resultOf({ status: 'SKIP', skipReason: 'nothing to score', notes: ['a.ts not scored', 'b.ts not scored'] });
    const lines = formatResult({ ...result, durationMs: 0 }).split('\n');
    expect(lines).toEqual([
      'SKIP  fake-check [0.0s]',
      '      skipped: nothing to score',
      '      note: a.ts not scored',
      '      note: b.ts not scored',
    ]);
  });

  test('a PASS check with notes leaves the verdict PASS', async () => {
    expect(verdict([await resultOf({ status: 'PASS', notes: ['a.ts not scored'] })])).toBe('PASS');
  });

  test('a required check that is SKIP with notes does not block', async () => {
    expect(verdict([await resultOf({ status: 'SKIP', skipReason: 'all waived', notes: ['a.ts waived'] }, { required: true })])).toBe('PASS');
  });

  test('notes do not soften a required FAIL', async () => {
    expect(verdict([await resultOf({ status: 'FAIL', findings: [{ message: 'bad' }], notes: ['a.ts waived'] })])).toBe('BLOCK');
  });
});
