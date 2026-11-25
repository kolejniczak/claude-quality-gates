// The guard is one generated file (tools/build-guard.mjs) carrying its own copy of the commit
// recognition. These tests keep that copy from drifting: the committed file is what the build
// makes, it imports nothing but Node, the build refuses what would break the one file, and the
// recognition table gives the same answers from it as from the runner.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import * as bundled from '../guard/quality-gates-guard.mjs';
import * as source from '../runner/guard.mjs';
import { GUARD_FILE, GUARD_SOURCES, buildGuard } from '../tools/build-guard.mjs';
import { GATED, NOT_COMMITS, NOT_COMMITS_THAT_PUSH, REFUSED, UNSURE } from './support/commit-cases.mjs';
import { GATED_PUSHES, NOT_PUSHES, NOT_PUSHES_THAT_COMMIT, REFUSED_PUSHES, UNSURE_PUSHES } from './support/push-cases.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('the committed guard is what tools/build-guard.mjs builds', () => {
  expect(readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8')).toBe(buildGuard(ROOT));
});

test('the guard imports nothing but Node built-ins, statically, dynamically or in a JSDoc type', () => {
  const text = readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8');
  const imported = new Set([...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]));
  expect([...imported].sort()).toEqual(['node:child_process', 'node:fs', 'node:path', 'node:url', 'node:util']);
});

/**
 * Build the guard from a copy of the sources whose runner/guard.mjs is `guard`.
 * @param {string} guard
 */
function buildWithGuard(guard) {
  const root = mkdtempSync(join(tmpdir(), 'qg-build-guard-'));
  mkdirSync(join(root, 'runner'));
  for (const file of GUARD_SOURCES) writeFileSync(join(root, file), readFileSync(join(ROOT, file), 'utf8'));
  writeFileSync(join(root, 'runner/guard.mjs'), guard);
  return () => buildGuard(root);
}

describe('the build stops rather than write a guard that would break', () => {
  test.each([
    [
      'an import of a module it does not inline',
      "import { isObject } from './json.mjs';\nexport const x = isObject;\n",
      "the guard imports runner/json.mjs, which is not in GUARD_SOURCES: import { isObject } from './json.mjs';",
    ],
    ['a re-export', "export { recogniseCommit } from './commit-command.mjs';\n", "the guard cannot inline a re-export: export { recogniseCommit } from './commit-command.mjs';"],
    [
      'a top-level name another module declares',
      'class Unparsable {}\nexport const x = Unparsable;\n',
      'runner/guard.mjs and runner/shell-words.mjs both declare Unparsable, so the guard cannot inline them into one file',
    ],
  ])('%s', (_, guard, message) => {
    expect(buildWithGuard(guard)).toThrow(new Error(message));
  });

  test('a JSDoc type imported under another name keeps the type and loses the path', () => {
    const built = buildWithGuard("/** @typedef {import('./shell-words.mjs').Word} ShellWord */\nexport const y = 1;\n")();
    expect(built.split('// ---- runner/guard.mjs ----\n\n')[1]).toBe('/** @typedef {Word} ShellWord */\nexport const y = 1;\n');
  });
});

/**
 * Table rows with the recogniser's answer for each.
 * @param {[string, ...unknown[]][]} rows @param {(row: unknown[]) => { kind: string }} answer
 * @returns {[string, { kind: string }][]}
 */
const answered = (rows, answer) => rows.map((row) => [row[0], answer(row)]);

const COMMIT_TABLE = [
  ...answered(NOT_COMMITS, () => ({ kind: 'none' })),
  ...answered(GATED, ([, dirs]) => ({ kind: 'gate', dirs })),
  ...answered(REFUSED, ([, reason]) => ({ kind: 'refuse', reason })),
  ...answered(UNSURE, ([, reason]) => ({ kind: 'unsure', reason })),
];

const PUSH_TABLE = [
  ...answered(NOT_PUSHES, () => ({ kind: 'none' })),
  ...answered(GATED_PUSHES, ([, dir, sources]) => ({ kind: 'gate', pushes: [{ dir, sources }] })),
  ...answered(REFUSED_PUSHES, ([, reason]) => ({ kind: 'refuse', reason })),
  ...answered(UNSURE_PUSHES, ([, reason]) => ({ kind: 'unsure', reason })),
];

describe("the guard's copy of the recognition answers the tables as the runner's does", () => {
  test.each(COMMIT_TABLE)('commit %j', (command, expected) => {
    expect(bundled.recogniseCommit(command)).toEqual(expected);
  });

  test.each(PUSH_TABLE)('push %j', (command, expected) => {
    expect(bundled.recognisePush(command)).toEqual(expected);
  });
});

/**
 * Each row with whether the guard stops it: the table's own answer is not none, or the row is one
 * the other table's hook does not let through (listed beside the table).
 * @param {[string, { kind: string }][]} table @param {string[]} stoppedByTheOther
 * @returns {[string, boolean][]}
 */
const stops = (table, stoppedByTheOther) => table.map(([command, expected]) => [command, expected.kind !== 'none' || stoppedByTheOther.includes(command)]);

describe('the guard stops what the commit or push hook would not let through, in both copies', () => {
  test.each([...stops(COMMIT_TABLE, NOT_COMMITS_THAT_PUSH), ...stops(PUSH_TABLE, NOT_PUSHES_THAT_COMMIT)])('%j -> %j', (command, stopped) => {
    expect([source.guardsCommand('Bash', command), bundled.guardsCommand('Bash', command)]).toEqual([stopped, stopped]);
  });

  test.each([
    ['git commit -m x', true],
    ['& "git" push', true],
    ['git status', false],
  ])('PowerShell %j -> %j', (command, stopped) => {
    expect([source.guardsCommand('PowerShell', command), bundled.guardsCommand('PowerShell', command)]).toEqual([stopped, stopped]);
  });
});

test('the guard init installed in this repo is the committed guard (re-run init after a rebuild)', () => {
  expect(readFileSync(`${ROOT}/.claude/hooks/quality-gates-guard.mjs`, 'utf8')).toBe(readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8'));
});
