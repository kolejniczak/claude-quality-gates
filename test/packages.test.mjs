// TypeScript stacks with more than one package, and how a package's lock file is found.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { gateRepo, tsPackage } from './support/gate-repo.mjs';

const LOCKED = { typescript: '5.6.3' };
const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

/**
 * A fake tsc: --showConfig is strict; a type check fails in any package folder named `api`.
 * The fake runs with the package as its working directory.
 */
const TSC = `if (args.includes('--version')) { console.log('Version 5.6.3'); process.exit(0); }
if (args.includes('--showConfig')) { console.log(JSON.stringify({ compilerOptions: { strict: true } })); process.exit(0); }
if (path.basename(process.cwd()) === 'api') { console.log("src/app.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'."); process.exit(2); }
process.exit(0);`;

/**
 * A repo with packages `web` and `api`, a feature branch that changes `changed` in each.
 * @param {Record<string, string>} tools
 * @param {{ before?: (repo: ReturnType<typeof gateRepo>) => void }} [o]
 */
function twoPackages(tools, o = {}) {
  const repo = gateRepo({ tools, config: { stacks: { typescript: { paths: ['web', 'api'] } } } });
  tsPackage(repo, 'web', LOCKED);
  tsPackage(repo, 'api', LOCKED);
  o.before?.(repo);
  repo.commitAll('two packages');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('web/src/app.ts', 'export const one = 2;\n');
  repo.write('api/src/app.ts', 'export const one = 3;\n');
  repo.commitAll('change both');
  return repo;
}

describe('several TypeScript packages', () => {
  test('one package failing fails the check, with that package\'s findings and every package\'s status', async () => {
    const repo = twoPackages({ tsc: TSC });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({
      status: 'FAIL',
      findings: [{ file: 'api/src/app.ts', line: 1, message: expect.stringContaining('TS2322') }],
      details: { packages: [{ status: 'PASS', package: 'web' }, { status: 'FAIL', package: 'api' }] },
    });
  });

  test('an ERROR in one package outranks a FAIL in another, and keeps both its error and the findings', async () => {
    const repo = twoPackages({ tsc: TSC }, { before: (r) => r.write('web/tsconfig.json', '{ "files": [] }\n') });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({
      status: 'ERROR',
      error: expect.stringMatching(/^web: tsconfig\.json lists no files and references no projects/),
      findings: [{ file: 'api/src/app.ts' }],
    });
  });

  test('a package that skips does not hide a package that passes', async () => {
    const prettier = `if (args.includes('--version')) { console.log('3.4.2'); process.exit(0); }
console.log('Checking formatting...'); console.log('All matched files use Prettier code style!'); process.exit(0);`;
    const repo = twoPackages({ prettier }, { before: (r) => tsPackage(r, 'web', { ...LOCKED, prettier: '3.4.2' }) });
    const { result } = await repo.gate(only('prettier'));
    expect(result('prettier')).toMatchObject({
      status: 'PASS',
      skipReason: null,
      details: { packages: [{ status: 'PASS', package: 'web' }, { status: 'SKIP' }] },
    });
  });
});

test('when every package skips, the check is SKIP with each package\'s reason, never PASS', async () => {
  const repo = twoPackages({});
  const { result } = await repo.gate(only('prettier'));
  expect(result('prettier')).toMatchObject({
    status: 'SKIP',
    skipReason: 'web does not use Prettier (no prettier in its package.json or config); api does not use Prettier (no prettier in its package.json or config)',
  });
});

describe('the lock file a package uses', () => {
  /** @param {(repo: ReturnType<typeof gateRepo>) => void} arrange */
  async function tscWith(arrange) {
    const repo = gateRepo({ tools: { tsc: TSC }, config: { stacks: { typescript: { paths: ['web'] } } } });
    tsPackage(repo, 'web', LOCKED);
    arrange(repo);
    repo.commitAll('web');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('web/src/app.ts', 'export const one = 2;\n');
    repo.commitAll('change');
    return (await repo.gate(only('tsc'))).result('tsc');
  }

  test('a workspace lock file at the repo root counts for the package', async () => {
    const result = await tscWith((repo) => {
      rmSync(join(repo.root, 'web/package-lock.json'));
      repo.write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'web/node_modules/typescript': { version: '5.6.3' } } }));
    });
    expect(result).toMatchObject({ status: 'PASS', toolVersion: 'typescript 5.6.3' });
  });

  test('no lock file is ERROR saying to commit one', async () => {
    const result = await tscWith((repo) => rmSync(join(repo.root, 'web/package-lock.json')));
    expect(result).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/No package-lock\.json for .*web; tool versions come from the lock file/) });
  });

  test.each(['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'])('a %s is ERROR: only npm lock files are read', async (lock) => {
    const result = await tscWith((repo) => {
      rmSync(join(repo.root, 'web/package-lock.json'));
      repo.write(`web/${lock}`, 'not an npm lock\n');
    });
    expect(result).toMatchObject({ status: 'ERROR', error: expect.stringContaining(`${lock}: only npm lock files (package-lock.json) are supported`) });
  });

  test('a lock file from npm 6 (lockfileVersion 1) is ERROR', async () => {
    const result = await tscWith((repo) => repo.write('web/package-lock.json', JSON.stringify({ lockfileVersion: 1, dependencies: {} })));
    expect(result).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/is lockfileVersion 1; the runner reads version 2 or 3/) });
  });

  test('a lock file that is not JSON is ERROR', async () => {
    const result = await tscWith((repo) => repo.write('web/package-lock.json', '{ not json'));
    expect(result).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/package-lock\.json cannot be read/) });
  });
});
