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
//   `cs review --output-format json <file>`, which prints `{ score, review }`. cs review reads
//   the working-tree file in every mode. At commit that is the staged content only as far as
//   `git status` sees: every file scored here is inside a stack path, and commit mode refuses
//   unstaged changes there (push mode refuses uncommitted ones). An explicit null score, from
//   either, means cs returned no score; output of any other shape cannot be read.
//   Both are ERROR naming the file, and every other file is still scored. A file with no score is
//   waived instead when `codescene.unscored` lists it for its current git blob id: a note, not an error.
//   Every file waived is SKIP, since nothing was measured; a listed file that now scores gets a note.
//   An entry that is not a regular, gated source file is ERROR before cs runs. A `cs review` that
//   cannot run at all (a timeout, or cs failing to start) is ERROR too, and stops further reviews.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { TimeoutError, ToolMissingError, tail, errorMessage } from '../exec.mjs';
import { isStackSource } from '../file-kinds.mjs';
import { git } from '../git.mjs';
import { hasArrays, isNumber, isObject, listOf, nullable, optional, optionalString, parseJson } from '../json.mjs';

const NOT_CHECKED = 'Code Health not checked';
const LICENCE = /License check failed: \[\d+\][^\r\n]*/;
/** The stacks whose source files cs scores. @type {import('../file-kinds.mjs').Stack[]} */
const SCORED_STACKS = ['dotnet', 'typescript'];

/** @type {import('../run.mjs').Check} */
export const codescene = {
  name: 'codescene',
  kind: 'change-scoped',
  applies: (config) => SCORED_STACKS.some((s) => config.stacks[s]),
  async run(ctx) {
    const unusable = unusableWaivers(ctx);
    if (unusable.length) return { status: 'ERROR', error: unusable.join('; ') };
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
    const noScore = [];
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
      // A changed source file without a score was not checked: that is no pass, unless waived.
      if (typeof score !== 'number') {
        noScore.push(file);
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
    const waived = waive(ctx, noScore);
    // A listed file that now gets a score is scored as any other; its entry can go. A listed file
    // outside this run's change scope is not judged here.
    const stale = ctx.config.checks.codescene.unscored
      .filter(({ path }) => Object.hasOwn(scores, path))
      .map(({ path }) => `codescene.unscored entry ${path} is no longer needed: CodeScene now scores it ${scores[path]}`);
    const notes = [...waived.notes, ...stale];
    const details = { target, scores, unscored: waived.files };
    // ERROR if any file is unscored and not waived, failed review or was not reviewed; then SKIP if
    // every file was waived; then FAIL if any is below target; then PASS. The findings and notes
    // stay in the result on ERROR.
    if (notReviewed.length) errors.push(`cs review stopped; not scored: ${notReviewed.join(', ')}`);
    errors.push(...waived.errors);
    if (waived.unlisted.length) errors.push(`cs gave no Code Health score for ${waived.unlisted.join(', ')}`);
    if (errors.length) return { status: 'ERROR', toolVersion, error: errors.join('; '), findings, notes, details };
    // Every file waived: nothing was measured, so a PASS would claim a measurement that never happened.
    if (waived.files.length === files.length) {
      const n = files.length;
      return { status: 'SKIP', toolVersion, skipReason: `CodeScene returned no scores (${n} file${n === 1 ? '' : 's'}, all listed in codescene.unscored)`, findings, notes, details };
    }
    return { status: findings.length ? 'FAIL' : 'PASS', toolVersion, findings, notes, details };
  },
};

/**
 * The `codescene.unscored` entries that cannot be used, each named, checked before cs runs. The
 * schema can neither see the working tree nor compare entries by path alone.
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {string[]}
 */
function unusableWaivers(ctx) {
  /** @type {string[]} */
  const problems = [];
  const seen = new Set();
  for (const { path } of ctx.config.checks.codescene.unscored) {
    if (seen.has(path)) {
      problems.push(`codescene.unscored lists ${path} more than once`);
      continue;
    }
    seen.add(path);
    const notRegular = notARegularFile(ctx.repoRoot, path);
    if (notRegular) {
      problems.push(`codescene.unscored entry ${path}: ${notRegular}`);
      continue;
    }
    // The same rule that picks the changed files cs scores: any other file is never waived.
    if (!isStackSource(ctx.config, SCORED_STACKS, path)) problems.push(`codescene.unscored entry ${path}: not a .NET or TypeScript source file inside the stack paths`);
  }
  return problems;
}

/**
 * Why a waiver's path is not a regular file in the working tree, or null if it is. Each segment is
 * looked up by its exact name in its parent directory, so a wrong-case spelling that a
 * case-insensitive file system would open is missing, and no link is followed.
 * @param {string} root @param {string} path repo-relative, forward slashes
 * @returns {string | null}
 */
function notARegularFile(root, path) {
  const names = path.split('/');
  let dir = root;
  for (const [i, name] of names.entries()) {
    /** @type {import('node:fs').Dirent | undefined} */
    let entry;
    try {
      entry = readdirSync(dir, { withFileTypes: true }).find((e) => e.name === name);
    } catch {
      // The parent is not a directory, or cannot be read.
    }
    if (!entry) return 'no such file in the working tree';
    const last = i === names.length - 1;
    if (entry.isSymbolicLink()) return `not a regular file (${last ? 'a symbolic link' : `${names.slice(0, i + 1).join('/')} is a symbolic link`})`;
    if (last && entry.isDirectory()) return 'not a regular file (a directory)';
    if (last && !entry.isFile()) return 'not a regular file';
    dir = join(dir, name);
  }
  return null;
}

/**
 * Sorts the files cs returned no score for by `codescene.unscored`. A listed file whose content
 * is the reviewed blob is waived, with a note; a listed file whose blob changed is an error naming
 * both ids, so the entry can be updated after review; an unlisted file stays unscored.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {string[]} noScore the changed files cs returned no score for
 */
function waive(ctx, noScore) {
  const entries = new Map(ctx.config.checks.codescene.unscored.map((w) => [w.path, w]));
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const unlisted = [];
  for (const file of noScore) {
    const entry = entries.get(file);
    if (!entry) {
      unlisted.push(file);
      continue;
    }
    const noScoreFor = `CodeScene returned no score for ${file}`;
    // git's own hashing of the working-tree file, in every mode. The working-tree file is the
    // content checked in every mode only because the runner refuses the rest: commit mode refuses
    // unstaged changes on gated paths, push mode refuses uncommitted ones.
    // core.autocrlf=input makes git normalize CRLF to LF whatever the repo's config, so CRLF and
    // LF checkouts of the same content agree; a file the repo's attributes mark (e.g. -text) is
    // still hashed as they say. core.safecrlf=false keeps that conversion from failing the hash.
    const hashed = git(ctx.repoRoot, ['-c', 'core.autocrlf=input', '-c', 'core.safecrlf=false', 'hash-object', '--', file], { allowFail: true });
    if (!hashed.ok) {
      errors.push(`${noScoreFor}; its blob id cannot be computed: ${tail(hashed.stderr)}`);
      continue;
    }
    const blob = hashed.stdout.trim();
    if (blob === entry.blob) {
      files.push(file);
      notes.push(`${noScoreFor}; waived by codescene.unscored (${entry.reason})`);
    } else {
      errors.push(`${noScoreFor}; listed in codescene.unscored for blob ${entry.blob}, now ${blob}; review the file and update the entry`);
    }
  }
  return { files, notes, errors, unlisted };
}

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
  return Object.keys(ctx.scope.changes).filter((f) => isStackSource(ctx.config, SCORED_STACKS, f));
}
