import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { makeRepo } from './support/git-repo.mjs';

const HOOK = resolve(import.meta.dirname, '../.githooks/pre-push');

// A push from a linked worktree runs its hooks with GIT_DIR set to that worktree's git dir. A
// check that runs git in some other directory, as the test suite does in its throwaway repos,
// would then write into the pushing repo instead. The hook must clear those variables first.
test('the pre-push hook runs its check outside the pushing worktree’s git environment', () => {
  const repo = makeRepo('qg-hook-');
  const other = mkdtempSync(join(tmpdir(), 'qg-hook-other-'));
  const remote = mkdtempSync(join(tmpdir(), 'qg-hook-remote-'));
  spawnSync('git', ['init', '-q', '--bare', remote]);
  mkdirSync(join(repo.root, '.githooks'));
  copyFileSync(HOOK, join(repo.root, '.githooks', 'pre-push'));
  const leak = `const { execFileSync } = require('node:child_process');
const run = (args) => execFileSync('git', args, { cwd: ${JSON.stringify(other)} });
run(['init', '-q']);
run(['config', 'user.name', 'Leak']);`;
  repo
    .write('package.json', JSON.stringify({ scripts: { check: 'node leak.cjs' } }))
    .write('leak.cjs', leak)
    .commitAll('base');
  repo.git('config', 'core.hooksPath', '.githooks');
  const worktree = join(mkdtempSync(join(tmpdir(), 'qg-hook-wt-')), 'wt');
  repo.git('worktree', 'add', '-q', '-b', 'side', worktree);

  const push = spawnSync('git', ['push', '-q', remote, 'side'], { cwd: worktree, encoding: 'utf8' });

  expect(push.status).toBe(0);

  expect(repo.git('config', 'user.name')).toBe('Test');
  expect(spawnSync('git', ['config', 'user.name'], { cwd: other, encoding: 'utf8' }).stdout.trim()).toBe('Leak');
});
