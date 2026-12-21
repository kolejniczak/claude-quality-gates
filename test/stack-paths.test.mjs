import { describe, expect, test } from 'vitest';
import { dotnetChanges } from '../runner/checks/dotnet-tests.mjs';
import { tsPackages } from '../runner/checks/ts-packages.mjs';
import { fileKind, isStackSource } from '../runner/file-kinds.mjs';
import { exclusionEffects, underPath } from '../runner/glob.mjs';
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

describe('exclusionEffects', () => {
  const FILES = ['src/app.ts', 'src/crud/a.ts', 'src/crud/b.ts', 'src/crud/rules/r.ts', 'docs/x.md'];
  /** @param {string[]} globs */
  const effects = (globs) => exclusionEffects(globs, FILES).map(({ glob, matched, excluded }) => `${glob} ${matched}/${excluded}`);

  test.each([
    { name: 'counts what an exclusion takes out of what came before', globs: ['src/**', '!src/crud/**'], want: ['!src/crud/** 3/3'] },
    { name: 'a later entry that matches again takes a file back', globs: ['src/**', '!src/crud/**', 'src/crud/rules/**'], want: ['!src/crud/** 3/2'] },
    { name: 'a lone exclusion excludes from everything', globs: ['!**/crud/**'], want: ['!**/crud/** 3/3'] },
    { name: 'a file that was not critical anyway is matched, not excluded', globs: ['src/app.ts', '!src/crud/**'], want: ['!src/crud/** 3/0'] },
    { name: 'a file two exclusions match counts once, for the last', globs: ['src/**', '!src/crud/**', '!src/crud/a.ts'], want: ['!src/crud/** 3/2', '!src/crud/a.ts 1/1'] },
    { name: 'an exclusion repeated counts for the last copy', globs: ['src/**', '!src/crud/**', '!src/crud/**'], want: ['!src/crud/** 3/0', '!src/crud/** 3/3'] },
    { name: 'one that matches nothing', globs: ['src/**', '!lib/**'], want: ['!lib/** 0/0'] },
    { name: 'no exclusions, nothing listed', globs: ['src/**'], want: [] },
  ])('$name', ({ globs, want }) => {
    expect(effects(globs)).toEqual(want);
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
