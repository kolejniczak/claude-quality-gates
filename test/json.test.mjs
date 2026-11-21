import { describe, expect, test } from 'vitest';
import { parseJsonc } from '../runner/json.mjs';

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
