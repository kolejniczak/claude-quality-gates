// A minimal TOML reader for osv-scanner.toml: tables, arrays of tables, dotted keys, basic and
// literal strings, booleans, numbers, local dates/date-times and one-line arrays of those.
// Anything else throws, so an unreadable config is an ERROR, not an empty one. Comments inside
// a table are kept (commentsOf) because the plugin reads a `# package:` note from them.

import { parseJson } from './json.mjs';

/**
 * A value read from TOML. Arrays nest (one-line arrays of arrays); below the first level their
 * items are unknown, as a JSDoc type alias cannot recurse through an array.
 * @typedef {string | number | boolean | TomlDateTime} TomlScalar
 * @typedef {{ [key: string]: TomlValue }} TomlTable
 * @typedef {TomlScalar | TomlTable | Array<TomlScalar | TomlTable | unknown[]>} TomlValue
 */

export class TomlDateTime {
  /** @param {string} text */
  constructor(text) {
    this.text = text;
  }
  /** Midnight UTC of the date part. */
  get date() {
    return new Date(`${this.text.slice(0, 10)}T00:00:00Z`);
  }
}

/**
 * @param {string} text
 * @returns {{ data: TomlTable, commentsOf: WeakMap<object, string[]> }}
 */
export function parseToml(text) {
  /** @type {TomlTable} */
  const data = {};
  /** @type {WeakMap<object, string[]>} */
  const commentsOf = new WeakMap();
  commentsOf.set(data, []);
  const doc = { data, commentsOf };
  /** @type {TomlTable} */
  let table = data;
  text.split(/\r?\n/).forEach((raw, index) => {
    const lineNo = index + 1;
    const { code, comment } = splitComment(raw, lineNo);
    // A comment belongs to the table open before its line, even on a header line.
    if (comment !== null) commentsOf.get(table)?.push(comment);
    const line = code.trim();
    if (line) table = readLine(doc, table, line, lineNo);
  });
  return { data, commentsOf };
}

/**
 * @typedef {{ data: TomlTable, commentsOf: WeakMap<object, string[]> }} TomlDoc
 */

/**
 * Reads one non-blank line without its comment.
 * @param {TomlDoc} doc
 * @param {TomlTable} table the table open before the line
 * @param {string} line
 * @param {number} lineNo
 * @returns {TomlTable} the table open after the line
 */
function readLine(doc, table, line, lineNo) {
  const arrayHeader = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(line);
  if (arrayHeader) return openArrayTable(doc, arrayHeader[1], lineNo);
  const tableHeader = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
  if (tableHeader) return openTable(doc, tableHeader[1], lineNo);
  assign(table, line, lineNo);
  return table;
}

/**
 * `[[key]]`: appends a new table to the array at key.
 * @param {TomlDoc} doc
 * @param {string} header
 * @param {number} lineNo
 * @returns {TomlTable}
 */
function openArrayTable({ data, commentsOf }, header, lineNo) {
  const keys = splitKey(header, lineNo);
  const parent = descend(data, keys.slice(0, -1), lineNo);
  const last = /** @type {string} */ (keys.at(-1));
  if (parent[last] === undefined) parent[last] = [];
  const tables = parent[last];
  if (!Array.isArray(tables)) throw new Error(`line ${lineNo}: ${last} is not an array of tables`);
  /** @type {TomlTable} */
  const table = {};
  tables.push(table);
  commentsOf.set(table, []);
  return table;
}

/**
 * `[key]`: opens the table at key, creating it if needed.
 * @param {TomlDoc} doc
 * @param {string} header
 * @param {number} lineNo
 * @returns {TomlTable}
 */
function openTable({ data, commentsOf }, header, lineNo) {
  const table = descend(data, splitKey(header, lineNo), lineNo);
  if (!commentsOf.has(table)) commentsOf.set(table, []);
  return table;
}

/**
 * `key = value`: sets the key in the table, or in a sub-table for a dotted key.
 * @param {TomlTable} table
 * @param {string} line
 * @param {number} lineNo
 */
function assign(table, line, lineNo) {
  const eq = findAssignment(line);
  if (eq < 0) throw new Error(`line ${lineNo}: expected key = value`);
  const keys = splitKey(line.slice(0, eq), lineNo);
  const target = descend(table, keys.slice(0, -1), lineNo);
  const last = /** @type {string} */ (keys.at(-1));
  if (last in target) throw new Error(`line ${lineNo}: duplicate key ${last}`);
  target[last] = parseValue(line.slice(eq + 1).trim(), lineNo);
}

/**
 * @param {string} raw
 * @param {number} lineNo
 */
function splitComment(raw, lineNo) {
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      i = stringEnd(raw, i);
      if (i < 0) throw new Error(`line ${lineNo}: unterminated string`);
    } else if (ch === '#') {
      return { code: raw.slice(0, i), comment: raw.slice(i + 1).trim() };
    }
  }
  return { code: raw, comment: null };
}

/**
 * The index of the quote that closes the string opened at start, or -1 if the line ends first.
 * A backslash escapes the next character in a basic ("…") string only.
 * @param {string} raw
 * @param {number} start
 */
function stringEnd(raw, start) {
  const quote = raw[start];
  for (let i = start + 1; i < raw.length; i++) {
    if (raw[i] === '\\' && quote === '"') i++;
    else if (raw[i] === quote) return i;
  }
  return -1;
}

/** @param {string} line */
function findAssignment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '=') return i;
  }
  return -1;
}

/**
 * @param {string} key
 * @param {number} lineNo
 */
function splitKey(key, lineNo) {
  const parts = key.split('.').map((p) => p.trim());
  return parts.map((p) => {
    if (/^[A-Za-z0-9_-]+$/.test(p)) return p;
    const quoted = /^"([^"]*)"$|^'([^']*)'$/.exec(p);
    if (quoted) return quoted[1] ?? quoted[2];
    throw new Error(`line ${lineNo}: unsupported key ${key}`);
  });
}

/**
 * @param {TomlTable} from
 * @param {string[]} keys
 * @param {number} lineNo
 * @returns {TomlTable}
 */
function descend(from, keys, lineNo) {
  let node = from;
  for (const k of keys) {
    if (node[k] === undefined) node[k] = {};
    const child = node[k];
    const next = Array.isArray(child) ? child.at(-1) : child;
    if (!isTable(next)) throw new Error(`line ${lineNo}: ${k} is not a table`);
    node = next;
  }
  return node;
}

/**
 * @param {unknown} value
 * @returns {value is TomlTable}
 */
function isTable(value) {
  return typeof value === 'object' && !(value instanceof TomlDateTime) && !Array.isArray(value);
}

const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Each reader returns undefined for text that is not its kind of value, so the first that
 * recognises the text reads it.
 * @param {string} text
 * @param {number} lineNo
 * @returns {TomlValue}
 */
function parseValue(text, lineNo) {
  return (
    readBasicString(text, lineNo) ??
    readLiteralString(text, lineNo) ??
    readBoolean(text) ??
    readDate(text, lineNo) ??
    readNumber(text) ??
    readArray(text, lineNo) ??
    unsupportedValue(text, lineNo)
  );
}

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {string | undefined}
 */
function readBasicString(text, lineNo) {
  if (!text.startsWith('"')) return undefined;
  if (!/^"(?:[^"\\]|\\.)*"$/.test(text)) throw new Error(`line ${lineNo}: bad string ${text}`);
  // The pattern admits only a quoted string, so JSON reads it as one (or throws on a bad escape).
  return /** @type {string} */ (parseJson(text));
}

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {string | undefined}
 */
function readLiteralString(text, lineNo) {
  if (!text.startsWith("'")) return undefined;
  if (!/^'[^']*'$/.test(text)) throw new Error(`line ${lineNo}: bad literal string ${text}`);
  return text.slice(1, -1);
}

/**
 * @param {string} text
 * @returns {boolean | undefined}
 */
function readBoolean(text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
  return undefined;
}

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {TomlDateTime | undefined}
 */
function readDate(text, lineNo) {
  if (!DATE.test(text)) return undefined;
  if (Number.isNaN(new Date(text.slice(0, 10)).getTime())) throw new Error(`line ${lineNo}: bad date ${text}`);
  return new TomlDateTime(text);
}

/**
 * @param {string} text
 * @returns {number | undefined}
 */
function readNumber(text) {
  if (!/^[+-]?\d[\d_]*(\.\d+)?$/.test(text)) return undefined;
  return Number(text.replaceAll('_', ''));
}

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {TomlValue[] | undefined}
 */
function readArray(text, lineNo) {
  if (!text.startsWith('[') || !text.endsWith(']')) return undefined;
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevel(inner).map((v) => parseValue(v.trim(), lineNo));
}

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {never}
 */
function unsupportedValue(text, lineNo) {
  throw new Error(`line ${lineNo}: unsupported value ${text}`);
}

/** @param {string} inner */
function splitTopLevel(inner) {
  /** @type {string[]} */
  const parts = [];
  let quote = '';
  let current = '';
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}
