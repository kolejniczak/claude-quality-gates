// The tool step: what every check that runs a tool does the same way. It resolves the tool
// before the check's own code runs (so an empty scope cannot hide a missing tool), runs it, turns
// an exit code outside the check's table into ERROR with a tail of the output, reads the report
// through a decoder, and puts the tool's version (and the report's path, once the report is
// there) on every outcome. A step
// that fails ends the check with its ERROR; the check's code does not test for it.

import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeOrThrow } from './decode.mjs';
import { errorMessage, tail } from './exec.mjs';
import { parseJson } from './json.mjs';

/**
 * @typedef {import('./run.mjs').Outcome} Outcome
 * @typedef {Pick<import('./run.mjs').CheckContext, 'tool' | 'exec' | 'outDir' | 'rel'>} ToolContext
 * @typedef {{ exitCodes?: readonly number[], env?: NodeJS.ProcessEnv, cwd?: string }} ExecOptions
 *   exitCodes: the codes the check reads a result from; any other is ERROR. Left out, every run is
 *   handed back and the check reads its exit code itself.
 * @typedef {{ label: string, command: string[], toolVersion: string }} ResolvedTool a tool the
 *   check resolves itself (not a pinned one): label names it in the ERRORs the step writes
 * @typedef {object} ToolStep
 * @property {(file: string) => string} reportAt the report's path in the check's output folder;
 *   from here on, an outcome carries it as reportPath if the file is there when the check ends
 * @property {(args: string[], options?: ExecOptions) => Promise<import('./exec.mjs').ToolRun>} exec
 *   runs the tool; an exit code outside `exitCodes` ends the check with ERROR
 * @property {(run: import('./exec.mjs').ToolRun) => string} quote what an ERROR quotes from the
 *   run, for a check that writes its own message
 * @property {<T>(decoder: import('./decode.mjs').Decoder<T>, file?: string) => T} readReport the
 *   report at reportAt (or at `file`, a part's own report), decoded; one the last run did not
 *   write, or one that cannot be read or decoded, ends the check with ERROR. Either form before
 *   reportAt or before exec is a mistake in the check
 * @property {(error: string) => never} fail ends the check with this ERROR, for a check that finds
 *   the failure in the tool's output itself
 * @property {(skipReason: string) => never} skip ends the check with this SKIP, for a check whose
 *   tool says it cannot measure (no licence, not logged in)
 * @property {(details: Record<string, unknown>) => void} errorDetails the details every ERROR the
 *   step ends the check with carries from here on (what the check was asked to do, say); an
 *   outcome the check returns itself keeps its own
 * @property {<T>(part: string, run: () => T | Promise<T>) => Promise<T>} within runs one part of the
 *   check (one of several runs); a step's ERROR inside it is prefixed with `<part>: `
 */

/** An ERROR (or a SKIP) that ends the check: thrown by a step, caught only by toolStep. */
class Stop extends Error {
  /** @param {string} error @param {Outcome} [outcome] */
  constructor(error, outcome = { status: 'ERROR', error }) {
    super(error);
    this.outcome = outcome;
  }
}

/**
 * The outcome of `body`, run with the resolved tool, with `toolVersion` and (once reportAt named
 * it, and only if the file is there when the check ends) `reportPath` on it. A failed step's ERROR is the outcome; anything else thrown, a missing
 * tool included, is thrown on.
 * @param {ToolContext} ctx
 * @param {keyof typeof import('./exec.mjs').PINNED | ResolvedTool | (() => ResolvedTool | Promise<ResolvedTool>)} which
 *   a pinned tool's name, a tool the check resolved itself, or how the check resolves its own tool
 * @param {(step: ToolStep) => Outcome | Promise<Outcome>} body
 * @returns {Promise<Outcome>}
 */
export async function toolStep(ctx, which, body) {
  const { label, command, toolVersion } = await resolved(ctx, which);
  /** @type {string | undefined} */
  let reportFile;
  const runs = lastRuns();
  /** @type {Record<string, unknown> | undefined} what errorDetails set */
  let details;
  /** @type {ToolStep} */
  const step = {
    reportAt(file) {
      reportFile = join(ctx.outDir, file);
      return reportFile;
    },
    async exec(args, { exitCodes, ...options } = {}) {
      const run = await ctx.exec(command, args, options);
      runs.saw(run);
      if (outsideTable(exitCodes, run.exitCode)) throw new Stop(`${label} exited ${run.exitCode}: ${outputTail(run)}`);
      return run;
    },
    quote: outputTail,
    fail(error) {
      throw new Stop(error);
    },
    skip(skipReason) {
      throw new Stop(skipReason, { status: 'SKIP', skipReason });
    },
    errorDetails(given) {
      details = given;
    },
    readReport(decoder, file) {
      const named = required(reportFile, `${label}: readReport before reportAt`);
      const run = required(runs.last(), `${label}: readReport before exec`);
      return readDecoded({ label, run }, file ?? named, decoder);
    },
    within: (part, run) => partOf(part, () => runs.within(run)),
  };
  const outcome = await outcomeOf(body, step, (stopped) => withDetails(stopped, details));
  return { ...outcome, toolVersion, ...writtenReport(ctx, reportFile) };
}

/**
 * `reportPath` for the report reportAt named, when the file is there: no outcome points at a
 * report the run never wrote.
 * @param {ToolContext} ctx @param {string | undefined} file
 * @returns {{ reportPath?: string }}
 */
const writtenReport = (ctx, file) => (file !== undefined && existsSync(file) ? { reportPath: ctx.rel(file) } : {});

/**
 * Whether a table is given and the exit code is not in it; a run killed by a signal (null) is in
 * no table.
 * @param {readonly number[] | undefined} exitCodes @param {number | null} exitCode
 */
function outsideTable(exitCodes, exitCode) {
  if (exitCodes === undefined) return false;
  return exitCode === null || !exitCodes.includes(exitCode);
}

/**
 * The tool `which` names, resolved: a pinned tool is labelled by its name.
 * @param {ToolContext} ctx @param {Parameters<typeof toolStep>[1]} which
 * @returns {Promise<ResolvedTool>}
 */
async function resolved(ctx, which) {
  if (typeof which === 'function') return which();
  if (typeof which === 'object') return which;
  const tool = await ctx.tool(which);
  return { label: which, command: tool.command, toolVersion: `${which} ${tool.version}` };
}

/**
 * @typedef {{ run?: import('./exec.mjs').ToolRun, outer?: PartRuns }} PartRuns the last run of a
 *   part, and the part it is in
 */

/**
 * The last run, which a missing report quotes. Each part keeps its own, so parts that run side by
 * side quote their own run; a part with none of its own, and the check outside its parts, quote
 * the last run of all.
 */
function lastRuns() {
  /** @type {AsyncLocalStorage<PartRuns>} */
  const parts = new AsyncLocalStorage();
  /** @type {import('./exec.mjs').ToolRun | undefined} */
  let last;
  return {
    /** @param {import('./exec.mjs').ToolRun} run */
    saw(run) {
      last = run;
      for (let part = parts.getStore(); part; part = part.outer) part.run = run;
    },
    last: () => parts.getStore()?.run ?? last,
    /** @template T @param {() => T} run */
    within: (run) => parts.run({ outer: parts.getStore() }, run),
  };
}

/**
 * What `run` gives; a step's ERROR inside it names the part.
 * @template T
 * @param {string} part @param {() => T | Promise<T>} run
 * @returns {Promise<T>}
 */
async function partOf(part, run) {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Stop && e.outcome.status === 'ERROR') throw new Stop(`${part}: ${e.message}`);
    throw e;
  }
}

/**
 * The body's outcome, or (as `stopped` gives it) the outcome of the step that stopped it.
 * @param {Parameters<typeof toolStep>[2]} body @param {ToolStep} step
 * @param {(outcome: Outcome) => Outcome} stopped
 */
async function outcomeOf(body, step, stopped) {
  try {
    return await body(step);
  } catch (e) {
    if (e instanceof Stop) return stopped(e.outcome);
    throw e;
  }
}

/**
 * A step's outcome, with errorDetails' details on it if it is an ERROR.
 * @param {Outcome} outcome @param {Record<string, unknown> | undefined} details
 * @returns {Outcome}
 */
const withDetails = (outcome, details) => (outcome.status === 'ERROR' && details !== undefined ? { ...outcome, details } : outcome);

/**
 * The report in `file`, decoded. A report the run did not write, or one that cannot be read,
 * stops the check; a missing one quotes the run that should have written it.
 * @template T
 * @param {{ label: string, run: import('./exec.mjs').ToolRun }} writer the tool and its last run
 * @param {string} file @param {import('./decode.mjs').Decoder<T>} decoder
 * @returns {T}
 */
function readDecoded(writer, file, decoder) {
  mustBeWritten(writer, file);
  const { label } = writer;
  try {
    return decodeOrThrow(decoder, parseJson(readFileSync(file, 'utf8')));
  } catch (e) {
    throw new Stop(`${label} report cannot be read: ${errorMessage(e)}`);
  }
}

/**
 * Stops the check when the run did not write `file`, quoting the run.
 * @param {{ label: string, run: import('./exec.mjs').ToolRun }} writer @param {string} file
 */
function mustBeWritten({ label, run }, file) {
  if (!existsSync(file)) throw new Stop(`${label} wrote no report (exit ${run.exitCode}): ${outputTail(run)}`);
}

/**
 * `value`; without it, the check called a step out of order, which is a mistake in the check.
 * @template T
 * @param {T | undefined} value @param {string} mistake
 * @returns {T}
 */
function required(value, mistake) {
  if (value === undefined) throw new Error(mistake);
  return value;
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
