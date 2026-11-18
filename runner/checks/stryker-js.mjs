import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { tail, errorMessage } from '../exec.mjs';
import { underPath } from '../glob.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { auditFiles, targetLabel, trackedFiles } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation } from '../mutation/report.mjs';
import { relativeTo } from './crap.mjs';
import { combine, inRepo, packageTool, tsPackages } from './ts-packages.mjs';

// StrykerJS exits 1 both when the score is below thresholds.break and on its own errors, so a
// 1 without a survivor is ERROR.
const BREAK = 1;

/** @type {import('../run.mjs').Check} */
export const strykerJs = {
  name: 'stryker-js',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    const packages = tsPackages(ctx);
    // Resolve the tools first: an empty scope must not hide a missing Stryker.
    const tools = [];
    for (const pkg of packages) {
      const core = await packageTool(ctx, pkg, '@stryker-mutator/core', 'stryker');
      const runner = lockedPackage(ctx.repoRoot, pkg.dir, '@stryker-mutator/vitest-runner');
      if (runner.version !== core.version) {
        throw new NodeToolError(`${pkg.path}: @stryker-mutator/vitest-runner ${runner.version} does not match @stryker-mutator/core ${core.version}`);
      }
      tools.push(core);
    }
    const toolVersion = [...new Set(tools.map((t) => `@stryker-mutator/core ${t.version}, @stryker-mutator/vitest-runner ${t.version}`))].join('; ');

    const target = ctx.mutateTarget;
    const tracked = trackedFiles(ctx.repoRoot);
    /** @type {import('../run.mjs').Outcome[]} */
    const outcomes = [];
    for (const [i, pkg] of packages.entries()) {
      const plan = planMutation({
        stack: 'typescript',
        stackPaths: [pkg.path],
        criticalPaths: ctx.config.criticalPaths,
        tracked,
        changed: Object.keys(ctx.scope.changes),
        target,
      });
      if (plan.files.length === 0) continue;
      outcomes.push(await runPackage(ctx, pkg, tools[i].command, plan));
    }
    if (outcomes.length === 0) {
      return {
        status: 'SKIP',
        toolVersion,
        skipReason: target.kind === 'scope' ? 'no critical-path source file changed in the TypeScript stack' : `${targetLabel(target)} holds no TypeScript source file`,
      };
    }
    const outcome = combine(outcomes);
    const details = outcomes.length === 1 ? outcomes[0].details : outcome.details;
    return { ...outcome, toolVersion, details: { target: targetLabel(target), ...details } };
  },
};

/**
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string[]} command
 * @param {{ files: string[], widened: string | null }} plan
 * @returns {Promise<import('../run.mjs').Outcome>}
 */
async function runPackage(ctx, pkg, command, plan) {
  const dir = join(ctx.outDir, pkg.path.replaceAll('/', '_'));
  mkdirSync(dir, { recursive: true });
  const reportFile = join(dir, 'mutation-report.json');
  const configFile = join(dir, 'stryker.config.json');
  const policy = ctx.config.checks['stryker-js'];
  // sandbox "repo": StrykerJS copies the repository instead of the package, so tests may import
  // files outside it (shared contracts). It runs from the repo root, loads the Vitest runner from
  // the package and leaves the other stacks out of the copy, except a stack path at or above the
  // package, which would take the package with it.
  const repoSandbox = policy.sandbox === 'repo';
  const cwd = repoSandbox ? ctx.repoRoot : pkg.dir;
  const fromCwd = (/** @type {string} */ f) => relative(cwd, join(ctx.repoRoot, f)).replaceAll('\\', '/');
  const others = Object.entries(ctx.config.stacks)
    .filter(([name]) => name !== 'typescript')
    .flatMap(([, stack]) => stack?.paths ?? [])
    .filter((path) => !underPath(path, pkg.path));
  // The runner writes the config, so the thresholds cannot be weakened by the repo.
  const config = {
    testRunner: 'vitest',
    ...(repoSandbox
      ? {
          plugins: [runnerEntry(ctx.repoRoot, pkg.dir)],
          ignorePatterns: [...others, ctx.config.outputDir].map(ignoreLine).concat('**/bin', '**/obj'),
        }
      : {}),
    ...(policy.vitestConfig || repoSandbox ? { vitest: { configFile: fromCwd(`${pkg.path}/${policy.vitestConfig ?? 'vitest.config.ts'}`) } } : {}),
    mutate: plan.files.map(fromCwd),
    // By default StrykerJS adds `// @ts-nocheck` to the sandbox copies of test and source files
    // and removes their other `// @ts-…` directives. That moves lines, which breaks tests that
    // read a copied file by position (a source next to its recorded coverage, say).
    disableTypeChecks: false,
    thresholds: { high: 100, low: 100, break: 100 },
    reporters: ['json', 'html', 'clear-text'],
    jsonReporter: { fileName: reportFile },
    htmlReporter: { fileName: join(dir, 'mutation-report.html') },
    tempDirName: repoSandbox ? fromCwd(ctx.rel(join(dir, 'stryker-tmp'))) : join(dir, 'stryker-tmp'),
    cleanTempDir: true,
  };
  writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const run = await ctx.exec(command, ['run', configFile], { cwd });
  const base = { reportPath: ctx.rel(reportFile) };
  if (run.exitCode !== 0 && run.exitCode !== BREAK) {
    return { ...base, status: 'ERROR', error: `${pkg.path}: StrykerJS exited ${run.exitCode}: ${tail(run.stdout + run.stderr)}` };
  }
  let report;
  try {
    report = parseJson(readFileSync(reportFile, 'utf8'));
  } catch (e) {
    // With nothing to mutate, StrykerJS still starts its dry run, finds no related test and stops
    // without a report. Its instrumenter has already said there are no mutants: the spec's SKIP.
    const instrumented = /Instrumented (\d+) source file\(s\) with 0 mutant\(s\)/.exec(run.stdout + run.stderr);
    if (instrumented) {
      const n = plan.files.length;
      if (Number(instrumented[1]) !== n) {
        return { status: 'ERROR', error: `${pkg.path}: StrykerJS instrumented ${instrumented[1]} of ${n} planned files: the mutate selection missed some` };
      }
      const audit = auditFiles(ctx, 'typescript', plan.files);
      const details = {
        package: pkg.path,
        files: plan.files,
        newSuppressions: audit.suppressions.filter((s) => s.isNew).map((s) => `${s.file}:${s.line} ${s.mutators.join(',')}: ${s.reason}`),
      };
      if (audit.problems.length > 0) {
        return { status: 'FAIL', findings: audit.problems.map((p) => ({ file: p.file, line: p.line, message: p.message })), details };
      }
      return { status: 'SKIP', skipReason: `${n} file${n === 1 ? '' : 's'} in scope, but StrykerJS instrumented 0 mutants (0 evaluated)`, details };
    }
    return { ...base, status: 'ERROR', error: `${pkg.path}: StrykerJS report cannot be read (exit ${run.exitCode}): ${errorMessage(e)}. ${tail(run.stdout + run.stderr)}` };
  }
  const outcome = evaluateMutation({
    tool: 'StrykerJS',
    report,
    requested: plan.files,
    toRepo: (key) => (isAbsolute(key) ? (relativeTo(ctx.repoRoot, key) ?? key) : repoSandbox ? key.replaceAll('\\', '/') : inRepo(pkg, key)),
    exitCode: run.exitCode,
    breakExit: BREAK,
    audit: auditFiles(ctx, 'typescript', plan.files),
  });
  return { ...base, ...outcome, details: { package: pkg.path, widened: plan.widened, ...outcome.details } };
}

/**
 * An ignorePatterns line (.gitignore syntax) for exactly one literal repo-relative path. Unanchored,
 * a name without a "/" would match at any depth, so it is anchored at the repo root. StrykerJS
 * matches the lines with minimatch, so every character with a meaning there (classes, braces,
 * extglobs, negation, comments) is escaped; `*`, `?` and `\` cannot occur in a literal path.
 * StrykerJS ignores case, so a root folder that differs only in case is left out too.
 * @param {string} path
 */
function ignoreLine(path) {
  return `/${path.replace(/[[\]{}()!+@#]/g, '\\$&')}`;
}

/**
 * Absolute path of the package's @stryker-mutator/vitest-runner entry module, for `plugins`
 * when StrykerJS runs from the repo root (where it would not find the package's node_modules).
 * @param {string} repoRoot @param {string} pkgDir
 */
function runnerEntry(repoRoot, pkgDir) {
  const locked = lockedPackage(repoRoot, pkgDir, '@stryker-mutator/vitest-runner');
  /** @type {unknown} package.json as installed */
  const manifest = locked.manifest;
  const exports = isObject(manifest) ? manifest.exports : undefined;
  const { dir } = locked;
  let entry;
  if (exports !== undefined) {
    // With exports, Node resolves only what they name; do not guess past them.
    const dot = isObject(exports) ? exports['.'] : exports;
    entry = asString(dot) ?? (isObject(dot) ? (asString(dot.import) ?? asString(dot.default)) : undefined);
    if (!entry) throw new NodeToolError(`@stryker-mutator/vitest-runner's package.json has no import or default entry for "." in exports (${join(dir, 'package.json')})`);
  } else {
    entry = (isObject(manifest) ? asString(manifest.main) : undefined) ?? 'index.js';
  }
  const path = join(dir, entry);
  if (!existsSync(path)) throw new NodeToolError(`@stryker-mutator/vitest-runner's entry ${entry} does not exist in ${dir}. Run: npm ci`);
  return path.split(sep).join('/');
}
