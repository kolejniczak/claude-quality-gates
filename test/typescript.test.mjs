import { describe, expect, test } from 'vitest';
import { gateRepo, tsPackage } from './support/gate-repo.mjs';

const LOCKED = { typescript: '5.6.3', eslint: '9.17.0', vitest: '2.1.8', '@vitest/coverage-istanbul': '2.1.8' };
const TS = { stacks: { typescript: { paths: ['web'] } } };

/**
 * A repo with a TypeScript package `web` and a feature branch that changes web/src/app.ts.
 * @param {Record<string, string>} tools
 * @param {{ config?: Record<string, any>, locked?: Record<string, string>, installed?: Record<string, string>, before?: (repo: any) => void }} [o]
 */
function tsRepo(tools, o = {}) {
  const repo = gateRepo({ tools, config: { ...TS, ...o.config } });
  tsPackage(repo, 'web', o.locked ?? LOCKED, o.installed);
  o.before?.(repo);
  repo.commitAll('web package');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write('web/src/app.ts', 'export const one: number = 1;\nexport const two = 2;\n');
  repo.commitAll('change app');
  return repo;
}

const only = (/** @type {string} */ checks) => ['--mode', 'manual', '--only', checks];

/** A fake tool that prints `version` for --version and otherwise runs `body`. */
const fake = (/** @type {string} */ version, /** @type {string} */ body) =>
  `if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n${body}`;

describe('tsc', () => {
  test('a type error FAILs with its file and line; tsc runs --noEmit on the package tsconfig', async () => {
    const repo = tsRepo({
      tsc: fake('Version 5.6.3', `console.log("src/app.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'."); process.exit(2);`),
    });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({
      status: 'FAIL',
      toolVersion: 'typescript 5.6.3',
      findings: [{ file: 'web/src/app.ts', line: 1, message: expect.stringContaining('TS2322') }],
    });
    expect(repo.calls('tsc').at(-1)).toEqual(['--noEmit', '--pretty', 'false', '-p', 'tsconfig.json']);
  });

  test('a solution tsconfig (no files, only references) is checked through each referenced project', async () => {
    const repo = tsRepo({ tsc: fake('Version 5.6.3', 'process.exit(0);') }, {
      before: (r) =>
        r.write('web/tsconfig.json', '{\n  // solution file\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" },],\n}\n'),
    });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'PASS' });
    expect(repo.calls('tsc').slice(1).map((c) => c.at(-1))).toEqual(['tsconfig.app.json', 'tsconfig.node.json']);
  });

  test('an option or project error (TS5xxx) is ERROR: tsc checked no code', async () => {
    const repo = tsRepo({ tsc: fake('Version 5.6.3', `console.log("error TS5058: The specified path does not exist: 'tsconfig.json'."); process.exit(1);`) });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'ERROR', error: expect.stringContaining('TS5058') });
  });

  test('a tool the lock file does not list is ERROR naming the install command, even with nothing changed', async () => {
    const repo = tsRepo({}, { locked: { vitest: '2.1.8' } });
    repo.git('checkout', '-q', 'main');
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/typescript is not installed.*npm install --save-dev typescript/) });
  });

  test('a tool installed at a version other than the locked one is ERROR', async () => {
    const repo = tsRepo({}, { installed: { ...LOCKED, typescript: '5.5.0' } });
    const { result } = await repo.gate(only('tsc'));
    expect(result('tsc')).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/typescript 5\.5\.0 is installed in web, but the lock file pins 5\.6\.3\. Run: npm ci/) });
  });

  test('is SKIP, with its reason, when nothing under the package changed', async () => {
    const repo = tsRepo({ tsc: fake('Version 5.6.3', 'process.exit(0);') });
    repo.write('docs/readme.md', 'changed\n');
    repo.commitAll('docs only');
    const { result } = await repo.gate(['--mode', 'manual', '--base', 'HEAD~1', '--only', 'tsc']);
    expect(result('tsc')).toMatchObject({ status: 'SKIP', skipReason: 'no change under web in scope', toolVersion: 'typescript 5.6.3' });
  });
});
