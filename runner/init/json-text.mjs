// Editing a JSON file's text in place, so a change to one setting is a change to its lines only:
// the rest keeps its layout (one-line objects stay on one line, indented ones get members at the
// same indent) and its line endings. The text must be valid JSON; the config's was checked
// against the schema before init edits it.

import { isObject } from '../json.mjs';
import { eolOf } from './text-file.mjs';

/**
 * @typedef {{ start: number, end: number, members?: Member[] }} Node where a value is in the text;
 *   an object's members too
 * @typedef {{ key: string, start: number, value: Node }} Member start: where its key's quote is
 * @typedef {{ text: string, at: number }} Cursor
 */

/**
 * The text with the value at `path` set to `value`: a value there is replaced (written compactly,
 * so a scalar); a key that is missing is added, with the keys under it, in its object's layout.
 * @param {string} text @param {string[]} path @param {unknown} value
 */
export function setIn(text, path, value) {
  let node = parse(text);
  for (const [i, key] of path.entries()) {
    const member = node.members?.find((m) => m.key === key);
    if (!member) return insertMember(text, node, key, path.slice(i + 1).reduceRight((inner, k) => ({ [k]: inner }), value));
    node = member.value;
  }
  return splice(text, node, JSON.stringify(value));
}

/**
 * The text without the member at `path`, and without each object above it that this leaves
 * empty (the root aside); the text as it is when there is no such member.
 * @param {string} text @param {string[]} path
 */
export function deleteIn(text, path) {
  let out = text;
  for (let depth = path.length; depth > 0; depth--) {
    const found = memberAt(parse(out), path.slice(0, depth));
    if (!found || stillHolds(found, depth < path.length)) return out;
    out = removeMember(out, found.object, found.index);
  }
  return out;
}

/**
 * Whether a member deleteIn reached is a parent that still holds members, so it stays.
 * @param {{ object: Node, index: number }} found @param {boolean} parent
 */
function stillHolds({ object, index }, parent) {
  return parent && Boolean(object.members?.[index].value.members?.length);
}

/**
 * The object holding the member at `path`, and the member's index in it.
 * @param {Node} root @param {string[]} path
 * @returns {{ object: Node, index: number } | undefined}
 */
function memberAt(root, path) {
  let object = root;
  for (const [i, key] of path.entries()) {
    const index = object.members?.findIndex((m) => m.key === key) ?? -1;
    if (index < 0) return undefined;
    if (i === path.length - 1) return { object, index };
    object = /** @type {Member[]} */ (object.members)[index].value;
  }
  return undefined;
}

/**
 * Remove a member with its comma: up to the next member, or from the end of the one before.
 * @param {string} text @param {Node} object @param {number} index
 */
function removeMember(text, object, index) {
  const members = /** @type {Member[]} */ (object.members);
  const [before, member, next] = [members[index - 1], members[index], members[index + 1]];
  if (next) return text.slice(0, member.start) + text.slice(next.start);
  if (before) return text.slice(0, before.value.end) + text.slice(member.value.end);
  return `${text.slice(0, object.start + 1)}${text.slice(object.end - 1)}`;
}

/**
 * Add a member at the end of an object: on its line when the object is on one line, else on a
 * line of its own at its siblings' indent.
 * @param {string} text @param {Node} object @param {string} key @param {unknown} value
 */
function insertMember(text, object, key, value) {
  const last = object.members?.at(-1);
  const at = last ? last.value.end : object.start + 1;
  if (!text.slice(object.start, object.end).includes('\n')) {
    const member = `${JSON.stringify(key)}: ${inline(value)}`;
    return last ? insertAt(text, at, `, ${member}`) : splice(text, object, `{ ${member} }`);
  }
  const eol = eolOf(text);
  const closing = lineIndent(text, object.end - 1);
  const indent = last ? lineIndent(text, last.start) : `${closing}${indentUnit(text)}`;
  const member = `${JSON.stringify(key)}: ${JSON.stringify(value, null, indentUnit(text)).replaceAll('\n', `${eol}${indent}`)}`;
  return last ? insertAt(text, at, `,${eol}${indent}${member}`) : splice(text, object, `{${eol}${indent}${member}${eol}${closing}}`);
}

/** A value on one line, objects spaced as `{ "key": value }`. @param {unknown} value @returns {string} */
function inline(value) {
  if (!isObject(value)) return JSON.stringify(value);
  const members = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${inline(v)}`);
  return members.length ? `{ ${members.join(', ')} }` : '{}';
}

/** The text with a node replaced. @param {string} text @param {Node} node @param {string} by */
const splice = (text, node, by) => `${text.slice(0, node.start)}${by}${text.slice(node.end)}`;

/** @param {string} text @param {number} at @param {string} what */
const insertAt = (text, at, what) => `${text.slice(0, at)}${what}${text.slice(at)}`;

/** The whitespace a line starts with: the line `at` is on. @param {string} text @param {number} at */
function lineIndent(text, at) {
  const start = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? '';
}

/** One level of the file's indent: its first indented key's, else two spaces. @param {string} text */
const indentUnit = (text) => /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';

/**
 * Where each value of a JSON text is, and each object's members.
 * @param {string} text @returns {Node}
 */
export function parse(text) {
  return parseValue({ text, at: 0 });
}

/** @param {Cursor} c */
function skipSpace(c) {
  while (/[ \t\r\n]/.test(c.text[c.at] ?? '')) c.at++;
}

/** @param {Cursor} c @returns {Node} */
function parseValue(c) {
  skipSpace(c);
  const start = c.at;
  if (c.text[c.at] === '{') return parseObject(c);
  if (c.text[c.at] === '[') parseArray(c);
  else if (c.text[c.at] === '"') parseString(c);
  else while (c.at < c.text.length && !/[\s,\]}]/.test(c.text[c.at])) c.at++;
  return { start, end: c.at };
}

/** @param {Cursor} c @returns {string} */
function parseString(c) {
  const start = c.at++;
  while (c.text[c.at] !== '"') {
    if (c.at >= c.text.length) throw new Error('unterminated string in JSON text');
    c.at += c.text[c.at] === '\\' ? 2 : 1;
  }
  c.at++;
  return String(JSON.parse(c.text.slice(start, c.at)));
}

/** @param {Cursor} c @returns {Node} */
function parseObject(c) {
  const start = c.at++;
  /** @type {Member[]} */
  const members = [];
  for (skipSpace(c); c.text[c.at] !== '}'; skipSpace(c)) {
    if (c.at >= c.text.length) throw new Error('unterminated object in JSON text');
    if (c.text[c.at] === ',') c.at++;
    skipSpace(c);
    const keyStart = c.at;
    const key = parseString(c);
    skipSpace(c);
    c.at++; // the colon
    members.push({ key, start: keyStart, value: parseValue(c) });
  }
  c.at++;
  return { start, end: c.at, members };
}

/** @param {Cursor} c */
function parseArray(c) {
  c.at++;
  for (skipSpace(c); c.text[c.at] !== ']'; skipSpace(c)) {
    if (c.at >= c.text.length) throw new Error('unterminated array in JSON text');
    if (c.text[c.at] === ',') c.at++;
    parseValue(c);
  }
  c.at++;
}
