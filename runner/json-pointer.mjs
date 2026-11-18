// JSON Pointer (RFC 6901) tokens: the shared way the config validator and the report decoders
// name a place in a JSON value.

/**
 * One reference token, escaped: "~" becomes "~0" and "/" becomes "~1".
 * @param {string | number} token
 */
export const escapeToken = (token) => String(token).replaceAll('~', '~0').replaceAll('/', '~1');

/**
 * One reference token, unescaped.
 * @param {string} token
 */
export const unescapeToken = (token) => token.replaceAll('~1', '/').replaceAll('~0', '~');

/**
 * The pointer to a path of keys and indexes; "" for the root.
 * @param {readonly (string | number)[]} segments
 */
export const pointerTo = (segments) => segments.map((s) => `/${escapeToken(s)}`).join('');
