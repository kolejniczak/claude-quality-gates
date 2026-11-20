// Vitest setup: the suite runs git in throwaway repos (cwd only), so a GIT_DIR or GIT_WORK_TREE
// inherited from the caller, e.g. a git hook in a linked worktree, would point every such command
// at the caller's repo. Drop the per-repo variables git itself names before any test runs.
import { execFileSync } from 'node:child_process';

for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) {
  if (name) delete process.env[name];
}
