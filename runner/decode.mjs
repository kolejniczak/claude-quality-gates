// Decoders for JSON the runner does not control (tool reports). One declaration gives both the
// runtime check and the type: `Infer<typeof decoder>`. A failure names the first bad place as a
// JSON Pointer, with the value there (or, for a missing field, the object that lacks it).
// Fields a decoder does not declare are ignored: reports gain fields between tool versions.

import { pointerTo } from './json-pointer.mjs';

/** @typedef {(string | number)[]} Path */

/**
 * @typedef {{ ok: false, pointer: string, message: string, snippet: string }} Failure
 */

/**
 * @template T
 * @typedef {{ ok: true, value: T } | Failure} Result
 */

/**
 * @template T
 * @typedef {object} Decoder
 * @property {string} description what the value must be, as in "must be <description>"
 * @property {Kind | null} kind the kind of JSON value it accepts; null for any (see `oneOf`)
 * @property {(value: unknown, path: Path) => Result<T>} run
 */

/** @typedef {'string' | 'number' | 'boolean' | 'null' | 'array' | 'object'} Kind */

/** @param {unknown} value @returns {Kind | 'other'} */
const kindOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' || type === 'object' ? type : 'other';
};

/**
 * The type a decoder produces.
 * @template D
 * @typedef {D extends Decoder<infer T> ? T : never} Infer
 */

const SNIPPET = 200;

/**
 * The value as JSON, cut to SNIPPET characters. It stops writing once it has enough, so a
 * missing field at the top of a large report does not serialise the whole report.
 * @param {unknown} value
 */
const snippetOf = (value) => {
  let out = '';
  /** @param {unknown} v */
  const write = (v) => {
    if (!isArray(v) && !isObject(v)) {
      out += JSON.stringify(v) ?? String(v);
      return;
    }
    /** @type {[string | null, unknown][]} */
    const entries = isArray(v) ? v.map((x) => [null, x]) : Object.entries(v);
    out += isArray(v) ? '[' : '{';
    for (const [i, [key, x]] of entries.entries()) {
      if (out.length > SNIPPET) return;
      if (i > 0) out += ',';
      if (key !== null) out += `${JSON.stringify(key)}:`;
      write(x);
    }
    out += isArray(v) ? ']' : '}';
  };
  write(value);
  const cut = out.slice(0, SNIPPET);
  // Never end on the first half of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};

/**
 * @param {Path} path
 * @param {string} message
 * @param {unknown} shown
 * @returns {Failure}
 */
const fail = (path, message, shown) => ({ ok: false, pointer: pointerTo(path), message, snippet: snippetOf(shown) });

/** @param {unknown} value @returns {value is unknown[]} */
const isArray = (value) => Array.isArray(value);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A decoder for values `is` accepts as they are.
 * @template T
 * @param {Kind} kind
 * @param {(value: unknown) => value is T} is
 * @returns {Decoder<T>}
 */
const primitive = (kind, is) => ({
  description: kind,
  kind,
  run: (value, path) => (is(value) ? { ok: true, value } : fail(path, `must be ${kind}`, value)),
});

/** @type {Decoder<string>} */
export const string = primitive('string', (v) => typeof v === 'string');
/** @type {Decoder<number>} */
export const number = primitive('number', (v) => typeof v === 'number');
/** @type {Decoder<unknown>} any value, present */
export const unknown = { description: 'any value', kind: null, run: (value) => ({ ok: true, value }) };

/**
 * Absent, or what `decoder` accepts. Inside `shape`, the field becomes optional (`key?: T`).
 * @template T
 * @param {Decoder<T>} decoder
 * @returns {Decoder<T | undefined> & OptionalMark}
 */
export const optional = (decoder) => ({
  optional: true,
  description: decoder.description,
  kind: decoder.kind,
  run: (value, path) => (value === undefined ? { ok: true, value } : decoder.run(value, path)),
});

/** @typedef {{ optional: true }} OptionalMark marks a `shape` field that may be absent */

/**
 * @template T
 * @typedef {{ [K in keyof T]: T[K] } & {}} Flat
 */

/**
 * The object type `shape(fields)` produces: optional fields become `key?:`.
 * @template {Record<string, Decoder<unknown>>} F
 * @typedef {Flat<
 *   { [K in keyof F as F[K] extends OptionalMark ? never : K]: Infer<F[K]> } &
 *   { [K in keyof F as F[K] extends OptionalMark ? K : never]?: Infer<F[K]> }
 * >} ShapeOf
 */

/**
 * An object with these fields; a field a decoder in `fields` does not accept fails it.
 * @template {Record<string, Decoder<unknown>>} F
 * @param {F} fields
 * @returns {Decoder<ShapeOf<F>>}
 */
export const shape = (fields) => ({
  description: 'object',
  kind: 'object',
  run: (value, path) => {
    if (!isObject(value)) return fail(path, 'must be object', value);
    for (const [key, field] of Object.entries(fields)) {
      const own = Object.hasOwn(value, key) ? value[key] : undefined;
      if (own === undefined && !('optional' in field)) return fail([...path, key], 'is missing', value);
      const result = field.run(own, [...path, key]);
      if (!result.ok) return result;
    }
    return { ok: true, value: /** @type {ShapeOf<F>} */ (value) };
  },
});

/**
 * An array whose every item `decoder` accepts.
 * @template T
 * @param {Decoder<T>} decoder
 * @returns {Decoder<T[]>}
 */
export const listOf = (decoder) => ({
  description: 'array',
  kind: 'array',
  run: (value, path) => {
    if (!isArray(value)) return fail(path, 'must be array', value);
    for (const [i, item] of value.entries()) {
      const result = decoder.run(item, [...path, i]);
      if (!result.ok) return result;
    }
    return { ok: true, value: /** @type {T[]} */ (value) };
  },
});

/**
 * An object used as a map: every property's value is what `decoder` accepts.
 * @template T
 * @param {Decoder<T>} decoder
 * @returns {Decoder<Record<string, T>>}
 */
export const recordOf = (decoder) => ({
  description: 'object',
  kind: 'object',
  run: (value, path) => {
    if (!isObject(value)) return fail(path, 'must be object', value);
    for (const [key, item] of Object.entries(value)) {
      const result = decoder.run(item, [...path, key]);
      if (!result.ok) return result;
    }
    return { ok: true, value: /** @type {Record<string, T>} */ (value) };
  },
});

/**
 * An array whose first item `decoder` accepts; the rest may be anything.
 * @template T
 * @param {Decoder<T>} decoder
 * @returns {Decoder<[T, ...unknown[]]>}
 */
export const tupleStartingWith = (decoder) => ({
  description: `array starting with ${decoder.description}`,
  kind: 'array',
  run: (value, path) => {
    if (!isArray(value)) return fail(path, `must be array starting with ${decoder.description}`, value);
    if (value.length === 0) return fail([...path, 0], 'is missing', value);
    const first = decoder.run(value[0], [...path, 0]);
    return first.ok ? { ok: true, value: /** @type {[T, ...unknown[]]} */ (value) } : first;
  },
});

/**
 * What any of `decoders` accepts. A failure is that of the one decoder that accepts the value's
 * kind (so `[5]` against a string or a tuple of strings is reported at `/0`); when no decoder,
 * or several, accept it, the failure lists them all at the union's own pointer.
 * @template {Decoder<unknown>[]} D
 * @param {D} decoders
 * @returns {Decoder<Infer<D[number]>>}
 */
export const oneOf = (...decoders) => {
  const description = decoders.map((d) => d.description).join(' or ');
  return {
    description,
    kind: decoders.every((d) => d.kind === decoders[0].kind) ? decoders[0].kind : null,
    run: (value, path) => {
      const results = decoders.map((d) => d.run(value, path));
      const passed = results.find((r) => r.ok);
      if (passed) return /** @type {Result<Infer<D[number]>>} */ (passed);
      const kind = kindOf(value);
      const matching = results.filter((_, i) => decoders[i].kind === kind);
      return matching.length === 1 ? /** @type {Failure} */ (matching[0]) : fail(path, `must be ${description}`, value);
    },
  };
};

/**
 * @template T
 * @param {Decoder<T>} decoder
 * @param {unknown} value
 * @returns {Result<T>}
 */
export const decode = (decoder, value) => decoder.run(value, []);

/**
 * A failure as one line: "<pointer>: <message> in <snippet>", the root shown as "(root)".
 * @param {Failure} failure
 */
export const formatFailure = ({ pointer, message, snippet }) => `${pointer || '(root)'}: ${message} in ${snippet}`;

/** A value that failed a decoder; the message is the formatted failure. */
export class ShapeError extends Error {
  /** @param {Failure} failure */
  constructor(failure) {
    super(formatFailure(failure));
    this.name = 'ShapeError';
    this.failure = failure;
  }
}

/**
 * The decoded value, or a thrown ShapeError.
 * @template T
 * @param {Decoder<T>} decoder
 * @param {unknown} value
 * @returns {T}
 */
export const decodeOrThrow = (decoder, value) => {
  const result = decode(decoder, value);
  if (!result.ok) throw new ShapeError(result);
  return result.value;
};
