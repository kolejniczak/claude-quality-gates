// The tool step: what every check that runs a tool does the same way. It resolves the tool
// before the check's own code runs (so an empty scope cannot hide a missing tool), runs it, turns
// an exit code outside the check's table into ERROR with a tail of the output, reads the report
// through a decoder, and puts the tool's version and the report's path on every outcome. A step
// that fails ends the check with its ERROR; the check's code does not test for it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeOrThrow } from './decode.mjs';
import { errorMessage, tail } from './exec.mjs';
import { parseJson } from './json.mjs';

/**
 * @typedef {import('./run.mjs').Outcome} Outcome
 * @typedef {Pick<import('./run.mjs').CheckContext, 'tool' | 'exec' | 'outDir' | 'rel'>} ToolContext
 * @typedef {{ exitCodes: readonly number[], env?: NodeJS.ProcessEnv, cwd?: string }} ExecOptions
 *   exitCodes: the codes the check reads a result from; any other is ERROR
 * @typedef {object} ToolStep
 * @property {(file: string) => string} reportAt the report's path in the check's output folder;
 *   from here on, every outcome carries it as reportPath
 * @property {(args: string[], options: ExecOptions) => Promise<import('./exec.mjs').ToolRun>} exec
 *   runs the tool; an exit code outside `exitCodes` ends the check with ERROR
 * @property {<T>(decoder: import('./decode.mjs').Decoder<T>) => T} readReport the report at
 *   reportAt, decoded; one that cannot be read or decoded ends the check with ERROR
 */

/** An ERROR that ends the check: thrown by a step, caught only by toolStep. */
class Stop extends Error {
  /** @param {string} error */
  constructor(error) {
    super(error);
    this.outcome = /** @type {Outcome} */ ({ status: 'ERROR', error });
  }
}

/**
 * The outcome of `body`, run with the resolved tool `name`, with `toolVersion` and (once reportAt
 * named it) `reportPath` on it. A failed step's ERROR is the outcome; anything else thrown,
 * a missing tool included, is thrown on.
 * @param {ToolContext} ctx
 * @param {keyof typeof import('./exec.mjs').PINNED} name
 * @param {(step: ToolStep) => Promise<Outcome>} body
 * @returns {Promise<Outcome>}
 */
export async function toolStep(ctx, name, body) {
  const tool = await ctx.tool(name);
  /** @type {{ toolVersion: string, reportPath?: string }} */
  const base = { toolVersion: `${name} ${tool.version}` };
  /** @type {string | undefined} */
  let reportFile;
  /** @type {ToolStep} */
  const step = {
    reportAt(file) {
      reportFile = join(ctx.outDir, file);
      base.reportPath = ctx.rel(reportFile);
      return reportFile;
    },
    async exec(args, { exitCodes, ...options }) {
      const run = await ctx.exec(tool.command, args, options);
      if (run.exitCode === null || !exitCodes.includes(run.exitCode)) throw new Stop(`${name} exited ${run.exitCode}: ${outputTail(run)}`);
      return run;
    },
    readReport(decoder) {
      if (reportFile === undefined) throw new Error(`${name}: readReport before reportAt`);
      return readDecoded(name, reportFile, decoder);
    },
  };
  return { ...(await outcomeOf(body, step)), ...base };
}

/**
 * The body's outcome, or the ERROR of the step that stopped it.
 * @param {(step: ToolStep) => Promise<Outcome>} body @param {ToolStep} step
 */
async function outcomeOf(body, step) {
  try {
    return await body(step);
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    throw e;
  }
}

/**
 * The report in `file`, decoded; one that cannot be read stops the check.
 * @template T
 * @param {string} name @param {string} file @param {import('./decode.mjs').Decoder<T>} decoder
 * @returns {T}
 */
function readDecoded(name, file, decoder) {
  try {
    return decodeOrThrow(decoder, parseJson(readFileSync(file, 'utf8')));
  } catch (e) {
    throw new Stop(`${name} report cannot be read: ${errorMessage(e)}`);
  }
}

/**
 * What an ERROR quotes: the end of stdout then stderr. Errors usually go to stderr, so they come
 * last and survive the cut; a tool that reports on stdout is still quoted.
 * @param {import('./exec.mjs').ToolRun} run
 */
const outputTail = (run) =>
  tail(
    [run.stdout, run.stderr]
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n'),
  );
