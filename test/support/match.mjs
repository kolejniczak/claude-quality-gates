// Vitest's asymmetric matchers are typed `any`. These return them as `unknown`, so a test that
// puts one inside an expected object is not an unsafe `any` assignment. Behaviour is Vitest's.
import { expect } from 'vitest';

/** @param {string | RegExp} pattern @returns {unknown} */
export const matching = (pattern) => /** @type {unknown} */ (expect.stringMatching(pattern));

/** @param {string} text @returns {unknown} */
export const containing = (text) => /** @type {unknown} */ (expect.stringContaining(text));

/** @param {unknown} constructor e.g. Number, String @returns {unknown} */
export const anyOf = (constructor) => /** @type {unknown} */ (expect.any(constructor));

/** @param {Record<string, unknown>} object @returns {unknown} */
export const objectContaining = (object) => /** @type {unknown} */ (expect.objectContaining(object));

/** @param {unknown[]} items @returns {unknown} */
export const arrayContaining = (items) => /** @type {unknown} */ (expect.arrayContaining(items));
