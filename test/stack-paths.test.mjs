import { describe, expect, test } from 'vitest';
import { dotnetChanges } from '../runner/checks/dotnet-tests.mjs';
import { tsPackages } from '../runner/checks/ts-packages.mjs';
import { fileKind, isStackSource } from '../runner/file-kinds.mjs';
import { underPath } from '../runner/glob.mjs';
import { planMutation } from '../runner/mutation/plan.mjs';

const CHANGED = [
  'frontend/src/a.ts',
  'frontend/src/a.test.ts',
  'frontend/package.json',
  'frontend-old/x.ts',
  'shared/ui/b.tsx',
  'shared/uix/c.ts',
  'backend/A.cs',
  'backend.Tests/T.cs',
  'README.md',
];

/**
 * A check context with only what the membership helpers read.
 * @param {{ typescript?: string[], dotnet?: string[] }} paths
 * @param {string[]} [deleted]
 * @returns {import('../runner/run.mjs').CheckContext}
 */
function contextWith(paths, deleted = []) {
  const stacks = {
    ...(paths.typescript ? { typescript: { paths: paths.typescript } } : {}),
    ...(paths.dotnet ? { dotnet: { paths: paths.dotnet, solution: 'App.slnx', excludeAssemblies: [] } } : {}),
  };
  const changes = Object.fromEntries(CHANGED.map((f) => [f, 'all']));
  return /** @type {import('../runner/run.mjs').CheckContext} */ (
    /** @type {unknown} */ ({ repoRoot: '/repo', config: { stacks }, scope: { changes, deleted } })
  );
}

describe('underPath', () => {
  test('matches the path itself and everything under it', () => {
    expect(underPath('frontend', 'frontend')).toBe(true);
    expect(underPath('frontend', 'frontend/src/a.ts')).toBe(true);
    expect(underPath('main.py', 'main.py')).toBe(true);
  });

  test('does not match a sibling that shares a prefix, nor a parent', () => {
    expect(underPath('frontend', 'frontend-old/a.ts')).toBe(false);
    expect(underPath('frontend', 'frontend.ts')).toBe(false);
    expect(underPath('frontend/src', 'frontend/a.ts')).toBe(false);
  });

  test('treats . as the repo root, covering every file', () => {
    expect(underPath('.', 'a.ts')).toBe(true);
    expect(underPath('.', 'deep/down/a.ts')).toBe(true);
  });

  test('treats a wildcard as a literal character, not a glob', () => {
    expect(underPath('packages/*', 'packages/a/src/x.ts')).toBe(false);
  });
});

describe('stack membership', () => {
  test('TypeScript packages get the changed and deleted files under them, not under a sibling', () => {
    const packages = tsPackages(contextWith({ typescript: ['frontend', 'shared/ui'] }, ['frontend/src/gone.ts', 'frontend-old/y.ts']));
    expect(packages.map(({ path, changed, deleted }) => ({ path, changed, deleted }))).toEqual([
      { path: 'frontend', changed: ['frontend/src/a.ts', 'frontend/src/a.test.ts', 'frontend/package.json'], deleted: ['frontend/src/gone.ts'] },
      { path: 'shared/ui', changed: ['shared/ui/b.tsx'], deleted: [] },
    ]);
  });

  test('.NET changes are the files under the stack paths, with deletions when asked', () => {
    const ctx = contextWith({ dotnet: ['backend'] }, ['backend/Old.cs', 'backend.Tests/Gone.cs']);
    expect(dotnetChanges(ctx)).toEqual(['backend/A.cs']);
    expect(dotnetChanges(ctx, { includeDeleted: true })).toEqual(['backend/A.cs', 'backend/Old.cs']);
  });

  test('. puts every file in the stack', () => {
    const ctx = contextWith({ typescript: ['.'], dotnet: ['.'] });
    expect(tsPackages(ctx)[0]?.changed).toEqual(CHANGED);
    expect(dotnetChanges(ctx)).toEqual(CHANGED);
    expect(CHANGED.filter((f) => isStackSource(ctx.config, ['typescript'], f))).toEqual([
      'frontend/src/a.ts',
      'frontend-old/x.ts',
      'shared/ui/b.tsx',
      'shared/uix/c.ts',
    ]);
  });

  test('the mutation plan takes the changed source files under the stack paths', () => {
    const plan = (/** @type {'typescript' | 'dotnet'} */ stack, /** @type {string[]} */ stackPaths, /** @type {string[]} */ changed) =>
      planMutation({ stack, stackPaths, criticalPaths: ['**'], tracked: CHANGED, changed, target: { kind: 'scope' } }).files;
    expect(plan('typescript', ['frontend', 'shared/ui'], ['frontend/src/a.ts', 'frontend-old/x.ts', 'shared/ui/b.tsx', 'shared/uix/c.ts'])).toEqual([
      'frontend/src/a.ts',
      'shared/ui/b.tsx',
    ]);
    expect(plan('dotnet', ['backend'], ['backend/A.cs', 'backend.Tests/T.cs'])).toEqual(['backend/A.cs']);
    expect(plan('typescript', ['.'], ['frontend-old/x.ts', 'shared/uix/c.ts'])).toEqual(['frontend-old/x.ts', 'shared/uix/c.ts']);
  });

  test.each([
    [['frontend', 'shared/ui'], ['backend']],
    [['.'], ['.']],
  ])('the stack checks and the source-file rule agree on which source files are in the stack (%j)',(typescript, dotnet) => {
    const ctx = contextWith({ typescript, dotnet });
    const inPackages = tsPackages(ctx).flatMap((p) => p.changed).filter((f) => fileKind('typescript', f) === 'source');
    expect(inPackages.length).toBeGreaterThan(0);
    expect(inPackages).toEqual(CHANGED.filter((f) => isStackSource(ctx.config, ['typescript'], f)));
    const dotnetSources = dotnetChanges(ctx).filter((f) => fileKind('dotnet', f) === 'source');
    expect(dotnetSources).toEqual(CHANGED.filter((f) => isStackSource(ctx.config, ['dotnet'], f)));
  });
});
