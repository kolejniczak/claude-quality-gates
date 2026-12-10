// init turns on only the checks whose tools it finds at their pins, says why each other one is
// off and how to install its tool, and on a rerun shows every check it turns on or off as a diff
// of the config. Tools are fakes on PATH; CS_ACCESS_TOKEN is set only where a test sets it.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { PINNED } from '../runner/pins.mjs';
import { AT_PIN, osvTool, prints } from './support/fake-tools.mjs';
import { tsPackage } from './support/gate-repo.mjs';
import { makeRepo } from './support/git-repo.mjs';
import { CHECKS_TITLE, json, missing, NO_TOKEN, off, previewId, problem, runInit, section } from './support/init-run.mjs';
import { pathTools } from './support/path-tools.mjs';

const CONFIG = '.claude/quality-gates.json';

/** The npm packages the TypeScript checks run, locked and installed. */
const LOCKED = {
  typescript: '5.9.3',
  eslint: '9.39.5',
  vitest: '5.1.0',
  '@vitest/coverage-istanbul': '5.1.0',
  '@typescript-eslint/typescript-estree': '8.73.0',
  '@stryker-mutator/core': '9.1.0',
  '@stryker-mutator/vitest-runner': '9.1.0',
};

/**
 * A repo with a TypeScript package at its root, its packages installed; with `config`, that
 * config committed (a string as it is).
 * @param {unknown} [config]
 */
function tsRepo(config) {
  const repo = makeRepo('qg-init-checks-');
  repo.write('.gitignore', 'node_modules/\n');
  tsPackage(repo, '.', LOCKED);
  if (config !== undefined) repo.write(CONFIG, typeof config === 'string' ? config : json(config));
  repo.commitAll('base');
  return repo;
}

/**
 * Every global tool at its pin, with these changes: a body replaces a tool's, null takes it off PATH.
 * @param {Record<string, string | null>} [changes]
 */
function toolsWith(changes = {}) {
  const all = { ...AT_PIN, 'osv-scanner': osvTool(), jscpd: prints(PINNED.jscpd.version), ...changes };
  return pathTools(Object.fromEntries(Object.entries(all).flatMap(([name, body]) => (body === null ? [] : [[name, body]]))));
}

/** The preview's diff of one file: from its `--- ` line up to the next blank one. @param {string[]} out @param {string} path */
function diffOf(out, path) {
  const start = out.findIndex((line, i) => line.startsWith('--- ') && out[i + 1] === `+++ b/${path}`);
  if (start < 0) throw new Error(`no diff of ${path} in:\n${out.join('\n')}`);
  return out.slice(start, out.indexOf('', start));
}

/** @param {string} root */
const config = (root) => readFileSync(join(root, CONFIG), 'utf8');

const TS = { typescript: { paths: ['.'] } };
describe('init on a new repo turns on only the checks whose tools are there', () => {
  test('some tools missing or at another version: the config turns those checks off and the preview says why', async () => {
    const repo = tsRepo();
    const bin = toolsWith({ semgrep: prints('1.100.0'), 'osv-scanner': null, jscpd: null });

    const preview = await runInit(repo, bin);
    const applied = await runInit(repo, bin, { apply: previewId(preview.out) });

    expect(section(preview.out, CHECKS_TITLE)).toEqual([
      CHECKS_TITLE,
      '  on   tsc, eslint, prettier, vitest, ts-crap, gitleaks, stryker-js',
      ...off('jscpd', missing('jscpd')),
      ...off('codescene', NO_TOKEN),
      ...off('semgrep', problem('semgrep found 1.100.0, pinned 1.185.0', `install: ${PINNED.semgrep.install}`)),
      ...off('osv-scanner', missing('osv-scanner')),
    ]);
    expect(applied.code).toBe(0);
    expect(config(repo.root)).toBe(
      json({ stacks: TS, checks: { jscpd: { enabled: false }, codescene: { enabled: false }, semgrep: { enabled: false }, 'osv-scanner': { enabled: false } } }),
    );
  });

  test('every tool there and a token: every check is on and the config turns none off', async () => {
    const repo = tsRepo();
    const bin = toolsWith();

    const preview = await runInit(repo, bin, { token: 'a-token' });
    await runInit(repo, bin, { token: 'a-token', apply: previewId(preview.out) });

    expect(section(preview.out, CHECKS_TITLE)).toEqual([CHECKS_TITLE, '  on   tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene, semgrep, osv-scanner, stryker-js']);
    expect(config(repo.root)).toBe(json({ stacks: TS }));
  });

  test.each([
    { name: 'the CLI and a token: on', cs: AT_PIN.cs, token: 'a-token', lines: [] },
    { name: 'the CLI without a token: off', cs: AT_PIN.cs, token: undefined, lines: off('codescene', NO_TOKEN) },
    { name: 'an empty token: off', cs: AT_PIN.cs, token: '', lines: off('codescene', NO_TOKEN) },
    { name: 'a token without the CLI: off', cs: null, token: 'a-token', lines: off('codescene', missing('cs')) },
    { name: 'neither: off, naming both', cs: null, token: undefined, lines: off('codescene', missing('cs'), NO_TOKEN) },
  ])('codescene with $name', async ({ cs, token, lines }) => {
    const repo = tsRepo();

    const { out } = await runInit(repo, toolsWith({ cs }), { token });

    const on = `  on   tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, ${lines.length ? '' : 'codescene, '}semgrep, osv-scanner, stryker-js`;
    expect(section(out, CHECKS_TITLE)).toEqual([CHECKS_TITLE, on, ...lines]);
  });

  test('a check that runs on another is off with it: a CRAP check with its coverage, stryker-js with vitest', async () => {
    const repo = tsRepo();
    rmSync(join(repo.root, 'node_modules', '@vitest', 'coverage-istanbul'), { recursive: true });

    const { out } = await runInit(repo, toolsWith(), { token: 'a-token' });

    expect(section(out, CHECKS_TITLE)).toEqual([
      CHECKS_TITLE,
      '  on   tsc, eslint, prettier, jscpd, gitleaks, codescene, semgrep, osv-scanner',
      ...off('vitest', problem('@vitest/coverage-istanbul in . not found (pinned 5.1.0 (package-lock.json))', 'install: npm ci in .')),
      ...off('ts-crap', problem('it reads the coverage of vitest, which is off')),
      ...off('stryker-js', problem('it runs the tests with vitest, which is off')),
    ]);
  });
});

describe('init on a repo with a config', () => {
  test('a tool installed since: the rerun turns its check on as a diff, keeping its other settings', async () => {
    const repo = tsRepo({ stacks: TS, checks: { semgrep: { enabled: false, timeoutSeconds: 100 }, 'osv-scanner': { enabled: false } } });

    const { out } = await runInit(repo, toolsWith({ 'osv-scanner': null }), { token: 'a-token' });

    expect(section(out, 'changes').filter((line) => line.includes(CONFIG))).toEqual([`  modify  ${CONFIG}: turn on semgrep`]);
    expect(diffOf(out, CONFIG)).toEqual([
      `--- a/${CONFIG}`,
      `+++ b/${CONFIG}`,
      '@@ -8,7 +8,6 @@',
      '   },',
      '   "checks": {',
      '     "semgrep": {',
      '-      "enabled": false,',
      '       "timeoutSeconds": 100',
      '     },',
      '     "osv-scanner": {',
    ]);
    expect(section(out, 'notes')).toEqual([
      'notes',
      '  init turns on semgrep, which is off now, because its tools are there: if it is off on purpose, apply this and set its enabled back to false by hand.',
    ]);
  });

  test('a check that is on and lost its tool: the rerun shows turning it off as a diff and calls it out', async () => {
    const repo = tsRepo({ stacks: TS });

    const { out } = await runInit(repo, toolsWith({ gitleaks: null }), { token: 'a-token' });

    expect(section(out, 'changes').filter((line) => line.includes(CONFIG))).toEqual([`  modify  ${CONFIG}: turn off gitleaks, which is on now`]);
    expect(diffOf(out, CONFIG)).toEqual([
      `--- a/${CONFIG}`,
      `+++ b/${CONFIG}`,
      '@@ -5,5 +5,10 @@',
      '         "."',
      '       ]',
      '     }',
      '+  },',
      '+  "checks": {',
      '+    "gitleaks": {',
      '+      "enabled": false',
      '+    }',
      '   }',
      ' }',
    ]);
    expect(section(out, 'notes')).toEqual([
      'notes',
      '  init turns off gitleaks, which is on now (checks says why): applying this takes it out of the gates; until then it ERRORs and blocks. To keep it on, fix what checks says and rerun init.',
    ]);
  });

  const TS_LINE = '"stacks": { "typescript": { "paths": ["."] } }';
  test.each([
    {
      name: 'a check gets enabled: false inline, and a check turned on loses its entry, in a compact config',
      missing: 'semgrep',
      before: `{\n  ${TS_LINE},\n  "checks": {\n    "semgrep": { "runOn": ["push"] },\n    "gitleaks": { "enabled": false }\n  }\n}\n`,
      after: `{\n  ${TS_LINE},\n  "checks": {\n    "semgrep": { "runOn": ["push"], "enabled": false }\n  }\n}\n`,
    },
    {
      name: 'a config on one line gets its checks on that line',
      missing: 'gitleaks',
      before: `{ ${TS_LINE} }`,
      after: `{ ${TS_LINE}, "checks": { "gitleaks": { "enabled": false } } }`,
    },
    {
      name: 'a config with CRLF gets its checks indented, with CRLF',
      missing: 'gitleaks',
      before: '{\r\n    "stacks": { "typescript": { "paths": ["."] } }\r\n}\r\n',
      after: '{\r\n    "stacks": { "typescript": { "paths": ["."] } },\r\n    "checks": {\r\n        "gitleaks": {\r\n            "enabled": false\r\n        }\r\n    }\r\n}\r\n',
    },
    {
      name: 'enabled: true becomes false where it is',
      missing: 'gitleaks',
      before: `{\n  ${TS_LINE},\n  "checks": { "gitleaks": { "enabled": true, "timeoutSeconds": 60 } }\n}\n`,
      after: `{\n  ${TS_LINE},\n  "checks": { "gitleaks": { "enabled": false, "timeoutSeconds": 60 } }\n}\n`,
    },
    {
      name: 'the first of several checks turned on goes with its line',
      missing: null,
      before: `{\n  ${TS_LINE},\n  "checks": {\n    "gitleaks": { "enabled": false },\n    "semgrep": { "timeoutSeconds": 100 }\n  }\n}\n`,
      after: `{\n  ${TS_LINE},\n  "checks": {\n    "semgrep": { "timeoutSeconds": 100 }\n  }\n}\n`,
    },
    {
      name: 'the only check turned on takes the emptied checks with it',
      missing: null,
      before: `{\n  ${TS_LINE},\n  "checks": { "gitleaks": { "enabled": false } }\n}\n`,
      after: `{\n  ${TS_LINE}\n}\n`,
    },
  ])('only what changes is rewritten: $name', async ({ missing, before, after }) => {
    const repo = tsRepo(before);
    const bin = toolsWith(missing ? { [missing]: null } : {});

    const preview = await runInit(repo, bin, { token: 'a-token' });
    await runInit(repo, bin, { token: 'a-token', apply: previewId(preview.out) });

    expect(config(repo.root)).toBe(after);
  });

  test('every check as the tools allow: no config change', async () => {
    const repo = tsRepo({ stacks: TS, checks: { semgrep: { enabled: false } } });

    const { out } = await runInit(repo, toolsWith({ semgrep: null }), { token: 'a-token' });

    expect(section(out, 'changes').filter((line) => line.includes(CONFIG))).toEqual([]);
  });
});
