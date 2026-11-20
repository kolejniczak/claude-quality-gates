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

  // config.mjs joins these problems, in order, into the error a user reads, so the exact text and
  // order are part of the contract.
  test.each([
    ['minItems of 1 says "item"', [], { minItems: 1 }, ['(root): needs at least 1 item']],
    [
      'an object reports required, then minProperties, then each property',
      { b: 1, x: 2 },
      { required: ['a'], minProperties: 3, properties: { b: { type: 'string' } }, additionalProperties: false },
      ['(root): missing required property "a"', '(root): needs at least 3 properties', '/b: must be string', '(root): unknown property "x"'],
    ],
    ['the schema true accepts anything', { a: [1] }, true, []],
    ['a string shorter than minLength', '', { type: 'string', minLength: 1 }, ['(root): must not be empty']],
    ['a number below minimum', 1, { type: 'number', minimum: 2 }, ['(root): must be at least 2']],
    ['minItems above 1 says "items"', [1], { minItems: 2 }, ['(root): needs at least 2 items']],
    ['minProperties of 1 says "property"', {}, { minProperties: 1 }, ['(root): needs at least 1 property']],
    ['minProperties above 1 says "properties"', { a: 1 }, { minProperties: 2 }, ['(root): needs at least 2 properties']],
    ['an unknown property is allowed without additionalProperties', { x: 1 }, { properties: {} }, []],
    ['an unknown property is allowed by additionalProperties true', { x: 1 }, { additionalProperties: true }, []],
    ['a type array accepts any of its types', null, { type: ['string', 'null'] }, []],
    ['a type array names every type', 1, { type: ['string', 'null'] }, ['(root): must be string or null']],
    ['a type array stops at the first type that matches', 'x', { type: ['string', 'bogus'] }, []],
    ['integer accepts a whole number', 2, { type: 'integer' }, []],
    ['integer refuses a fraction', 1.5, { type: 'integer' }, ['(root): must be integer']],
    ['null refuses zero', 0, { type: 'null' }, ['(root): must be null']],
    ['a null value meets no string, number, array or object rule', null, { minLength: 5, minimum: 5, minItems: 5, minProperties: 5, required: ['a'] }, []],
    ['a boolean value meets no string, number, array or object rule', true, { minLength: 5, minimum: 5, minItems: 5, minProperties: 5, required: ['a'] }, []],
  ])('%s', (_, value, schema, expected) => {
    expect(validate(value, schema)).toEqual(expected);
  });

  test.each([
    ['an unsupported keyword', { oneOf: [] }, 'Schema keyword "oneOf" is not supported (at (root))'],
    ['an unsupported type', { type: 'date' }, 'Schema type "date" is not supported'],
    ['a type named like an Object method', { type: 'constructor' }, 'Schema type "constructor" is not supported'],
    ['a type named like an inherited function', { type: 'toString' }, 'Schema type "toString" is not supported'],
    ['a non-local $ref', { $ref: 'other.json#/a' }, 'Only local $ref is supported, not other.json#/a'],
    ['a $ref through a non-object', { $ref: '#/$defs/a/b', $defs: { a: 5 } }, 'Unresolvable $ref #/$defs/a/b'],
    ['a $ref to nothing', { $ref: '#/$defs/missing', $defs: {} }, 'Unresolvable $ref #/$defs/missing'],
  ])('%s throws', (_, schema, message) => {
    expect(() => validate(1, schema)).toThrow(new Error(message));
  });

  test('of several malformed object keywords, properties is reported first', () => {
    expect(() => validate({}, { properties: 5, required: 'a', minProperties: 'x' })).toThrow(
      new Error('Schema keyword "properties" must be an object (at (root))'),
    );
  });

  test('a keyword of the wrong kind throws', () => {
    expect(() => validate('x', { minLength: '1' })).toThrow('Schema keyword "minLength" must be a number (at (root))');
    expect(() => validate({}, { required: 'a' })).toThrow('Schema keyword "required" must be an array of strings (at (root))');
  });
});
