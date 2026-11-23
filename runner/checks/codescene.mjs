// CodeScene Code Health of the changed files (`cs delta`), target 10.0 by default. Optional:
// SKIP with a one-line notice when cs is missing, not logged in, or has no valid licence. Any
// other cs error is ERROR.
//
// How cs reports these (no official docs; from CodeScene's own MCP server, which wraps cs):
// - An invalid or expired licence or token: exit non-zero, stderr `License check failed: [401|403] …`.
//   The same prefix without a status code (`could not reach`, SSL errors) is a network problem,
//   so it stays ERROR.
// - `cs auth status --output-format json`: `status` is `signed_in` or `signed_out`; cs 1.0.58
//   signed out (no OAuth login, no token) exits 1 and prints nothing, which is not logged in too.
//   CS_ACCESS_TOKEN also counts as a login. Seen on 2026-11-23: an invalid token is still
//   `signed_in` there, and fails at delta or review with `License check failed: [401] …`.
// - `cs delta --output-format json --include-metadata [<base> | --staged]` lists files with
//   findings or a score change: `{ metadata, results: [{ name, old-score?, new-score?, findings }] }`.
//   Other changed files, and a listed file without a `new-score` key, are scored with
//   `cs review --output-format json ./<file>`, which prints `{ score, review }` (cs reads `--` as
//   "read stdin", so `./` is what keeps a file named -… from being a flag). cs review reads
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
import { decodeOrThrow, listOf, nullable, number, optional, shape, string, unknown } from '../decode.mjs';
import { isObject, parseJson } from '../json.mjs';
import { toolStep } from '../tool-step.mjs';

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
    return withCs(ctx, (tool) => toolStep(ctx, tool, (step) => measure(ctx, csCli(step))));
  },
};

/**
 * The Code Health of the changed files, measured with cs. A step that ends the check (no licence,
 * not logged in, a cs run that fails) ends it from inside.
 * @param {import('../run.mjs').CheckContext} ctx @param {Cs} cs
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function measure(ctx, cs) {
  await checkAuth(cs);
  const { files, against } = whatToScore(ctx, cs.step);
  const results = await runDelta(cs, against);
  const { target } = ctx.config.checks.codescene;
  const tally = await scoreFiles(cs, files, results, target);
  return verdict(files.length, { target, tally, waived: waiveUnscored(ctx, tally) });
}

/**
 * cs, as the check runs it: every run through the tool step, with cs's own version check off.
 * @typedef {{ step: import('../tool-step.mjs').ToolStep, exec: (args: string[]) => Promise<import('../exec.mjs').ToolRun> }} Cs
 */

/**
 * `runWith` run with cs resolved, or the SKIP when cs is missing or its version run says it has
 * no licence. Either SKIP comes before cs is known, so it has no toolVersion.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {(tool: import('../tool-step.mjs').ResolvedTool) => Promise<import('../run.mjs').Outcome>} runWith
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function withCs(ctx, runWith) {
  /** @type {{ command: string[], version: string }} */
  let tool;
  try {
    tool = await ctx.tool('cs');
  } catch (e) {
    return { status: 'SKIP', skipReason: unresolvable(e) };
  }
  return runWith({ label: 'cs', command: tool.command, toolVersion: `cs ${tool.version}` });
}

/** Why cs cannot measure, when resolving it failed for want of cs or of a licence; anything else is thrown. @param {unknown} e */
function unresolvable(e) {
  if (e instanceof ToolMissingError) return `cs (CodeScene CLI) is not installed; ${NOT_CHECKED}`;
  const licence = noLicence(errorMessage(e));
  if (licence) return licence;
  throw e;
}

/** @param {import('../tool-step.mjs').ToolStep} step @returns {Cs} */
function csCli(step) {
  const env = { ...process.env, CS_DISABLE_VERSION_CHECK: '1' };
  return { step, exec: (args) => step.exec(args, { env }) };
}

/**
 * Ends the check unless cs may score: CS_ACCESS_TOKEN is set, or `cs auth status` says signed
 * in. Otherwise the SKIP (no licence, not logged in) or the ERROR.
 * @param {Cs} cs
 */
async function checkAuth(cs) {
  if (process.env.CS_ACCESS_TOKEN) return;
  const auth = await cs.exec(['auth', 'status', '--output-format', 'json']);
  if (signedOutSilently(auth)) notLoggedIn(cs.step);
  const status = authStatus(cs.step, mustSucceed(cs, auth, 'cs auth status'));
  if (status !== 'signed_in') notLoggedIn(cs.step);
}

/** @param {import('../tool-step.mjs').ToolStep} step */
const notLoggedIn = (step) => step.skip(`cs is not logged in (cs auth login, or CS_ACCESS_TOKEN); ${NOT_CHECKED}`);

/**
 * How cs 1.0.58 answers `cs auth status --output-format json` when signed out: exit 1, nothing printed.
 * @param {import('../exec.mjs').ToolRun} run
 */
const signedOutSilently = (run) => run.exitCode === 1 && !run.stdout.trim() && !run.stderr.trim();

/**
 * The `status` in `cs auth status` output; output that is not a JSON object ends the check.
 * @param {import('../tool-step.mjs').ToolStep} step @param {import('../exec.mjs').ToolRun} auth
 */
function authStatus(step, auth) {
  const out = parsedOrUndefined(auth.stdout);
  return isObject(out) ? out.status : step.fail(`cs auth status output cannot be read: ${step.quote(auth)}`);
}

/** The JSON in `text`, or undefined when it is not JSON. @param {string} text */
function parsedOrUndefined(text) {
  try {
    return parseJson(text);
  } catch {
    return undefined;
  }
}

/**
 * The changed files cs scores, and what cs delta compares them with. With none, the check ends
 * with SKIP; when the scope has no base commit, with ERROR.
 * @param {import('../run.mjs').CheckContext} ctx @param {import('../tool-step.mjs').ToolStep} step
 * @returns {{ files: string[], against: string[] }}
 */
function whatToScore(ctx, step) {
  const files = changedSource(ctx);
  if (files.length === 0) step.skip('no changed .NET or TypeScript source file in scope');
  const against = deltaAgainst(ctx.scope);
  return against ? { files, against } : step.fail('cs delta needs a base commit; this scope has none (whole history)');
}

/** The staged changes at commit, else the scope's base commit; null without one. @param {import('../scope.mjs').Scope} scope */
function deltaAgainst(scope) {
  if (scope.mode === 'commit') return ['--staged'];
  return scope.commits?.base ? [scope.commits.base] : null;
}

/**
 * The files `cs delta` lists; output that cannot be read ends the check.
 * @param {Cs} cs @param {string[]} against
 * @returns {Promise<DeltaResult[]>}
 */
async function runDelta(cs, against) {
  const delta = await mustRun(cs, ['delta', '--output-format', 'json', '--include-metadata', ...against], 'cs delta');
  try {
    return readDelta(delta.stdout);
  } catch (e) {
    return cs.step.fail(`cs delta output cannot be read (${errorMessage(e)}): ${cs.step.quote(delta)}`);
  }
}

/**
 * What scoring the changed files found. A file cs review fails on is collected as an error, and
 * the next file is still scored. A cs review that could not run (a timeout, or cs failing to
 * start) would most likely fail the same way for every file, each at the full timeout: review
 * stops there (`reviewStopped`), and the files it would have scored are named (`notReviewed`).
 * Files delta scored are still read.
 * @typedef {{
 *   scores: Record<string, number>, findings: import('../run.mjs').Finding[], noScore: string[],
 *   errors: string[], notReviewed: string[], reviewStopped: boolean,
 * }} Tally
 */

/**
 * One file's score: from delta or cs review (a missing or null score: cs gave none), a review
 * error (`stop` when cs review could not run at all), or not reviewed after such an error.
 * @typedef {{ score: number | null | undefined, old?: number | null, categories: string[] } | { error: string, stop?: boolean } | { notReviewed: true }} FileScore
 */

/**
 * Scores each changed file. A licence failure in cs review ends the check with SKIP.
 * @param {Cs} cs @param {string[]} files @param {DeltaResult[]} results @param {number} target
 * @returns {Promise<Tally>}
 */
async function scoreFiles(cs, files, results, target) {
  /** @type {Tally} */
  const tally = { scores: {}, findings: [], noScore: [], errors: [], notReviewed: [], reviewStopped: false };
  const listed = new Map(results.map((r) => [r.name.replaceAll('\\', '/'), r]));
  for (const file of files) {
    record(tally, file, await scoreFile(cs, file, listed.get(file), tally.reviewStopped), target);
  }
  return tally;
}

/**
 * @param {Cs} cs @param {string} file @param {DeltaResult | undefined} listed @param {boolean} reviewStopped
 * @returns {Promise<FileScore>}
 */
async function scoreFile(cs, file, listed, reviewStopped) {
  // A result without a `new-score` key is scored as if delta had not listed the file.
  if (listed && Object.hasOwn(listed, 'new-score')) return deltaScore(listed);
  if (reviewStopped) return { notReviewed: true };
  return reviewFile(cs, file);
}

/** @param {DeltaResult} r @returns {FileScore} */
function deltaScore(r) {
  return { score: r['new-score'], old: r['old-score'], categories: (r.findings ?? []).flatMap((f) => (f.category ? [f.category] : [])) };
}

/**
 * `cs review` of one file. A licence failure ends the check with SKIP.
 * @param {Cs} cs @param {string} file
 * @returns {Promise<FileScore>}
 */
async function reviewFile(cs, file) {
  /** @type {import('../exec.mjs').ToolRun} */
  let review;
  try {
    review = await cs.exec(['review', '--output-format', 'json', `./${file}`]);
  } catch (e) {
    if (!couldNotRun(e)) throw e;
    return { error: `cs review ${file} could not run (${errorMessage(e)})`, stop: true };
  }
  skipWithoutLicence(cs.step, review);
  const exited = exitError(cs.step, review, `cs review ${file}`);
  if (exited) return { error: exited };
  try {
    return { score: reviewScore(review.stdout), categories: [] };
  } catch (e) {
    return { error: `cs review ${file} output cannot be read (${errorMessage(e)}): ${cs.step.quote(review)}` };
  }
}

/** Only a timeout or a failure to start (a Node system error, with a `code`); anything else is a bug. @param {unknown} e */
const couldNotRun = (e) => e instanceof TimeoutError || isSystemError(e);

/** @param {unknown} e */
const isSystemError = (e) => e instanceof Error && 'code' in e;

/** Adds one file's score to the tally. @param {Tally} tally @param {string} file @param {FileScore} s @param {number} target */
function record(tally, file, s, target) {
  if ('notReviewed' in s) tally.notReviewed.push(file);
  else if ('error' in s) recordError(tally, s);
  else if (typeof s.score === 'number') recordScore(tally, file, s.score, { target, ...s });
  // A changed source file without a score was not checked: that is no pass, unless waived.
  else tally.noScore.push(file);
}

/** @param {Tally} tally @param {{ error: string, stop?: boolean }} s */
function recordError(tally, { error, stop }) {
  tally.errors.push(error);
  tally.reviewStopped ||= stop === true;
}

/**
 * @param {Tally} tally @param {string} file @param {number} score
 * @param {{ target: number, old?: number | null, categories: string[] }} against
 */
function recordScore(tally, file, score, against) {
  tally.scores[file] = score;
  if (score < against.target) tally.findings.push({ file, message: belowTarget(score, against) });
}

/** @param {number} score @param {{ target: number, old?: number | null, categories: string[] }} s */
function belowTarget(score, { target, old, categories }) {
  const was = typeof old === 'number' ? ` (was ${old})` : '';
  return `Code Health ${score} < ${target}${was}${categories.length ? `: ${categories.join(', ')}` : ''}`;
}

/**
 * The files without a score sorted by `codescene.unscored`, with a note for each listed file that
 * now gets a score: it is scored as any other, and its entry can go. A listed file outside this
 * run's change scope is not judged here.
 * @param {import('../run.mjs').CheckContext} ctx @param {Tally} tally
 */
function waiveUnscored(ctx, tally) {
  const waived = waive(ctx, tally.noScore);
  const stale = ctx.config.checks.codescene.unscored
    .filter(({ path }) => Object.hasOwn(tally.scores, path))
    .map(({ path }) => `codescene.unscored entry ${path} is no longer needed: CodeScene now scores it ${tally.scores[path]}`);
  return { ...waived, notes: [...waived.notes, ...stale] };
}

/**
 * ERROR if any file is unscored and not waived, failed review or was not reviewed; then SKIP if
 * every file was waived; then FAIL if any is below target; then PASS. The findings and notes stay
 * in the result on ERROR.
 * @param {number} fileCount
 * @param {{ target: number, tally: Tally, waived: ReturnType<typeof waiveUnscored> }} run
 * @returns {import('../run.mjs').Outcome}
 */
function verdict(fileCount, { target, tally, waived }) {
  const { findings } = tally;
  const { notes } = waived;
  const details = { target, scores: tally.scores, unscored: waived.files };
  const errors = runErrors(tally, waived);
  if (errors.length) return { status: 'ERROR', error: errors.join('; '), findings, notes, details };
  // Every file waived: nothing was measured, so a PASS would claim a measurement that never happened.
  if (waived.files.length === fileCount) {
    return { status: 'SKIP', skipReason: `CodeScene returned no scores (${fileCount} file${fileCount === 1 ? '' : 's'}, all listed in codescene.unscored)`, findings, notes, details };
  }
  return { status: findings.length ? 'FAIL' : 'PASS', findings, notes, details };
}

/** Every error of the run, in order. @param {Tally} tally @param {ReturnType<typeof waive>} waived */
function runErrors(tally, waived) {
  /** @param {string} message @param {string[]} files */
  const naming = (message, files) => (files.length ? [`${message}${files.join(', ')}`] : []);
  return [...tally.errors, ...naming('cs review stopped; not scored: ', tally.notReviewed), ...waived.errors, ...naming('cs gave no Code Health score for ', waived.unlisted)];
}

/**
 * A cs run that must succeed: one whose stderr reports no licence ends the check with SKIP, one
 * that exits non-zero with ERROR.
 * @param {Cs} cs @param {string[]} args @param {string} label
 */
async function mustRun(cs, args, label) {
  return mustSucceed(cs, await cs.exec(args), label);
}

/**
 * A finished cs run that must have succeeded, as mustRun judges it.
 * @param {Cs} cs @param {import('../exec.mjs').ToolRun} run @param {string} label
 */
function mustSucceed(cs, run, label) {
  skipWithoutLicence(cs.step, run);
  const exited = exitError(cs.step, run, label);
  return exited ? cs.step.fail(exited) : run;
}

/** Ends the check with SKIP when the run's stderr reports no licence. @param {import('../tool-step.mjs').ToolStep} step @param {import('../exec.mjs').ToolRun} run */
function skipWithoutLicence(step, run) {
  const licence = noLicence(run.stderr);
  if (licence) step.skip(licence);
}

/**
 * The error for a cs run that exited non-zero, or null.
 * @param {import('../tool-step.mjs').ToolStep} step @param {import('../exec.mjs').ToolRun} run @param {string} label
 */
function exitError(step, run, label) {
  return run.exitCode === 0 ? null : `${label} exited ${run.exitCode}: ${step.quote(run)}`;
}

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

const optionalScore = optional(nullable(number));

/** A file in `cs delta` output: the part the check reads. */
const deltaResult = shape({
  name: string,
  'new-score': optionalScore,
  'old-score': optionalScore,
  findings: optional(listOf(shape({ category: optional(string) }))),
});

/** @typedef {import('../decode.mjs').Infer<typeof deltaResult>} DeltaResult */

/** `cs delta` output: the results list and each file's name, scores and finding categories. */
const deltaOutput = shape({ results: listOf(deltaResult) });

/**
 * `cs delta` output, checked.
 * @param {string} text
 * @returns {DeltaResult[]}
 */
const readDelta = (text) => decodeOrThrow(deltaOutput, parseJson(text)).results;

const reviewOutput = shape({ score: nullable(number), review: listOf(unknown) });

/**
 * The score in `cs review` output (`{ score, review }`, as cs 1.0.58 prints it), checked. A null
 * score means cs returned no score, cause unknown: cs 1.0.58 prints `{"score":null,"review":[]}`
 * alike for a file of constants, an empty file and a file that does not parse.
 * @param {string} text
 * @returns {number | null}
 */
const reviewScore = (text) => decodeOrThrow(reviewOutput, parseJson(text)).score;

/**
 * The skip reason for an invalid or expired licence, when cs output says so; otherwise null.
 * @param {string} output
 */
function noLicence(output) {
  const licence = LICENCE.exec(output);
  return licence ? `cs has no valid licence (${licence[0].trim()}); ${NOT_CHECKED}` : null;
}

/** Changed .NET and TypeScript source files. @param {import('../run.mjs').CheckContext} ctx */
function changedSource(ctx) {
  return Object.keys(ctx.scope.changes).filter((f) => isStackSource(ctx.config, SCORED_STACKS, f));
}
