// Type tests for runner/decode.mjs: checked by `npm run typecheck`, never executed. Each `Equal`
// line fails the typecheck when an inferred type drifts; each @ts-expect-error fails it when a
// type becomes loose enough to accept a mistake.

import { listOf, number, oneOf, optional, recordOf, shape, string, tupleStartingWith, unknown } from '../../runner/decode.mjs';

/**
 * True only when A and B are the same type (not merely assignable either way).
 * @template A, B
 * @typedef {(<G>() => G extends A ? 1 : 2) extends (<G>() => G extends B ? 1 : 2) ? true : false} Equal
 */

/** @template D @typedef {import('../../runner/decode.mjs').Infer<D>} Infer */

export const point = shape({ file: string, line: optional(number), data: unknown });

/** @type {Equal<Infer<typeof point>, { file: string, line?: number | undefined, data: unknown }>} */
export const shapeWithOptionalField = true;

/** @type {Equal<Infer<ReturnType<typeof listOf<string>>>, string[]>} */
export const list = true;

export const files = recordOf(listOf(shape({ id: string })));
/** @type {Equal<Infer<typeof files>, Record<string, { id: string }[]>>} */
export const record = true;

export const type = oneOf(string, tupleStartingWith(string));
/** @type {Equal<Infer<typeof type>, string | [string, ...unknown[]]>} */
export const union = true;

/** @param {Infer<typeof point>} p */
export const misuse = (p) => {
  // @ts-expect-error a misspelled field is not on the type
  void p.flie;
  // @ts-expect-error an optional field may be undefined
  void p.line.toFixed();
};
