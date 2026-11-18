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

/**
 * An object whose listed properties are arrays: the envelope of a tool report.
 * @template {string} K
 * @param {unknown} value
 * @param {K[]} keys
 * @returns {value is Record<string, unknown> & Record<K, unknown[]>}
 */
export const hasArrays = (value, keys) => isObject(value) && keys.every((k) => Array.isArray(value[k]));

/** @param {unknown} value @returns {string | undefined} */
export const asString = (value) => (typeof value === 'string' ? value : undefined);

/** @param {unknown} value @returns {value is string} */
export const isString = (value) => typeof value === 'string';
/** @param {unknown} value @returns {value is number} */
export const isNumber = (value) => typeof value === 'number';
/** @param {unknown} value @returns {value is boolean} */
export const isBoolean = (value) => typeof value === 'boolean';

/** @typedef {(value: unknown) => boolean} Check a test of one field's shape */

/**
 * Absent, or what `check` accepts: an optional field that is present must be valid.
 * @param {Check} check
 * @returns {Check}
 */
export const optional = (check) => (value) => value === undefined || check(value);

/**
 * Null, or what `check` accepts.
 * @param {Check} check
 * @returns {Check}
 */
export const nullable = (check) => (value) => value === null || check(value);

/**
 * An array whose every item `check` accepts.
 * @param {Check} check
 * @returns {Check}
 */
export const listOf = (check) => (value) => Array.isArray(value) && value.every((v) => check(v));

/**
 * Absent, or a string.
 * @param {unknown} value
 * @returns {value is string | undefined}
 */
export const optionalString = (value) => value === undefined || typeof value === 'string';
