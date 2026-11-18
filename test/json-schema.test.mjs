import { describe, expect, test } from 'vitest';
import { validate } from '../runner/json-schema.mjs';

describe('validate', () => {
  test('reports problems with their JSON pointer', () => {
    const schema = {
      type: 'object',
      properties: { n: { $ref: '#/$defs/positive' }, tags: { type: 'array', minItems: 1, items: { enum: ['a', 'b'] } } },
      required: ['n'],
      additionalProperties: false,
      $defs: { positive: { type: 'number', exclusiveMinimum: 0 } },
    };
    expect(validate({ n: 1, tags: ['a'] }, schema)).toEqual([]);
    expect(validate({ n: 0, tags: ['c'], x: 1 }, schema)).toEqual([
      '/n: must be greater than 0',
      '/tags/0: must be one of a, b',
      '(root): unknown property "x"',
    ]);
  });

  test('escapes "~" and "/" in pointers, and resolves escaped $ref tokens', () => {
    const schema = {
      type: 'object',
      additionalProperties: { $ref: '#/$defs/a~1b~0c' },
      $defs: { 'a/b~c': { type: 'number' } },
    };
    expect(validate({ 'src/x~y': 'no' }, schema)).toEqual(['/src~1x~0y: must be number']);
  });

  test('a failed pattern gives the string schema description, or the pattern when it has none', () => {
    const schema = {
      type: 'object',
      properties: {
        described: { type: 'string', pattern: '^[a-z]+$', description: 'lower-case letters only' },
        bare: { type: 'string', pattern: '^[a-z]+$' },
      },
    };
    expect(validate({ described: 'A1', bare: 'B2' }, schema)).toEqual([
      '/described: "A1" is not allowed: lower-case letters only',
      '/bare: "B2" is not allowed (pattern ^[a-z]+$)',
    ]);
  });

  test('a schema that is not an object (or true) throws', () => {
    // false used to accept every value, and null failed with a TypeError.
    expect(() => validate(1, false)).toThrow('Schema at (root) must be an object or true');
    expect(() => validate({ a: 1 }, { properties: { a: null } })).toThrow('Schema at /a must be an object or true');
  });

  test('a keyword of the wrong kind throws', () => {
    expect(() => validate('x', { minLength: '1' })).toThrow('Schema keyword "minLength" must be a number (at (root))');
    expect(() => validate({}, { required: 'a' })).toThrow('Schema keyword "required" must be an array of strings (at (root))');
  });
});
