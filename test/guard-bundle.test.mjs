// The guard is one generated file (tools/build-guard.mjs) carrying its own copy of the commit
// recognition. These tests keep that copy from drifting: the committed file is what the build
// makes, it imports nothing but Node, and the recognition table gives the same answers from it as
// from the runner.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import * as bundled from '../guard/quality-gates-guard.mjs';
import * as source from '../runner/guard.mjs';
import { GUARD_FILE, buildGuard } from '../tools/build-guard.mjs';
import { GATED, NOT_COMMITS, REFUSED, UNSURE } from './support/commit-cases.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('the committed guard is what tools/build-guard.mjs builds', () => {
  expect(readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8')).toBe(buildGuard(ROOT));
});

test('the guard imports nothing but Node built-ins', () => {
  const imported = [...readFileSync(`${ROOT}/${GUARD_FILE}`, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  expect(imported).toEqual(['node:child_process', 'node:fs', 'node:path', 'node:url', 'node:util']);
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

// A commit the runner would gate, refuse or be unsure of is one the guard stops; so is any line
// that mentions git and push (the stand-in for the push recognition, until the push hook's own).
describe('the guard stops what the runner would not let through, in both copies', () => {
  test.each(TABLE)('%j', (command, expected) => {
    const stops = /** @type {{ kind: string }} */ (expected).kind !== 'none' || /git[\s\S]*push|push[\s\S]*git/i.test(command.replace(/["'\\]/g, ''));
    expect([source.guardsCommand(command), bundled.guardsCommand(command)]).toEqual([stops, stops]);
  });
});
