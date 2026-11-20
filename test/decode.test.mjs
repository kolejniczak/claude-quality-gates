import { describe, expect, test } from 'vitest';
import {
  boolean, decode, decodeOrThrow, formatFailure, integer, listOf, nullable, nullValue, number, oneOf, optional, recordOf, shape, string, tupleStartingWith, unknown,
} from '../runner/decode.mjs';

describe('decode', () => {
  const point = shape({ file: string, start: shape({ line: number }) });

  test('a value of the declared shape decodes to itself', () => {
    const value = { file: 'a.mjs', start: { line: 3, col: 1 }, extra: true };
    expect(decode(point, value)).toEqual({ ok: true, value });
  });

  test('a missing field is reported at its own pointer, with its containing object', () => {
    expect(decode(point, { file: 'a.mjs', start: { col: 4 } })).toEqual({
      ok: false, pointer: '/start/line', message: 'is missing', snippet: '{"col":4}',
    });
  });

  test('a field of the wrong type is reported with its own value', () => {
    expect(decode(point, { file: 7, start: { line: 1 } })).toEqual({
      ok: false, pointer: '/file', message: 'must be string', snippet: '7',
    });
    expect(decode(point, [])).toEqual({ ok: false, pointer: '', message: 'must be object', snippet: '[]' });
  });

  test('an optional field may be absent, but must be valid when present', () => {
    const tagged = shape({ tag: optional(string) });
    expect(decode(tagged, {})).toEqual({ ok: true, value: {} });
    expect(decode(tagged, { tag: 1 })).toMatchObject({ ok: false, pointer: '/tag', message: 'must be string' });
  });

  test.each([
    { name: 'an integer', decoder: integer, good: [3, -2], message: 'must be integer', bad: [[1.5, '1.5'], ['3', '"3"'], [null, 'null']] },
    { name: 'null', decoder: nullValue, good: [null], message: 'must be null', bad: [[0, '0'], ['', '""'], [undefined, 'undefined']] },
  ])('$name decoder accepts only that', ({ decoder, good, message, bad }) => {
    expect(good.map((v) => decode(decoder, v))).toEqual(good.map((value) => ({ ok: true, value })));
    expect(bad.map(([v]) => decode(decoder, v))).toEqual(bad.map(([, snippet]) => ({ ok: false, pointer: '', message, snippet })));
  });

  test('a nullable field is reported as either kind', () => {
    const rule = shape({ ruleId: optional(oneOf(string, nullValue)) });
    expect([decode(rule, {}).ok, decode(rule, { ruleId: null }).ok, decode(rule, { ruleId: 'semi' }).ok]).toEqual([true, true, true]);
    expect(decode(rule, { ruleId: 5 })).toEqual({ ok: false, pointer: '/ruleId', message: 'must be string or null', snippet: '5' });
  });

  test('a list or record item is reported at its index or escaped key', () => {
    const files = recordOf(shape({ mutants: listOf(shape({ id: string })) }));
    expect(decode(files, { 'src/a.mjs': { mutants: [{ id: '1' }] } }).ok).toBe(true);
    expect(decode(files, { 'src/a.mjs': { mutants: [{ id: '1' }, { id: 2 }] } })).toEqual({
      ok: false, pointer: '/src~1a.mjs/mutants/1/id', message: 'must be string', snippet: '2',
    });
    expect(decode(files, { 'src/a.mjs': { mutants: {} } })).toMatchObject({ pointer: '/src~1a.mjs/mutants', message: 'must be array' });
    expect(decode(files, [])).toMatchObject({ pointer: '', message: 'must be object' });
  });

  describe('a union', () => {
    const type = oneOf(string, tupleStartingWith(string));

    test('accepts what any branch accepts', () => {
      expect(decode(type, 'Timeout').ok).toBe(true);
      expect(decode(type, ['PartialParsing', [{ line: 1 }]]).ok).toBe(true);
    });

    test("reports the failure of the one branch that accepts the value's kind", () => {
      expect(decode(type, [])).toEqual({ ok: false, pointer: '/0', message: 'is missing', snippet: '[]' });
      expect(decode(type, [5])).toEqual({ ok: false, pointer: '/0', message: 'must be string', snippet: '5' });
    });

    test("reports every branch's description at the union's pointer when no branch, or several, accept the kind", () => {
      expect(decode(type, 7)).toEqual({ ok: false, pointer: '', message: 'must be string or array starting with string', snippet: '7' });
      const either = oneOf(shape({ a: string }), shape({ b: string }));
      expect(decode(either, {})).toMatchObject({ pointer: '', message: 'must be object or object' });
    });
  });

  test('a boolean is true or false, nothing else', () => {
    expect(decode(boolean, false)).toEqual({ ok: true, value: false });
    expect(decode(boolean, 'true')).toEqual({ ok: false, pointer: '', message: 'must be boolean', snippet: '"true"' });
  });

  test('a nullable value is null, or what its decoder accepts, which reports its own failure', () => {
    const score = shape({ score: nullable(number), at: nullable(shape({ line: number })) });
    expect(decode(score, { score: null, at: null }).ok).toBe(true);
    expect(decode(score, { score: '9', at: null })).toEqual({ ok: false, pointer: '/score', message: 'must be number or null', snippet: '"9"' });
    expect(decode(score, { score: 9, at: {} })).toEqual({ ok: false, pointer: '/at/line', message: 'is missing', snippet: '{}' });
  });

  test('unknown accepts any value, but a required unknown field must be present', () => {
    expect(decode(shape({ data: unknown }), { data: null }).ok).toBe(true);
    expect(decode(shape({ data: unknown }), {})).toMatchObject({ pointer: '/data', message: 'is missing' });
  });

  test('decodeOrThrow returns the value, or throws the failure as "<pointer>: <message> in <snippet>"', () => {
    expect(decodeOrThrow(point, { file: 'a', start: { line: 1 } })).toEqual({ file: 'a', start: { line: 1 } });
    expect(() => decodeOrThrow(point, { file: 'a', start: { col: 4 } })).toThrow('/start/line: is missing in {"col":4}');
    const failure = decode(point, []);
    expect(failure.ok ? '' : formatFailure(failure)).toBe('(root): must be object in []');
  });

  test('a field is read only from the object itself, never from its prototype', () => {
    expect(decode(shape({ toString: string }), {})).toMatchObject({ pointer: '/toString', message: 'is missing', snippet: '{}' });
  });

  test('a snippet is cut to 200 characters, never splitting a character', () => {
    const big = { big: Array.from({ length: 1000 }, (_, i) => i) };
    const failure = decode(shape({ results: unknown }), big);
    expect(failure.ok ? '' : failure.snippet).toBe(JSON.stringify(big).slice(0, 200));
    const emoji = decode(number, 'x'.repeat(198) + '😀');
    expect(emoji.ok ? '' : emoji.snippet).toBe(`"${'x'.repeat(198)}`);
  });

  const union = oneOf(string, shape({ a: string }));
  const fn = () => 1;

  test.each([
    ['undefined is shown as written by String', string, undefined,
      { ok: false, pointer: '', message: 'must be string', snippet: 'undefined' }],
    ['a function is shown as its source', string, fn,
      { ok: false, pointer: '', message: 'must be string', snippet: '() => 1' }],
    ['an undefined field is shown as undefined inside its object', shape({ a: string, b: string }), { a: undefined },
      { ok: false, pointer: '/a', message: 'is missing', snippet: '{"a":undefined}' }],
    ['null is its own kind in a union, not an object', union, null,
      { ok: false, pointer: '', message: 'must be string or object', snippet: 'null' }],
    ['undefined matches no kind in a union', union, undefined,
      { ok: false, pointer: '', message: 'must be string or object', snippet: 'undefined' }],
    ['a function matches no kind in a union', union, fn,
      { ok: false, pointer: '', message: 'must be string or object', snippet: '() => 1' }],
  ])('%s', (_, decoder, value, expected) => {
    expect(decode(decoder, value)).toEqual(expected);
  });
});
