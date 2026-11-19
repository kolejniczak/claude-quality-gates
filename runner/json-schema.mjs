// A small JSON Schema validator for the subset the plugin's own schema uses: type, properties,
// required, additionalProperties, minProperties, items, minItems, enum, minimum,
// exclusiveMinimum, minLength, pattern and local $ref (#/$defs/...). Unsupported keywords throw,
// so the schema cannot silently mean more than this validator checks.

import { escapeToken, unescapeToken } from './json-pointer.mjs';

const SUPPORTED = new Set([
  '$schema', '$id', '$defs', '$ref', 'title', 'description', 'default',
  'type', 'properties', 'required', 'additionalProperties', 'minProperties',
  'items', 'minItems', 'enum', 'minimum', 'exclusiveMinimum', 'minLength', 'pattern',
]);

/**
 * @param {unknown} value
 * @param {unknown} schema
 * @returns {string[]} problems, each "<json pointer>: <message>"; empty when valid
 */
export function validate(value, schema) {
  /** @type {Validation} */
  const validation = { root: schema, problems: [] };
  check(value, schema, '', validation);
  return validation.problems;
}

/**
 * What stays the same through the whole walk: the root schema, which local $refs resolve
 * against, and the problems found so far.
 * @typedef {object} Validation
 * @property {unknown} root
 * @property {string[]} problems
 */

/**
 * @param {unknown} value
 * @param {unknown} schema
 * @param {string} at
 * @param {Validation} validation
 */
function check(value, schema, at, validation) {
  if (schema === true) return;
  const where = at || '(root)';
  assertSupportedSchema(schema, where);
  const keyword = keywordsOf(schema, where);
  /** @param {string} message */
  const problem = (message) => validation.problems.push(`${where}: ${message}`);

  const ref = keyword.string('$ref');
  if (ref) {
    const target = resolveRef(validation.root, ref);
    check(value, target, at, validation);
  }
  const type = keyword.type();
  if (type && !hasType(value, type)) {
    problem(`must be ${[type].flat().join(' or ')}`);
    return;
  }
  /** @type {SchemaNode} */
  const node = {
    schema,
    keyword,
    problem,
    descend: (child, childSchema, token) => check(child, childSchema, `${at}/${token}`, validation),
  };
  checkEnum(value, node);
  checkByType(value, node);
}

/**
 * Checks the rules for the value's own type; a boolean or null has none. The types do not
 * overlap, so at most one checker runs.
 * @param {unknown} value
 * @param {SchemaNode} node
 */
function checkByType(value, node) {
  if (typeof value === 'string') checkString(value, node);
  else if (typeof value === 'number') checkNumber(value, node);
  else if (Array.isArray(value)) checkArray(value, node);
  else if (isObject(value)) checkObject(value, node);
}

/**
 * One schema being checked against one value: what the checkers below read and report through.
 * @typedef {object} SchemaNode
 * @property {Record<string, unknown>} schema
 * @property {ReturnType<typeof keywordsOf>} keyword typed reads of the schema's keywords
 * @property {(message: string) => void} problem reports a problem at this value's pointer
 * @property {(child: unknown, childSchema: unknown, token: string | number) => void} descend
 *   checks a child value against its schema, one pointer token further down
 */

/** @param {unknown} value @param {SchemaNode} node */
function checkEnum(value, { keyword, problem }) {
  const allowed = keyword.array('enum');
  if (allowed && !allowed.some((e) => e === value)) problem(`must be one of ${allowed.join(', ')}`);
}

/** @param {string} value @param {SchemaNode} node */
function checkString(value, { keyword, problem }) {
  const minLength = keyword.number('minLength');
  const pattern = keyword.string('pattern');
  if (minLength !== undefined && value.length < minLength) problem(`must not be empty`);
  if (pattern !== undefined && !new RegExp(pattern, 'u').test(value)) {
    // The schema's description says what the pattern means; the regex is the fallback.
    const description = keyword.string('description');
    problem(description ? `"${value}" is not allowed: ${description}` : `"${value}" is not allowed (pattern ${pattern})`);
  }
}

/** @param {number} value @param {SchemaNode} node */
function checkNumber(value, { keyword, problem }) {
  const minimum = keyword.number('minimum');
  const exclusiveMinimum = keyword.number('exclusiveMinimum');
  if (minimum !== undefined && value < minimum) problem(`must be at least ${minimum}`);
  if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) problem(`must be greater than ${exclusiveMinimum}`);
}

/** @param {unknown[]} value @param {SchemaNode} node */
function checkArray(value, { schema, keyword, problem, descend }) {
  const minItems = keyword.number('minItems');
  if (minItems !== undefined && value.length < minItems) problem(`needs at least ${minItems} ${plural(minItems, 'item', 'items')}`);
  if (schema.items) value.forEach((item, i) => descend(item, schema.items, i));
}

/**
 * Required properties and minProperties first, then each property against its schema.
 * @param {Record<string, unknown>} value
 * @param {SchemaNode} node
 */
function checkObject(value, node) {
  const { keyword, problem } = node;
  // Read before required and minProperties, so a malformed properties keyword is reported first.
  const props = keyword.object('properties') ?? {};
  for (const name of keyword.strings('required') ?? []) {
    if (!(name in value)) problem(`missing required property "${name}"`);
  }
  const minProperties = keyword.number('minProperties');
  if (minProperties !== undefined && Object.keys(value).length < minProperties) {
    problem(`needs at least ${minProperties} ${plural(minProperties, 'property', 'properties')}`);
  }
  for (const [name, child] of Object.entries(value)) checkProperty(name, child, props, node);
}

/**
 * A property named in properties meets its own schema; any other meets additionalProperties.
 * @param {string} name
 * @param {unknown} child
 * @param {Record<string, unknown>} props
 * @param {SchemaNode} node
 */
function checkProperty(name, child, props, { schema, problem, descend }) {
  const token = escapeToken(name);
  if (name in props) descend(child, props[name], token);
  else if (schema.additionalProperties === false) problem(`unknown property "${name}"`);
  else if (isObject(schema.additionalProperties)) descend(child, schema.additionalProperties, token);
}

/**
 * A schema (other than true) must be an object that uses only the keywords this validator checks.
 * @param {unknown} schema
 * @param {string} where
 * @returns {asserts schema is Record<string, unknown>}
 */
function assertSupportedSchema(schema, where) {
  if (!isObject(schema)) throw new Error(`Schema at ${where} must be an object or true`);
  const unsupported = Object.keys(schema).find((key) => !SUPPORTED.has(key));
  if (unsupported !== undefined) throw new Error(`Schema keyword "${unsupported}" is not supported (at ${where})`);
}

/**
 * Typed reads of a schema's keywords. A keyword of the wrong kind throws: the schema is the
 * plugin's own, so that is a bug in it, not a problem with the value.
 * @param {Record<string, unknown>} schema
 * @param {string} where
 */
function keywordsOf(schema, where) {
  /** @param {string} key @param {string} kind @returns {never} */
  const malformed = (key, kind) => {
    throw new Error(`Schema keyword "${key}" must be ${kind} (at ${where})`);
  };
  /**
   * @template T
   * @param {string} key
   * @param {string} kind
   * @param {(v: unknown) => v is T} is
   * @returns {T | undefined}
   */
  const read = (key, kind, is) => {
    const v = schema[key];
    if (v === undefined) return undefined;
    return is(v) ? v : malformed(key, kind);
  };
  return {
    /** @param {string} key */
    string: (key) => read(key, 'a string', isString),
    /** @param {string} key */
    number: (key) => read(key, 'a number', isNumber),
    /** @param {string} key */
    array: (key) => read(key, 'an array', isArray),
    /** @param {string} key */
    strings: (key) => read(key, 'an array of strings', isStrings),
    /** @param {string} key */
    object: (key) => read(key, 'an object', isObject),
    type: () => read('type', 'a string or an array of strings', isStringOrStrings),
  };
}

/** @param {number} n @param {string} one @param {string} many */
const plural = (n, one, many) => (n === 1 ? one : many);

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v @returns {v is unknown[]} */
const isArray = (v) => Array.isArray(v);
/** @param {unknown} v @returns {v is string} */
const isString = (v) => typeof v === 'string';
/** Any number, NaN and the infinities included; the "number" type is stricter. @param {unknown} v @returns {v is number} */
const isNumber = (v) => typeof v === 'number';
/** @param {unknown} v @returns {v is string[]} */
const isStrings = (v) => Array.isArray(v) && v.every(isString);
/** @param {unknown} v @returns {v is string | string[]} */
const isStringOrStrings = (v) => isString(v) || isStrings(v);

/**
 * What each supported type name accepts. A Map, so a name inherited from Object.prototype (such as
 * "constructor") is not a type.
 * @type {Map<string, (v: unknown) => boolean>}
 */
const TYPES = new Map(/** @type {[string, (v: unknown) => boolean][]} */ ([
  ['object', isObject],
  ['array', isArray],
  ['string', isString],
  ['boolean', (v) => typeof v === 'boolean'],
  ['number', Number.isFinite],
  ['integer', Number.isInteger],
  ['null', (v) => v === null],
]));

/**
 * True when the value has any of the types. Types are looked up as they are tried, so an
 * unsupported type after a matching one does not throw.
 * @param {unknown} value
 * @param {string | string[]} type
 */
function hasType(value, type) {
  return [type].flat().some((t) => {
    const is = TYPES.get(t);
    if (!is) throw new Error(`Schema type "${t}" is not supported`);
    return is(value);
  });
}

/**
 * @param {unknown} root
 * @param {string} ref
 * @returns {unknown}
 */
function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Only local $ref is supported, not ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    const key = unescapeToken(part);
    node = typeof node === 'object' && node !== null ? /** @type {Record<string, unknown>} */ (node)[key] : undefined;
    if (node === undefined) throw new Error(`Unresolvable $ref ${ref}`);
  }
  return node;
}
