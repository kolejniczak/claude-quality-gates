// Type tests for runner/decode.mjs: checked by `npm run typecheck`, never executed. Each `Equal`
// line fails the typecheck when an inferred type drifts; each @ts-expect-error fails it when a
// type becomes loose enough to accept a mistake.

import { boolean, listOf, number, oneOf, optional, recordOf, shape, string, tupleStartingWith, unknown } from '../../runner/decode.mjs';

/**
 * True only when A and B are the same type (not merely assignable either way).
 * @template A, B
 * @typedef {(<G>() => G extends A ? 1 : 2) extends (<G>() => G extends B ? 1 : 2) ? true : false} Equal
 */

/** @template D @typedef {import('../../runner/decode.mjs').Infer<D>} Infer */

/** @type {Equal<Infer<typeof string>, string>} */
export const stringType = true;
/** @type {Equal<Infer<typeof number>, number>} */
export const numberType = true;
export const flag = shape({ on: boolean });
/** @type {Equal<Infer<typeof flag>, { on: boolean }>} */
export const booleanType = true;
/** @type {Equal<Infer<typeof unknown>, unknown>} */
export const unknownType = true;
/** @type {Equal<Infer<ReturnType<typeof tupleStartingWith<number>>>, [number, ...unknown[]]>} */
export const tuple = true;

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

// The pilot reader: semgrep's inferred types equal the typedefs it used to declare by hand.
/** @typedef {import('../../runner/checks/semgrep.mjs').SemgrepReport} SemgrepReport */
/** @typedef {import('../../runner/checks/semgrep.mjs').SemgrepError} SemgrepError */

/** @type {Equal<SemgrepReport['results'][number], { check_id: string, path: string, start: { line: number }, end?: { line: number }, extra?: { message?: string, severity?: string } }>} */
export const semgrepResult = true;
/** @type {Equal<SemgrepError, { level?: string, type?: string | [string, ...unknown[]], path?: string, rule_id?: string, message?: string }>} */
export const semgrepError = true;
/** @type {Equal<Omit<SemgrepReport, 'results' | 'errors'>, { version?: string, paths?: { scanned?: string[] } }>} */
export const semgrepEnvelope = true;

/** @param {SemgrepReport} report */
export const semgrepMisuse = (report) => {
  // @ts-expect-error a misspelled field is not on the type
  void report.results[0].checkId;
  // @ts-expect-error paths is optional, so reading scanned needs ?.
  void report.paths.scanned;
};

// The second reader: the mutation report's file-keyed record, against its old typedefs.
/** @typedef {import('../../runner/mutation/report.mjs').MutationReport} MutationReport */
/** @typedef {{ line: number, column: number }} Position */
/** @typedef {{ id: string, status: string, mutatorName: string, replacement?: string, location: { start: Position, end: Position } }} OldMutant */

/** @type {Equal<MutationReport, { thresholds?: { high?: number, low?: number }, files: Record<string, { mutants?: OldMutant[] }> }>} */
export const mutationReport = true;

/** @param {MutationReport} report */
export const mutationMisuse = (report) => {
  // @ts-expect-error mutants is optional, so iterating it needs ?? []
  void report.files['src/a.ts'].mutants.length;
};

// jscpd and osv-scanner: the inferred report types equal the typedefs they declared by hand.
/** @typedef {import('../../runner/checks/jscpd.mjs').JscpdReport} JscpdReport */
/** @typedef {{ name: string, start: number, end: number }} OldJscpdFile */

/** @type {Equal<JscpdReport, { duplicates: { lines: number, isNew?: boolean, firstFile: OldJscpdFile, secondFile: OldJscpdFile }[], statistics: { total: { newClones: number, sources?: number } } }>} */
export const jscpdReport = true;

/** @typedef {import('../../runner/checks/osv-scanner.mjs').OsvResult} OsvResult */
/** @typedef {{ name?: string, version?: string, ecosystem?: string }} OldOsvPackageInfo */

/** @type {Equal<OsvResult, { source?: { path?: string }, packages?: { package?: OldOsvPackageInfo, groups?: { ids?: string[] }[], vulnerabilities?: { id: string }[] }[] }>} */
export const osvResult = true;
