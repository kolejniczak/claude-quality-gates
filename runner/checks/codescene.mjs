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
//   Other changed files are scored with `cs review --output-format json <file>`.

import { ToolMissingError, tail } from '../exec.mjs';
import { fileKind } from '../file-kinds.mjs';
import { globMatch } from '../glob.mjs';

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
      const skip = noLicence(String(e instanceof Error ? e.message : e));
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
        status = JSON.parse(auth.stdout).status;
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
      results = JSON.parse(delta.stdout).results;
      if (!Array.isArray(results)) throw new Error('no results list');
    } catch (e) {
      return { status: 'ERROR', toolVersion, error: `cs delta output cannot be read (${e instanceof Error ? e.message : e}): ${tail(delta.stdout)}` };
    }

    /** @type {Record<string, number | null>} */
    const scores = {};
    /** @type {import('../run.mjs').Finding[]} */
    const findings = [];
    const listed = new Map(results.map((/** @type {any} */ r) => [String(r.name).replaceAll('\\', '/'), r]));
    for (const file of files) {
      const r = listed.get(file);
      let score;
      let old;
      let categories = [];
      if (r) {
        score = r['new-score'] ?? null;
        old = r['old-score'];
        categories = (r.findings ?? []).map((/** @type {any} */ f) => f.category).filter(Boolean);
      } else {
        const review = await cs(['review', '--output-format', 'json', file]);
        const reviewSkip = noLicence(review.stderr, toolVersion);
        if (reviewSkip) return reviewSkip;
        if (review.exitCode !== 0) return { status: 'ERROR', toolVersion, error: `cs review ${file} exited ${review.exitCode}: ${tail(review.stderr || review.stdout)}` };
        try {
          score = JSON.parse(review.stdout)[0]?.score ?? null;
        } catch {
          return { status: 'ERROR', toolVersion, error: `cs review ${file} output cannot be read: ${tail(review.stdout)}` };
        }
      }
      // A changed source file without a score was not checked: that is no pass.
      if (typeof score !== 'number') return { status: 'ERROR', toolVersion, error: `cs gave no Code Health score for ${file}` };
      scores[file] = score;
      if (score < target) {
        findings.push({
          file,
          message: `Code Health ${score} < ${target}${old !== undefined ? ` (was ${old})` : ''}${categories.length ? `: ${categories.join(', ')}` : ''}`,
        });
      }
    }
    return { status: findings.length ? 'FAIL' : 'PASS', toolVersion, findings, details: { target, scores } };
  },
};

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
  const stacks = /** @type {const} */ (['dotnet', 'typescript']);
  return Object.keys(ctx.scope.changes).filter((f) =>
    stacks.some((s) => ctx.config.stacks[s]?.paths.some((p) => p === '.' || globMatch(p, f)) && fileKind(s, f) === 'source'),
  );
}
