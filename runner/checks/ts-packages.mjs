import { join } from 'node:path';
import { underPath } from '../glob.mjs';
import { resolveNodeTool } from '../node-tools.mjs';
import { toolStep } from '../tool-step.mjs';

/**
 * @typedef {{ path: string, dir: string, changed: string[], deleted: string[] }} TsPackage
 *   path: repo-relative package folder; dir: absolute; changed: repo-relative changed files in it;
 *   deleted: repo-relative files the scope removes from it
 */

/**
 * Every TypeScript package of the stack, with its changed files.
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {TsPackage[]}
 */
export function tsPackages(ctx) {
  const paths = ctx.config.stacks.typescript?.paths ?? [];
  const files = Object.keys(ctx.scope.changes);
  return paths.map((p) => ({
    path: p,
    dir: join(ctx.repoRoot, p),
    changed: files.filter((f) => underPath(p, f)),
    deleted: ctx.scope.deleted.filter((f) => underPath(p, f)),
  }));
}

/**
 * A package's tool, from its lock file; `tools.<bin>.command` replaces how it starts.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {TsPackage} pkg
 * @param {string} npmName
 * @param {string} bin
 */
export function packageTool(ctx, pkg, npmName, bin) {
  return resolveNodeTool({ repoRoot: ctx.repoRoot, pkgDir: pkg.dir, pkg: npmName, bin, override: ctx.config.tools[bin]?.command });
}

/**
 * Runs `body` for one package through the tool step with the package's tool. Every ERROR the step
 * writes, and every one the check ends with through `step.fail`, starts with `<package>: `,
 * written here once.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {TsPackage} pkg
 * @param {{ label: string, tool: { command: string[] }, toolVersion: string }} which
 *   label: the tool's name in the step's ERRORs
 * @param {(step: import('../tool-step.mjs').ToolStep) => Promise<import('../run.mjs').Outcome>} body
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
export function packageStep(ctx, pkg, { label, tool, toolVersion }, body) {
  return toolStep(ctx, { label, command: tool.command, toolVersion }, (step) => step.within(pkg.path, () => body(step)));
}

/**
 * Runs `perPackage` for every package with a change (a deletion counts: it can break the
 * package); SKIP with the reason when none changed.
 * Tools are resolved for every package first, so an empty scope never hides a missing tool.
 * @template T
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {(pkg: TsPackage) => Promise<T>} resolve
 * @param {(pkg: TsPackage, tool: T) => Promise<import('../run.mjs').Outcome>} perPackage
 * @param {(tools: T[]) => string} version
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
export async function forChangedPackages(ctx, resolve, perPackage, version) {
  const packages = tsPackages(ctx);
  /** @type {T[]} */
  const tools = [];
  for (const pkg of packages) tools.push(await resolve(pkg));
  const toolVersion = version(tools);
  const changed = packages.map((pkg, i) => ({ pkg, tool: tools[i] })).filter(({ pkg }) => pkg.changed.length > 0 || pkg.deleted.length > 0);
  if (changed.length === 0) {
    return { status: 'SKIP', skipReason: `no change under ${packages.map((p) => p.path).join(', ')} in scope`, toolVersion };
  }
  /** @type {import('../run.mjs').Outcome[]} */
  const outcomes = [];
  for (const { pkg, tool } of changed) outcomes.push(await perPackage(pkg, tool));
  return { ...combine(outcomes), toolVersion };
}

/**
 * One outcome from several packages: ERROR beats FAIL beats PASS; SKIP only when all skip.
 * The packages' coverage handoffs are joined.
 * @param {import('../run.mjs').Outcome[]} outcomes
 * @returns {import('../run.mjs').Outcome}
 */
export function combine(outcomes) {
  if (outcomes.length === 1) return outcomes[0];
  const rank = { ERROR: 3, FAIL: 2, PASS: 1, SKIP: 0 };
  const status = outcomes.reduce((s, o) => (rank[o.status] > rank[s] ? o.status : s), /** @type {import('../run.mjs').Status} */ ('SKIP'));
  const errors = outcomes.filter((o) => o.error).map((o) => o.error);
  const skips = outcomes.filter((o) => o.skipReason).map((o) => o.skipReason);
  // Each package hands off its own coverage; the check hands off all of them.
  const coverage = outcomes.flatMap((o) => (Array.isArray(o.coverage) ? o.coverage : []));
  return {
    status,
    findings: outcomes.flatMap((o) => o.findings ?? []),
    ...(errors.length ? { error: errors.join('; ') } : {}),
    ...(status === 'SKIP' ? { skipReason: skips.join('; ') } : {}),
    reportPath: outcomes.find((o) => o.reportPath)?.reportPath,
    details: { packages: outcomes.map((o) => ({ status: o.status, ...o.details })) },
    ...(coverage.length ? { coverage } : {}),
  };
}

/** Repo-relative path of a file named relative to a package. @param {TsPackage} pkg @param {string} file */
export const inRepo = (pkg, file) => (pkg.path === '.' ? file : `${pkg.path}/${file}`).replaceAll('\\', '/').replace(/\/\.\//g, '/');
