// The guard is one generated file (tools/build-guard.mjs) carrying its own copy of the commit
// recognition. These tests keep that copy from drifting: the committed file is what the build
// makes, it imports nothing but Node, and the recognition table gives the same answers from it as
// from the runner.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import * as bundled from '../guard/quality-gates-guard.mjs';
import * as source from '../runner/guard.mjs';
import { GUARD_FILE, GUARD_SOURCES, buildGuard } from '../tools/build-guard.mjs';
import { GATED, NOT_COMMITS, REFUSED, UNSURE } from './support/commit-cases.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('the committed guard is what tools/build-guard.mjs builds', () => {
  expect(readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8')).toBe(buildGuard(ROOT));
});

test('the guard imports nothing but Node built-ins', () => {
  const imported = [...readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  expect(imported).toEqual(['node:child_process', 'node:fs', 'node:path', 'node:url', 'node:util']);
});

test('the build stops when a guard module imports a module it does not inline', () => {
  const root = mkdtempSync(join(tmpdir(), 'qg-build-guard-'));
  mkdirSync(join(root, 'runner'));
  for (const source of GUARD_SOURCES) writeFileSync(join(root, source), readFileSync(join(ROOT, source), 'utf8'));
  writeFileSync(join(root, 'runner/guard.mjs'), "import { isObject } from './json.mjs';\nexport const x = isObject;\n");
  expect(() => buildGuard(root)).toThrow(
    new Error("the guard imports runner/json.mjs, which is not in GUARD_SOURCES: import { isObject } from './json.mjs';"),
  );
});

/** @type {[string, unknown][]} each table case with recogniseCommit's answer */
const TABLE = [
  ...NOT_COMMITS.map(([command]) => /** @type {[string, unknown]} */ ([command, { kind: 'none' }])),
  ...GATED.map(([command, dirs]) => /** @type {[string, unknown]} */ ([command, { kind: 'gate', dirs }])),
  ...REFUSED.map(([command, reason]) => /** @type {[string, unknown]} */ ([command, { kind: 'refuse', reason }])),
  ...UNSURE.map(([command, reason]) => /** @type {[string, unknown]} */ ([command, { kind: 'unsure', reason }])),
];

describe("the guard's copy of the commit recognition answers the table as the runner's does", () => {
  test.each(TABLE)('%j', (command, expected) => {
    expect(bundled.recogniseCommit(command)).toEqual(expected);
  });
});

/**
 * The table's lines that make no commit but that the guard still stops, because they mention git
 * and push (the stand-in for the push recognition, until the push hook brings its own table).
 */
const PUSHES = new Set(['git push origin main']);

// A commit the runner would gate, refuse or be unsure of is one the guard stops; so is a push.
describe('the guard stops what the runner would not let through, in both copies', () => {
  test.each(TABLE)('%j', (command, expected) => {
    const stops = /** @type {{ kind: string }} */ (expected).kind !== 'none' || PUSHES.has(command);
    expect([source.guardsCommand(command), bundled.guardsCommand(command)]).toEqual([stops, stops]);
  });
});
