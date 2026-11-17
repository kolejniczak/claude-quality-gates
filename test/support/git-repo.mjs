import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * A throwaway git repository for tests.
 * @param {string} [prefix]
 */
export function makeRepo(prefix = 'qg-repo-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repo = {
    root,
    /** @param {string[]} args */
    git(...args) {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    },
    /** @param {string} path @param {string} content */
    write(path, content) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
      return repo;
    },
    /** @param {string} message */
    commitAll(message) {
      repo.git('add', '-A');
      repo.git('commit', '-q', '-m', message);
      return repo.git('rev-parse', 'HEAD');
    },
  };
  repo.git('init', '-q', '-b', 'main');
  repo.git('config', 'user.name', 'Test');
  repo.git('config', 'user.email', 'test@example.invalid');
  repo.git('config', 'core.autocrlf', 'false');
  repo.git('config', 'commit.gpgsign', 'false');
  return repo;
}

/** @param {number} n @param {string} [prefix] */
export const lines = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n';
