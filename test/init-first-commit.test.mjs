// The promise init makes a new user: the first commit after init passes the gates they have
// installed and does not block on tools they lack; and fail closed still holds for what init
// turned on, so a check whose tool goes missing afterwards ERRORs and blocks. The gates run as
// the commit hook runs them: the CLI in a child process, with a PATH of fake tools and git.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { findOnPath } from '../runner/exec.mjs';
import { parseJson } from '../runner/json.mjs';
import { PINNED } from '../runner/pins.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { makeRepo } from './support/git-repo.mjs';
import { previewId, runInit } from './support/init-run.mjs';
import { pathTools, tokenlessEnv } from './support/path-tools.mjs';

const CLI = resolve('runner/cli.mjs');
const GIT_DIR = dirname(/** @type {string} */ (findOnPath('git')));

/**
 * A repo like the reviewer's: a TypeScript package whose lock file is committed and whose
 * packages are not installed yet (no npm ci), so every check that needs them is off.
 */
function reviewerRepo() {
  const repo = makeRepo('qg-first-commit-');
  repo.write('.gitignore', 'node_modules/\n');
  repo.write('package.json', JSON.stringify({ name: 'app', private: true, devDependencies: { typescript: '5.9.3' } }, null, 2));
  repo.write('package-lock.json', JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': {}, 'node_modules/typescript': { version: '5.9.3', dev: true } } }, null, 2));
  repo.write('src/app.ts', 'export const one = 1;\n');
  repo.commitAll('base');
  return repo;
}

/**
 * The commit gate on the staged changes, run like the commit hook runs it, with `bin` and git on
 * PATH and no CodeScene token.
 * @param {string} root @param {string} bin
 */
function commitGate(root, bin) {
  const run = spawnSync(process.execPath, [CLI, '--mode', 'commit', '--repo', root], { cwd: root, env: tokenlessEnv(bin, GIT_DIR), encoding: 'utf8' });
  const report = /** @type {{ verdict: string, results: { check: string, status: string, error: string | null }[] }} */ (
    parseJson(readFileSync(join(root, '.metrics', 'quality-gates', 'last-run.json'), 'utf8'))
  );
  return { code: run.status, verdict: report.verdict, results: report.results.map((r) => [r.check, r.status]), report };
}

describe('the first commit after init', () => {
  test('passes with only gitleaks installed; then an enabled check that loses its tool ERRORs and blocks', async () => {
    const repo = reviewerRepo();
    const withGitleaks = pathTools({ gitleaks: GITLEAKS.clean });
    const preview = await runInit(repo, withGitleaks);
    expect((await runInit(repo, withGitleaks, { apply: previewId(preview.out) })).code).toBe(0);
    repo.write('src/app.ts', 'export const one = 1;\nexport const two = 2;\n');
    repo.git('add', '-A');

    const first = commitGate(repo.root, withGitleaks);
    const lost = commitGate(repo.root, pathTools({}));

    expect({ code: first.code, verdict: first.verdict, results: first.results }).toEqual({
      code: 0,
      verdict: 'PASS',
      results: [
        ['prettier', 'SKIP'],
        ['gitleaks', 'PASS'],
      ],
    });
    expect(lost.report.results[1]?.error).toBe(`gitleaks is not installed (not found on PATH). Install: ${PINNED.gitleaks.install}`);
    expect({ code: lost.code, verdict: lost.verdict, results: lost.results }).toEqual({
      code: 1,
      verdict: 'BLOCK',
      results: [
        ['prettier', 'SKIP'],
        ['gitleaks', 'ERROR'],
      ],
    });
  });
});
