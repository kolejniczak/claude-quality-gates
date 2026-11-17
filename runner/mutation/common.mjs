import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../git.mjs';
import { auditSuppressions } from './suppressions.mjs';

/** Files git knows of or would add (tracked plus untracked, not ignored). @param {string} repoRoot */
export function trackedFiles(repoRoot) {
  return git(repoRoot, ['ls-files', '-co', '--exclude-standard', '-z']).stdout.split('\0').filter(Boolean);
}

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

/** @param {import('./plan.mjs').MutateTarget} target */
export const targetLabel = (target) =>
  target.kind === 'all' ? 'all critical paths' : target.kind === 'path' ? target.path : 'critical paths changed in scope';
