import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditSuppressions } from './suppressions.mjs';

/**
 * Suppression audit over the files to mutate; suppressions on changed lines are new.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('../file-kinds.mjs').Stack} stack
 * @param {string[]} files
 */
export function auditFiles(ctx, stack, files) {
  /** @type {ReturnType<typeof auditSuppressions>} */
  const all = { suppressions: [], problems: [] };
  for (const file of files) {
    const change = ctx.scope.changes[file];
    const one = auditSuppressions({ file, text: readFileSync(join(ctx.repoRoot, file), 'utf8'), stack, changed: change ?? [] });
    all.suppressions.push(...one.suppressions);
    all.problems.push(...one.problems);
  }
  return all;
}

/**
 * The outcome with the changed source files a scoped run did not mutate because criticalPaths
 * leave them out: a note with their count and the files in the details. A note never changes the
 * status, so the skip shows on every run without blocking it. Unchanged when there are none.
 * @param {import('../run.mjs').Outcome} outcome
 * @param {string[]} files
 * @returns {import('../run.mjs').Outcome}
 */
export function withNotMutated(outcome, files) {
  if (files.length === 0) return outcome;
  const howMany = files.length === 1 ? '1 file' : `${files.length} files`;
  return { ...outcome, notes: [...(outcome.notes ?? []), `not mutated (outside criticalPaths): ${howMany}`], details: { ...outcome.details, notMutated: files } };
}

/** @param {import('./plan.mjs').MutateTarget} target */
export const targetLabel = (target) =>
  target.kind === 'all' ? 'all critical paths' : target.kind === 'path' ? target.path : 'critical paths changed in scope';
