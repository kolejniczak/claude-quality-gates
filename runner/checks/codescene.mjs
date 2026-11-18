// CodeScene Code Health of the changed files (`cs delta`), target 10.0 by default. Optional:
// SKIP with a one-line notice when cs is missing, not logged in, or has no valid licence. Any
// other cs error is ERROR.
//
// How cs reports these (no official docs; from CodeScene's own MCP server, which wraps cs):
// - An invalid or expired licence or token: exit non-zero, stderr `License check failed: [401|403] …`.
//   The same prefix without a status code (`could not reach`, SSL errors) is a network problem,
//   so it stays ERROR.
// - `cs auth status --output-format json`: `status` is `signed_in` or `signed_out`.
//   CS_ACCESS_TOKEN also counts as a login.
// - `cs delta --output-format json --include-metadata [<base> | --staged]` lists files with
//   findings or a score change: `{ metadata, results: [{ name, old-score?, new-score?, findings }] }`.
//   Other changed files, and a listed file without a `new-score` key, are scored with
//   `cs review --output-format json <file>`, which prints `{ score, review }`. An explicit null
//   score, from either, means cs returned no score; output of any other shape cannot be read.
//   Both are ERROR naming the file, and every other file is still scored. A `cs review` that
//   cannot run at all (a timeout, or cs failing to start) is ERROR too, and stops further reviews.

import { TimeoutError, ToolMissingError, tail, errorMessage } from '../exec.mjs';
import { isStackSource } from '../file-kinds.mjs';
import { hasArrays, isNumber, isObject, listOf, nullable, optional, optionalString, parseJson } from '../json.mjs';

const NOT_CHECKED = 'Code Health not checked';
const LICENCE = /License check failed: \[\d+\][^\r\n]*/;

/** @type {import('../run.mjs').Check} */
export const codescene = {
  name: 'codescene',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.dotnet || config.stacks.typescript),
  async run(ctx) {
    let tool;
    try {
      tool = await ctx.tool('cs');
    } catch (e) {
      if (e instanceof ToolMissingError) return { status: 'SKIP', skipReason: `cs (CodeScene CLI) is not installed; ${NOT_CHECKED}` };
      const skip = noLicence(errorMessage(e));
      if (skip) return skip;
      throw e;
    }
    const toolVersion = `cs ${tool.version}`;
    const env = { ...process.env, CS_DISABLE_VERSION_CHECK: '1' };
    /** @param {string[]} args */
    const cs = (args) => ctx.exec(tool.command, args, { env });

    if (!process.env.CS_ACCESS_TOKEN) {
      const auth = await cs(['auth', 'status', '--output-format', 'json']);
      const skip = noLicence(auth.stderr, toolVersion);
      if (skip) return skip;
      if (auth.exitCode !== 0) return { status: 'ERROR', toolVersion, error: `cs auth status exited ${auth.exitCode}: ${tail(auth.stderr || auth.stdout)}` };
      let status;
      try {
        const out = parseJson(auth.stdout);
        if (!isObject(out)) throw new Error('not an object');
        status = out.status;
      } catch {
        return { status: 'ERROR', toolVersion, error: `cs auth status output cannot be read: ${tail(auth.stdout)}` };
      }
      if (status !== 'signed_in') return { status: 'SKIP', toolVersion, skipReason: `cs is not logged in (cs auth login, or CS_ACCESS_TOKEN); ${NOT_CHECKED}` };
    }

    const files = changedSource(ctx);
    if (files.length === 0) return { status: 'SKIP', toolVersion, skipReason: 'no changed .NET or TypeScript source file in scope' };
    const target = ctx.config.checks.codescene.target;
    const { scope } = ctx;
    /** @type {string[]} */
    let against;
    if (scope.mode === 'commit') against = ['--staged'];
    else if (scope.commits?.base) against = [scope.commits.base];
    else return { status: 'ERROR', toolVersion, error: 'cs delta needs a base commit; this scope has none (whole history)' };

    const delta = await cs(['delta', '--output-format', 'json', '--include-metadata', ...against]);
    const deltaSkip = noLicence(delta.stderr, toolVersion);
    if (deltaSkip) return deltaSkip;
    if (delta.exitCode !== 0) return { status: 'ERROR', toolVersion, error: `cs delta exited ${delta.exitCode}: ${tail(delta.stderr || delta.stdout)}` };
    let results;
    try {
      results = readDelta(delta.stdout);
    } catch (e) {
      return { status: 'ERROR', toolVersion, error: `cs delta output cannot be read (${errorMessage(e)}): ${tail(delta.stdout)}` };
    }

    /** @type {Record<string, number>} */
    const scores = {};
    /** @type {import('../run.mjs').Finding[]} */
    const findings = [];
    /** @type {string[]} */
    const unscored = [];
    // A file cs review fails on is collected as an error, and the next file is still scored.
    /** @type {string[]} */
    const errors = [];
    // A cs review that could not run (a timeout, or cs failing to start) would most likely fail the
    // same way for every file, each at the full timeout: review stops there, and the files it would
    // have scored are named. Files delta scored are still read.
    let reviewStopped = false;
    /** @type {string[]} */
    const notReviewed = [];
    const listed = new Map(results.map((r) => [r.name.replaceAll('\\', '/'), r]));
    for (const file of files) {
      const r = listed.get(file);
      /** @type {number | null | undefined} */
      let score;
      /** @type {number | null | undefined} */
      let old;
      /** @type {string[]} */
      let categories = [];
      // A result without a `new-score` key is scored as if delta had not listed the file.
      if (r && Object.hasOwn(r, 'new-score')) {
        score = r['new-score'];
        old = r['old-score'];
        categories = (r.findings ?? []).flatMap((f) => (f.category ? [f.category] : []));
      } else if (reviewStopped) {
        notReviewed.push(file);
        continue;
      } else {
        /** @type {import('../exec.mjs').ToolRun} */
        let review;
        try {
          review = await cs(['review', '--output-format', 'json', file]);
        } catch (e) {
          // Only a timeout or a failure to start (a Node system error, with a `code`); anything else is a bug.
          if (!(e instanceof TimeoutError || (e instanceof Error && 'code' in e))) throw e;
          errors.push(`cs review ${file} could not run (${errorMessage(e)})`);
          reviewStopped = true;
          continue;
        }
        const reviewSkip = noLicence(review.stderr, toolVersion);
        if (reviewSkip) return reviewSkip;
        if (review.exitCode !== 0) {
          errors.push(`cs review ${file} exited ${review.exitCode}: ${tail(review.stderr || review.stdout)}`);
          continue;
        }
        try {
          score = reviewScore(review.stdout);
        } catch (e) {
          errors.push(`cs review ${file} output cannot be read (${errorMessage(e)}): ${tail(review.stdout)}`);
          continue;
        }
      }
      // A changed source file without a score was not checked: that is no pass.
      if (typeof score !== 'number') {
        unscored.push(file);
        continue;
      }
      scores[file] = score;
      if (score < target) {
        findings.push({
          file,
          message: `Code Health ${score} < ${target}${typeof old === 'number' ? ` (was ${old})` : ''}${categories.length ? `: ${categories.join(', ')}` : ''}`,
        });
      }
    }
    const details = { target, scores };
    // ERROR if any file is unscored, failed review or was not reviewed, then FAIL if any is below target, then PASS.
    // The findings stay in the result on ERROR.
    if (notReviewed.length) errors.push(`cs review stopped; not scored: ${notReviewed.join(', ')}`);
    if (unscored.length) errors.push(`cs gave no Code Health score for ${unscored.join(', ')}`);
    if (errors.length) return { status: 'ERROR', toolVersion, error: errors.join('; '), findings, details };
    return { status: findings.length ? 'FAIL' : 'PASS', toolVersion, findings, details };
  },
};

/**
 * A file in `cs delta` output: the part the check reads.
 * @typedef {{ name: string, 'new-score'?: number | null, 'old-score'?: number | null, findings?: { category?: string }[] }} DeltaResult
 */

const optionalScore = optional(nullable(isNumber));

/** @param {unknown} r */
const isDeltaResult = (r) =>
  isObject(r) &&
  typeof r.name === 'string' &&
  optionalScore(r['new-score']) &&
  optionalScore(r['old-score']) &&
  optional(listOf((f) => isObject(f) && optionalString(f.category)))(r.findings);

/**
 * `cs delta` output, checked: the results list and each file's name, scores and finding categories.
 * @param {string} text
 * @returns {DeltaResult[]}
 */
function readDelta(text) {
  const raw = parseJson(text);
  if (!hasArrays(raw, ['results'])) throw new Error('no results list');
  for (const r of raw.results) {
    if (!isDeltaResult(r)) throw new Error(`a result without a name, or with a malformed score or finding: ${JSON.stringify(r).slice(0, 200)}`);
  }
  return /** @type {DeltaResult[]} */ (raw.results);
}

/**
 * The score in `cs review` output (`{ score, review }`, as cs 1.0.58 prints it), checked. A null
 * score means cs returned no score, cause unknown: cs 1.0.58 prints `{"score":null,"review":[]}`
 * alike for a file of constants, an empty file and a file that does not parse.
 * @param {string} text
 * @returns {number | null}
 */
function reviewScore(text) {
  const raw = parseJson(text);
  if (!hasArrays(raw, ['review']) || !nullable(isNumber)(raw.score)) throw new Error('not { score, review }');
  return /** @type {number | null} */ (raw.score);
}

/**
 * The SKIP for an invalid or expired licence, when cs output says so.
 * @param {string} output @param {string} [toolVersion]
 * @returns {import('../run.mjs').Outcome | null}
 */
function noLicence(output, toolVersion) {
  const licence = LICENCE.exec(output);
  return licence ? { status: 'SKIP', toolVersion, skipReason: `cs has no valid licence (${licence[0].trim()}); ${NOT_CHECKED}` } : null;
}

/** Changed .NET and TypeScript source files. @param {import('../run.mjs').CheckContext} ctx */
function changedSource(ctx) {
  return Object.keys(ctx.scope.changes).filter((f) => isStackSource(ctx.config, ['dotnet', 'typescript'], f));
}
