import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { trackedFiles } from '../runner/mutation/common.mjs';
import { makeRepo } from './support/git-repo.mjs';

test('trackedFiles lists tracked and untracked files, not ignored or staged-deleted ones', () => {
  const repo = makeRepo();
  repo
    .write('.gitignore', 'build/\n')
    .write('src/kept.ts', 'kept\n')
    .write('src/staged-gone.ts', 'gone\n')
    .write('src/disk-gone.ts', 'gone\n');
  repo.commitAll('base');
  repo.git('rm', '-q', 'src/staged-gone.ts');
  rmSync(join(repo.root, 'src/disk-gone.ts'));
  repo.write('src/new.ts', 'new\n').write('src/zażółć.ts', 'pl\n').write('build/out.js', 'built\n');

  expect(trackedFiles(repo.root).sort()).toEqual([
    '.gitignore',
    'src/disk-gone.ts',
    'src/kept.ts',
    'src/new.ts',
    'src/zażółć.ts',
  ]);
});
