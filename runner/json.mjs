// Reading JSON the runner does not control (tool reports, configs, ASTs). JSON.parse returns
// `any`; these helpers return `unknown` and narrow it, so a report's shape is checked once at the
// boundary and the code after it is typed. A report that fails the check is the check's ERROR.

/**
 * @param {string} text
 * @returns {unknown}
 */
export const parseJson = (text) => /** @type {unknown} */ (JSON.parse(text));

/**
 * A plain object (not null, not an array).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {unknown} value @returns {string | undefined} */
export const asString = (value) => (typeof value === 'string' ? value : undefined);

/** @param {unknown} value @returns {value is string} */
export const isString = (value) => typeof value === 'string';
/** @param {unknown} value @returns {value is number} */
export const isNumber = (value) => typeof value === 'number';

/**
 * JSON with comments and trailing commas, as tsconfig allows.
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const [kept, next] = jsoncToken(text, i);
    out += kept;
    i = next;
  }
  return parseJson(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** @typedef {[kept: string, next: number]} Token the text to keep, and the index after the token */

/**
 * The token at `i`: a string, a comment, or one other character.
 * @param {string} text
 * @param {number} i
 * @returns {Token}
 */
function jsoncToken(text, i) {
  if (text[i] === '"') return stringToken(text, i);
  if (text.startsWith('//', i)) return lineComment(text, i);
  if (text.startsWith('/*', i)) return blockComment(text, i);
  return [text[i], i + 1];
}

/**
 * A string, kept whole: a backslash escapes the next character, so `\"` does not end it.
 * @param {string} text
 * @param {number} start the opening quote
 * @returns {Token}
 */
function stringToken(text, start) {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return [text.slice(start, i + 1), i + 1];
}

/**
 * A line comment, dropped up to its newline, which is kept.
 * @param {string} text
 * @param {number} start
 * @returns {Token}
 */
function lineComment(text, start) {
  const end = text.indexOf('\n', start);
  return ['\n', end < 0 ? text.length : end + 1];
}

/**
 * A block comment, dropped. One that is never closed drops the rest of the text.
 * @param {string} text
 * @param {number} start
 * @returns {Token}
 */
function blockComment(text, start) {
  const end = text.indexOf('*/', start + 2);
  return ['', end < 0 ? text.length : end + 2];
}
