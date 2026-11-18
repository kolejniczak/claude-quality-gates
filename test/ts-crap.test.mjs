import { readFileSync } from 'node:fs';
import { parse } from '@typescript-eslint/typescript-estree';
import { describe, expect, test } from 'vitest';
import { readCoverage, scoreTsCrap } from '../runner/checks/ts-crap.mjs';
import { isObject, parseJson } from '../runner/json.mjs';
import { matching } from './support/match.mjs';

const dir = new URL('./fixtures/ts-crap/', import.meta.url);
const source = readFileSync(new URL('src/fixture.tsx', dir), 'utf8');
/**
 * Real Istanbul output from Vitest for the same source, from both of Vite's transforms. They differ
 * in where an arrow function's declaration sits and in class fields (esbuild moves them into a
 * synthetic constructor; oxc keeps them), so every hand-calculated number is checked on each.
 * - esbuild: Vitest 3.2.7 (Vite 7), as cebularz2's Vitest 2 uses.
 * - oxc: Vitest 5.1 (Vite 8); tools/ts-crap-fixture.mjs regenerates it with this repo's Vitest.
 */
const FIXTURES = /** @type {const} */ (['esbuild', 'oxc']);

// Hand-calculated from the fixture and what fixture.spec.ts calls. CRAP = c² × (1 − cov)³ + c.
//  h          c=1 (arrow)                              body not run: 0/1      2
//  Badge      c=5 (if, ??, ?:, &&)                     returns at the if: 2/4 25 × 0.125 + 5 = 8.125
//  Cart.add   c=2 (if)                                 no throw: 2/3          4 × (1/3)³ + 2 = 2.148…
//  Cart.total c=2 (for-of; getter)                     not called: 0/4        4 + 2 = 6
//  Cart.discount c=2 (?:; class-property arrow)        not called: 0/1        6
//  outer      c=3 (for-of, if; keep's && not counted)  6/6 on a shared line   3
//  keep       c=2 (&&; nested, same line as outer)     1/1                    2
//  unused     c=3 (default parameter, ??)              0/1                    9 + 3 = 12 → fails at 10
//  noop       c=1, no statements                       called once            1
//  first      c=2 (?.)                                 1/1                    2
const EXPECTED = [
  { name: 'h', line: 2, complexity: 1, statements: 1, covered: 0, crap: 2 },
  { name: 'Badge', line: 4, complexity: 5, statements: 4, covered: 2, crap: 8.125 },
  { name: 'Cart.add', line: 13, complexity: 2, statements: 3, covered: 2, crap: 2 + 4 / 27 },
  { name: 'Cart.total', line: 18, complexity: 2, statements: 4, covered: 0, crap: 6 },
  { name: 'Cart.discount', line: 24, complexity: 2, statements: 1, covered: 0, crap: 6 },
  { name: 'outer', line: 27, complexity: 3, statements: 6, covered: 6, crap: 3 },
  { name: 'keep (in outer)', line: 28, complexity: 2, statements: 1, covered: 1, crap: 2 },
  { name: 'unused', line: 32, complexity: 3, statements: 1, covered: 0, crap: 12 },
  { name: 'noop', line: 34, complexity: 1, statements: 0, covered: 0, crap: 1 },
  { name: 'first', line: 36, complexity: 2, statements: 1, covered: 1, crap: 2 },
];

describe.each(FIXTURES)('%s coverage', (transform) => {
  /** The fixture's coverage, checked by the runner's own reader and fresh for each test. */
  const coverage = () => {
    const all = parseJson(readFileSync(new URL(`coverage-final.${transform}.json`, dir), 'utf8'));
    const cov = readCoverage(isObject(all) ? all['src/fixture.tsx'] : undefined);
    if (typeof cov === 'string') throw new Error(`the ${transform} fixture is not Istanbul coverage: ${cov}`);
    return structuredClone(cov);
  };
  /** @param {Partial<Parameters<typeof scoreTsCrap>[0]>} [o] */
  const score = (o = {}) => scoreTsCrap({ file: 'web/src/fixture.tsx', source, coverage: coverage(), parse, changes: 'all', limit: 10, ...o });
  /** The id of the Istanbul function declared on a line. @param {ReturnType<typeof coverage>} cov @param {number} line */
  const fnAt = (cov, line) => Object.keys(cov.fnMap).find((id) => cov.fnMap[id].decl?.start.line === line);

describe('scoreTsCrap on real Istanbul output', () => {
  test('scores every function to the hand-calculated values', () => {
    const result = score();
    expect(result.error).toBeUndefined();
    expect(
      result.functions.map((f) => ({ name: f.name, line: f.startLine, complexity: f.complexity, statements: f.statements, covered: f.covered })),
    ).toEqual(EXPECTED.map((e) => ({ name: e.name, line: e.line, complexity: e.complexity, statements: e.statements, covered: e.covered })));
    for (const [i, f] of result.functions.entries()) expect(f.crap, f.name).toBeCloseTo(EXPECTED[i].crap, 10);
  });

  test('fails the function at or over the limit, naming it', () => {
    const result = score();
    expect(result.status).toBe('FAIL');
    expect(result.findings).toEqual([{ file: 'web/src/fixture.tsx', line: 32, function: 'unused', crap: 12, message: 'unused: CRAP 12.00 >= 10 (complexity 3, coverage 0%)' }]);
  });

  test('a function with no statements takes its coverage from the call count', () => {
    const cov = coverage();
    cov.f[/** @type {string} */ (fnAt(cov, 34))] = 0;
    expect(score({ coverage: cov }).functions.find((f) => f.name === 'noop')).toMatchObject({ coverage: 0, crap: 2 });
  });

  test('scores only functions that overlap changed lines', () => {
    const result = score({ changes: [5, 28] });
    expect(result.status).toBe('PASS');
    expect(result.functions.filter((f) => f.changed).map((f) => f.name)).toEqual(['Badge', 'outer', 'keep (in outer)']);
  });

  test('names the synthetic constructor esbuild writes for class field initializers, and does not score it', () => {
    const expected = transform === 'esbuild' ? [{ line: 10, reason: 'class field initializers (no constructor in the source)' }] : [];
    expect(score().synthetic).toEqual(expected);
  });
});

describe('a missing or ambiguous mapping is ERROR, never a score', () => {
  test('a source function with no Istanbul function', () => {
    const cov = coverage();
    delete cov.fnMap['1'];
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', error: matching(/Badge \(line 4\): no Istanbul function maps to it/) });
  });

  test('a source function with two Istanbul functions', () => {
    const cov = coverage();
    cov.fnMap['99'] = structuredClone(cov.fnMap['1']);
    cov.f['99'] = 0;
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', error: matching(/Badge \(line 4\): 2 Istanbul functions map to it/) });
  });

  test('an Istanbul function the source does not have (stale coverage)', () => {
    const cov = coverage();
    cov.fnMap['99'] = { name: 'gone', decl: { start: { line: 40, column: 0 }, end: { line: 40, column: 4 } }, loc: { start: { line: 40, column: 0 }, end: { line: 41, column: 1 } } };
    cov.f['99'] = 1;
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', error: matching(/Istanbul function "gone" at 40:0 matches no function in the source/) });
  });

  test('a statement that starts in one function and ends in another', () => {
    const cov = coverage();
    cov.statementMap['99'] = { start: { line: 5, column: 2 }, end: { line: 14, column: 10 } };
    cov.s['99'] = 1;
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', error: matching(/statement at 5:2-14:10 straddles a function boundary/) });
  });

  test('a changed file with no coverage at all', () => {
    expect(score({ coverage: undefined })).toMatchObject({ status: 'ERROR', error: matching(/web\/src\/fixture\.tsx: no Istanbul coverage for this file/) });
  });

  test('coverage that is not Istanbul file coverage', () => {
    expect(score({ coverage: { path: 'src/fixture.tsx' } })).toMatchObject({ status: 'ERROR', error: matching(/malformed Istanbul coverage: no statementMap, s, fnMap or f/) });
  });

  test('a statement without a start line', () => {
    const cov = coverage();
    const malformed = { ...cov, statementMap: { ...cov.statementMap, 0: { start: { column: 17 }, end: { line: 2, column: null } } } };
    expect(score({ coverage: malformed })).toMatchObject({ status: 'ERROR', error: matching(/malformed Istanbul coverage: statement 0 has no start and end line/) });
  });

  test('a function without a location', () => {
    const cov = coverage();
    const malformed = { ...cov, fnMap: { ...cov.fnMap, 1: { name: cov.fnMap['1'].name, decl: cov.fnMap['1'].decl } } };
    expect(score({ coverage: malformed })).toMatchObject({ status: 'ERROR', error: matching(/malformed Istanbul coverage: function 1 has no name or location/) });
  });

  test('a hit count that is not a number', () => {
    const cov = coverage();
    const malformed = { ...cov, s: { ...cov.s, 0: '1' } };
    expect(score({ coverage: malformed })).toMatchObject({ status: 'ERROR', error: matching(/malformed Istanbul coverage: s\["0"\] is not a count/) });
  });

  test('a parser that returns no syntax tree', () => {
    expect(score({ parse: () => null })).toMatchObject({ status: 'ERROR', error: matching(/the parser returned no syntax tree/) });
  });

  test('a parser node without a location is ERROR, not a node silently skipped', () => {
    const at = { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } };
    const tree = { type: 'Program', loc: at, range: [0, 5], body: [{ type: 'ExpressionStatement', range: [0, 5] }] };
    expect(score({ parse: () => tree })).toMatchObject({ status: 'ERROR', error: matching(/the parser returned a ExpressionStatement node without loc or range/) });
  });

  test('source that does not parse', () => {
    expect(score({ source: 'export function (' })).toMatchObject({ status: 'ERROR', error: matching(/cannot be parsed/) });
  });
});

// Characterisation: an ERROR result carries the synthetic constructors, functions and findings
// listed before the error, as it always has.
describe('an ERROR result keeps what was listed before the error', () => {
  const synthetic = transform === 'esbuild' ? [{ line: 10, reason: 'class field initializers (no constructor in the source)' }] : [];

  test('an Istanbul function that maps to nothing keeps the synthetic constructors listed before it', () => {
    const cov = coverage();
    cov.fnMap['99'] = { name: 'gone', decl: { start: { line: 40, column: 0 }, end: { line: 40, column: 4 } }, loc: { start: { line: 40, column: 0 }, end: { line: 41, column: 1 } } };
    cov.f['99'] = 1;
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', functions: [], findings: [], synthetic });
  });

  test('a straddling statement keeps every synthetic constructor', () => {
    const cov = coverage();
    cov.statementMap['99'] = { start: { line: 5, column: 2 }, end: { line: 14, column: 10 } };
    cov.s['99'] = 1;
    expect(score({ coverage: cov })).toMatchObject({ status: 'ERROR', functions: [], findings: [], synthetic });
  });

  test('a unit with no Istanbul function keeps the functions and findings scored before it', () => {
    const cov = coverage();
    delete cov.fnMap[/** @type {string} */ (fnAt(cov, 32))];
    const result = score({ coverage: cov, limit: 3 });
    expect(result).toMatchObject({ status: 'ERROR', error: matching(/unused \(line 32\): no Istanbul function maps to it/), synthetic });
    expect(result.functions.map((f) => f.name)).toEqual(EXPECTED.slice(0, 7).map((e) => e.name));
    expect(result.findings.map((f) => f.function)).toEqual(['Badge', 'Cart.total', 'Cart.discount', 'outer']);
  });
});
});

/**
 * Hand-written Istanbul coverage for a snippet: one called function declared at each
 * [line, column] given, and no statements.
 * @param {[number, number][]} decls
 */
const snippetCoverage = (decls) => ({
  statementMap: {},
  s: {},
  fnMap: Object.fromEntries(decls.map(([line, column], i) => {
    const at = { start: { line, column }, end: { line, column } };
    return [`${i}`, { name: `f${i}`, decl: at, loc: at }];
  })),
  f: Object.fromEntries(decls.map((_, i) => [`${i}`, 1])),
});
/** @param {string} source @param {unknown} coverage */
const scoreSnippet = (source, coverage) => scoreTsCrap({ file: 'web/src/snippet.ts', source, coverage, parse, changes: 'all', limit: 10 });
/** Each scored function's name and complexity, after checking the snippet scored without error. @param {string} source @param {[number, number][]} decls */
const namesAndComplexity = (source, decls) => {
  const result = scoreSnippet(source, snippetCoverage(decls));
  expect(result.error).toBeUndefined();
  return result.functions.map((f) => ({ name: f.name, complexity: f.complexity }));
};

// Characterisation: cases the fixture does not reach, pinned before the module is restructured.
describe('complexity counts decisions the fixture does not use', () => {
  test('each switch case with a test counts; default does not', () => {
    const src = ['function pick(x) {', '  switch (x) {', "    case 1: return 'a';", "    case 2: return 'b';", "    default: return 'c';", '  }', '}'].join('\n');
    expect(namesAndComplexity(src, [[1, 0]])).toEqual([{ name: 'pick', complexity: 3 }]);
  });

  test('each logical assignment counts; a plain assignment does not', () => {
    const src = ['function fill(o) {', '  o.a &&= 1;', '  o.b ||= 2;', '  o.c ??= 3;', '  o.d = 4;', '}'].join('\n');
    expect(namesAndComplexity(src, [[1, 0]])).toEqual([{ name: 'fill', complexity: 4 }]);
  });
});

describe('names the fixture does not use', () => {
  test('a function assigned to a property is named after the assignment target', () => {
    expect(namesAndComplexity('obj.x = function () {};', [[1, 8]])).toEqual([{ name: 'obj.x', complexity: 1 }]);
  });

  test("a named function keeps its own name over the assignment's or variable's", () => {
    const src = ['obj.y = function own() {};', 'const v = function inner() {};'].join('\n');
    expect(namesAndComplexity(src, [[1, 8], [2, 6]]).map((f) => f.name)).toEqual(['own', 'inner']);
  });

  test('a #private method is named with its #', () => {
    expect(namesAndComplexity(['class C {', '  #m() {}', '}'].join('\n'), [[2, 2]])).toEqual([{ name: 'C.#m', complexity: 1 }]);
  });

  test('a method of an anonymous class is named after (class)', () => {
    expect(namesAndComplexity(['const C = class {', '  m() {}', '};'].join('\n'), [[2, 2]])).toEqual([{ name: '(class).m', complexity: 1 }]);
  });

  test('a function with no owner or binding is named after its position', () => {
    expect(namesAndComplexity('(function () {})();', [[1, 1]])).toEqual([{ name: '(anonymous 1:1)', complexity: 1 }]);
  });
});

describe('a straddling statement the fixture does not have', () => {
  test('a statement that starts before a function and ends inside it is ERROR', () => {
    const src = ['const a = 1;', 'function f() {', '  return a;', '}'].join('\n');
    const cov = snippetCoverage([[2, 0]]);
    cov.statementMap = { 0: { start: { line: 1, column: 0 }, end: { line: 3, column: 11 } } };
    cov.s = { 0: 1 };
    expect(scoreSnippet(src, cov)).toMatchObject({ status: 'ERROR', error: matching(/statement at 1:0-3:11 straddles a function boundary/) });
  });
});
