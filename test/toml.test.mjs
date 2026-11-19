import { describe, expect, test } from 'vitest';
import { isObject } from '../runner/json.mjs';
import { TomlDateTime, parseToml } from '../runner/toml.mjs';

describe('parseToml', () => {
  test('reads tables, arrays of tables, strings, dates and nested arrays', () => {
    const { data, commentsOf } = parseToml(
      ['[[IgnoredVulns]]', '# package: picomatch', 'id = "GHSA-1"', 'effectiveUntil = 2027-01-31', 'tags = [["a"], 1]'].join('\n'),
    );
    const list = data.IgnoredVulns;
    if (!Array.isArray(list) || !isObject(list[0])) throw new Error('no [[IgnoredVulns]] table');
    const entry = list[0];
    expect(entry.id).toBe('GHSA-1');
    expect(entry.effectiveUntil).toBeInstanceOf(TomlDateTime);
    expect(entry.tags).toEqual([['a'], 1]);
    expect(commentsOf.get(entry)).toEqual(['package: picomatch']);
  });

  test('a table header over an array of arrays is not a table', () => {
    // Before the values were typed this descended into the inner array and set keys on it.
    expect(() => parseToml('a = [[1]]\n[a]\nx = 1')).toThrow('line 2: a is not a table');
  });
});

/**
 * The comments of every table that has an entry in commentsOf, keyed by the table's path
 * ('' is the root, `a[1].b` the table b in the second [[a]]).
 * @param {unknown} node
 * @param {WeakMap<object, string[]>} commentsOf
 * @param {string} path
 * @param {Record<string, string[]>} out
 */
function collectComments(node, commentsOf, path, out) {
  const comments = isObject(node) ? commentsOf.get(node) : undefined;
  if (comments) out[path] = comments;
  for (const [step, child] of childrenOf(node, path)) collectComments(child, commentsOf, `${path}${step}`, out);
  return out;
}

/**
 * The children of an array or table, each with the path step that reaches it.
 * @param {unknown} node
 * @param {string} path
 * @returns {Array<[string, unknown]>}
 */
function childrenOf(node, path) {
  if (Array.isArray(node)) return node.map((v, i) => [`[${i}]`, v]);
  if (!isObject(node) || node instanceof TomlDateTime) return [];
  return Object.entries(node).map(([k, v]) => [path ? `.${k}` : k, v]);
}

/** @param {string} text */
function readWithComments(text) {
  const { data, commentsOf } = parseToml(text);
  return { data, comments: collectComments(data, commentsOf, '', {}) };
}

/** @param {string} text */
function errorOf(text) {
  try {
    parseToml(text);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('parseToml did not throw');
}

describe('parseToml characterisation', () => {
  test.each([
    ['a [table] header', '[t]\nx = 1', { t: { x: 1 } }, { '': [], t: [] }],
    ['a repeated [table] header, which keeps its comments', '[t]\n# c\nx = 1\n[t]\n# d\ny = 2', { t: { x: 1, y: 2 } }, { '': [], t: ['c', 'd'] }],
    ['a backslash escape before # in a basic string', 'a = "a\\"#b" # c', { a: 'a"#b' }, { '': ['c'] }],
    ['a backslash in a literal string, which escapes nothing', "a = 'a\\' # c", { a: 'a\\' }, { '': ['c'] }],
    ['a quote before = in the key', '"a=b" = 1', { 'a=b': 1 }, { '': [] }],
    ['a quoted key segment', '"q".x = 1', { q: { x: 1 } }, { '': [] }],
    ['dotted keys that create and reuse a sub-table', 'a.b = 1\na.c = 2\nd = 3', { a: { b: 1, c: 2 }, d: 3 }, { '': [] }],
    ['a dotted header', '[x.y]\nz = 1', { x: { y: { z: 1 } } }, { '': [], 'x.y': [] }],
    ['a dotted array-of-tables header', '[[s.t]]\nu = 1', { s: { t: [{ u: 1 }] } }, { '': [], 's.t[0]': [] }],
    [
      'a header that walks into the last table of an array',
      '[[a]]\nx = 1\n[[a]]\nx = 2\n[a.b]\ny = 3',
      { a: [{ x: 1 }, { x: 2, b: { y: 3 } }] },
      { '': [], 'a[0]': [], 'a[1]': [], 'a[1].b': [] },
    ],
    ['a literal string', "a = 'lit'", { a: 'lit' }, { '': [] }],
    ['false', 'a = false', { a: false }, { '': [] }],
    ['a date-time', 'a = 2026-01-02T03:04:05Z', { a: new TomlDateTime('2026-01-02T03:04:05Z') }, { '': [] }],
    ['numbers with _ and a sign', 'a = 1_000\nb = -1.5', { a: 1000, b: -1.5 }, { '': [] }],
    ['an empty array', 'a = []', { a: [] }, { '': [] }],
    ['a trailing comma in an array', 'a = [1, ]', { a: [1] }, { '': [] }],
    ['a comment on a header line, which belongs to the table before it', '[[x]] # c\nk = 1', { x: [{ k: 1 }] }, { '': ['c'], 'x[0]': [] }],
    ['comments in each table', '# top\n[[x]]\n# in x\n[y]\n# in y', { x: [{}], y: {} }, { '': ['top'], 'x[0]': ['in x'], y: ['in y'] }],
    // Looks like a bug: an array-of-tables header appends a table to a value array.
    ['an array-of-tables header over a value array', 'a = [[1]]\n[[a]]', { a: [[1], {}] }, { '': [], 'a[1]': [] }],
  ])('reads %s', (_name, text, data, comments) => {
    expect(readWithComments(text)).toEqual({ data, comments });
  });

  test.each([
    ['[[x]] over a value that is not an array', 'a = 1\n[[a]]', 'line 2: a is not an array of tables'],
    ['[[x]] over a [table]', '[a]\n[[a]]', 'line 2: a is not an array of tables'],
    ['a line without =', 'nothing here', 'line 1: expected key = value'],
    ['a duplicate key', 'a = 1\na = 2', 'line 2: duplicate key a'],
    ['an unterminated basic string', 'a = "open', 'line 1: unterminated string'],
    ['an unterminated literal string', "a = 'lit", 'line 1: unterminated string'],
    ['a dotted key through a value', 'a = 1\na.b = 2', 'line 2: a is not a table'],
    ['a malformed basic string', 'a = "x" y', 'line 1: bad string "x" y'],
    // Looks like a bug: a bad escape throws JSON's message, without the line number.
    ['a bad escape in a basic string', 'a = "\\q"', 'Bad escaped character in JSON at position 2 (line 1 column 3)'],
    ['a malformed literal string', "a = 'x' y", "line 1: bad literal string 'x' y"],
    ['an invalid date', 'a = 2026-13-45', 'line 1: bad date 2026-13-45'],
    ['an inline table', 'a = {}', 'line 1: unsupported value {}'],
    // Looks like a bug: the array splitter ignores bracket depth.
    ['an array of arrays with two items', 'a = [[1,2]]', 'line 1: unsupported value [1'],
    ['a [[x]] header that is not a key', '[[1,2]]', 'line 1: unsupported key 1,2'],
    // Looks like a bug: findAssignment does not honour \ escapes in a quoted key.
    ['an escaped quote in a quoted key', '"a\\"b" = 1', 'line 1: expected key = value'],
    // Looks like a bug: splitKey splits on . before reading quotes.
    ['a dot in a quoted key', '"a.b" = 1', 'line 1: unsupported key "a.b" '],
  ])('rejects %s', (_name, text, message) => {
    expect(errorOf(text)).toBe(message);
  });
});
