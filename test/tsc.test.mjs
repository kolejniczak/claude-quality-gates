import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { defaultProjects, parseJsonc } from '../runner/checks/tsc.mjs';

describe('parseJsonc', () => {
  test.each([
    ['an escaped quote and // inside strings are kept', '{ "a\\"b": "//x", "c": "x/*y*/" }', { 'a"b': '//x', c: 'x/*y*/' }],
    ['a line comment is dropped up to the end of its line', '{\n  // note\n  "a": 1 // after\n}', { a: 1 }],
    ['a block comment is dropped, across lines and with stars inside', '{ /* one\n * two **/ "a": /**/ 1 }', { a: 1 }],
    ['an unterminated block comment drops the rest of the text', '[1] /* never closed ]', [1]],
    ['trailing commas before } and ] are dropped', '{ "a": [1, 2, ], "b": { "c": 3 , } , }', { a: [1, 2], b: { c: 3 } }],
  ])('%s', (_name, text, expected) => {
    expect(parseJsonc(text)).toEqual(expected);
  });
});

describe('defaultProjects', () => {
  /**
   * A package directory holding `tsconfig` (when given) and the listed subdirectories.
   * @param {string | undefined} tsconfig
   * @param {string[]} [dirs]
   */
  function pkgDir(tsconfig, dirs = []) {
    const dir = mkdtempSync(join(tmpdir(), 'qg-tsc-'));
    if (tsconfig !== undefined) writeFileSync(join(dir, 'tsconfig.json'), tsconfig);
    for (const d of dirs) mkdirSync(join(dir, d));
    return dir;
  }

  test.each([
    ['there is no tsconfig.json', undefined, 'no tsconfig.json; set checks.tsc.projects'],
    ['tsconfig.json is not an object', '[]', 'tsconfig.json is not a JSON object'],
    ['references is not a list', '{ "files": [], "references": {} }', 'tsconfig.json references is not a list'],
  ])('throws when %s', (_name, tsconfig, message) => {
    expect(() => defaultProjects(pkgDir(tsconfig))).toThrow(new Error(message));
  });

  test('a tsconfig.json with files of its own is the only project', () => {
    expect(defaultProjects(pkgDir('{ "include": ["src"], "references": [{ "path": "./app" }] }'))).toEqual(['tsconfig.json']);
  });

  test('a reference to a directory gets /tsconfig.json appended; a reference to a file is kept', () => {
    const dir = pkgDir('{ "files": [], "references": [{ "path": "./app" }, { "path": "lib/" }, { "path": "./tsconfig.node.json" }] }', ['app', 'lib']);
    expect(defaultProjects(dir)).toEqual(['app/tsconfig.json', 'lib/tsconfig.json', 'tsconfig.node.json']);
  });
});
