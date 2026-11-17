// A minimal TOML reader for osv-scanner.toml: tables, arrays of tables, dotted keys, basic and
// literal strings, booleans, numbers, local dates/date-times and one-line arrays of those.
// Anything else throws, so an unreadable config is an ERROR, not an empty one. Comments inside
// a table are kept (commentsOf) because the plugin reads a `# package:` note from them.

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
 * @returns {{ data: Record<string, any>, commentsOf: WeakMap<object, string[]> }}
 */
export function parseToml(text) {
  /** @type {Record<string, any>} */
  const data = {};
  /** @type {WeakMap<object, string[]>} */
  const commentsOf = new WeakMap();
  /** @type {Record<string, any>} */
  let table = data;
  commentsOf.set(data, []);
  text.split(/\r?\n/).forEach((raw, index) => {
    const lineNo = index + 1;
    const { code, comment } = splitComment(raw, lineNo);
    if (comment !== null) commentsOf.get(table)?.push(comment);
    const line = code.trim();
    if (!line) return;
    const arrayHeader = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(line);
    const tableHeader = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (arrayHeader) {
      const keys = splitKey(arrayHeader[1], lineNo);
      const parent = descend(data, keys.slice(0, -1), lineNo);
      const last = /** @type {string} */ (keys.at(-1));
      if (parent[last] === undefined) parent[last] = [];
      if (!Array.isArray(parent[last])) throw new Error(`line ${lineNo}: ${last} is not an array of tables`);
      table = {};
      parent[last].push(table);
      commentsOf.set(table, []);
      return;
    }
    if (tableHeader) {
      table = descend(data, splitKey(tableHeader[1], lineNo), lineNo);
      if (!commentsOf.has(table)) commentsOf.set(table, []);
      return;
    }
    const eq = findAssignment(line);
    if (eq < 0) throw new Error(`line ${lineNo}: expected key = value`);
    const keys = splitKey(line.slice(0, eq), lineNo);
    const target = descend(table, keys.slice(0, -1), lineNo);
    const last = /** @type {string} */ (keys.at(-1));
    if (last in target) throw new Error(`line ${lineNo}: duplicate key ${last}`);
    target[last] = parseValue(line.slice(eq + 1).trim(), lineNo);
  });
  return { data, commentsOf };
}

/**
 * @param {string} raw
 * @param {number} lineNo
 */
function splitComment(raw, lineNo) {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return { code: raw.slice(0, i), comment: raw.slice(i + 1).trim() };
    }
  }
  if (quote) throw new Error(`line ${lineNo}: unterminated string`);
  return { code: raw, comment: null };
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
 * @param {Record<string, any>} from
 * @param {string[]} keys
 * @param {number} lineNo
 */
function descend(from, keys, lineNo) {
  let node = from;
  for (const k of keys) {
    if (node[k] === undefined) node[k] = {};
    node = Array.isArray(node[k]) ? node[k].at(-1) : node[k];
    if (typeof node !== 'object' || node === null || node instanceof TomlDateTime) {
      throw new Error(`line ${lineNo}: ${k} is not a table`);
    }
  }
  return node;
}

const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * @param {string} text
 * @param {number} lineNo
 * @returns {any}
 */
function parseValue(text, lineNo) {
  if (text.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(text)) throw new Error(`line ${lineNo}: bad string ${text}`);
    return JSON.parse(text);
  }
  if (text.startsWith("'")) {
    if (!/^'[^']*'$/.test(text)) throw new Error(`line ${lineNo}: bad literal string ${text}`);
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (DATE.test(text)) {
    if (Number.isNaN(new Date(text.slice(0, 10)).getTime())) throw new Error(`line ${lineNo}: bad date ${text}`);
    return new TomlDateTime(text);
  }
  if (/^[+-]?\d[\d_]*(\.\d+)?$/.test(text)) return Number(text.replaceAll('_', ''));
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map((v) => parseValue(v.trim(), lineNo));
  }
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
