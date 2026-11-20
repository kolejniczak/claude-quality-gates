import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { tail, errorMessage } from '../exec.mjs';
import { underPath } from '../glob.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { trackedFiles } from '../git.mjs';
import { auditFiles, targetLabel } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation } from '../mutation/report.mjs';
import { relativeTo } from './crap.mjs';
import { combine, inRepo, packageTool, tsPackages } from './ts-packages.mjs';

// StrykerJS exits 1 both when the score is below thresholds.break and on its own errors, so a
// 1 without a survivor is ERROR.
const BREAK = 1;

/** The JSON report StrykerJS writes into a package's output folder. @param {string} dir */
const reportFileIn = (dir) => join(dir, 'mutation-report.json');

/** @typedef {import('../run.mjs').CheckContext} CheckContext */
/** @typedef {import('../run.mjs').Outcome} Outcome */
/** @typedef {import('./ts-packages.mjs').TsPackage} TsPackage */
/** @typedef {{ files: string[], widened: string | null }} Plan */
/**
 * Where StrykerJS runs for a package: from the package, or from the repo root with sandbox "repo".
 * @typedef {{ repoSandbox: boolean, cwd: string, fromCwd: (file: string) => string }} Layout
 */
/**
 * One package's StrykerJS run: what it mutates, where it runs, and its output folder.
 * @typedef {{ ctx: CheckContext, pkg: TsPackage, plan: Plan, layout: Layout, dir: string }} PackageRun
 */

/** @type {import('../run.mjs').Check} */
export const strykerJs = {
  name: 'stryker-js',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    const packages = tsPackages(ctx);
    // Resolve the tools first: an empty scope must not hide a missing Stryker.
    const tools = [];
    for (const pkg of packages) tools.push(await strykerTool(ctx, pkg));
    const toolVersion = [...new Set(tools.map((t) => `@stryker-mutator/core ${t.version}, @stryker-mutator/vitest-runner ${t.version}`))].join('; ');

    const target = ctx.mutateTarget;
    const outcomes = await runPlanned(ctx, packages, tools);
    if (outcomes.length === 0) return { status: 'SKIP', toolVersion, skipReason: nothingPlanned(target) };
    // One outcome combines to itself, so its details are the package's own.
    const outcome = combine(outcomes);
    return { ...outcome, toolVersion, details: { target: targetLabel(target), ...outcome.details } };
  },
};

/**
 * The package's StrykerJS core, after checking that its Vitest runner is the same version.
 * @param {CheckContext} ctx @param {TsPackage} pkg
 */
async function strykerTool(ctx, pkg) {
  const core = await packageTool(ctx, pkg, '@stryker-mutator/core', 'stryker');
  const runner = lockedPackage(ctx.repoRoot, pkg.dir, '@stryker-mutator/vitest-runner');
  if (runner.version !== core.version) {
    throw new NodeToolError(`${pkg.path}: @stryker-mutator/vitest-runner ${runner.version} does not match @stryker-mutator/core ${core.version}`);
  }
  return core;
}

/**
 * Runs StrykerJS for every package with a file to mutate, in package order.
 * @param {CheckContext} ctx @param {TsPackage[]} packages @param {{ command: string[] }[]} tools
 * @returns {Promise<Outcome[]>}
 */
async function runPlanned(ctx, packages, tools) {
  const tracked = trackedFiles(ctx.repoRoot);
  const outcomes = [];
  for (const [i, pkg] of packages.entries()) {
    const plan = planMutation({
      stack: 'typescript',
      stackPaths: [pkg.path],
      criticalPaths: ctx.config.criticalPaths,
      tracked,
      changed: Object.keys(ctx.scope.changes),
      target: ctx.mutateTarget,
    });
    if (plan.files.length > 0) outcomes.push(await runPackage(ctx, pkg, tools[i].command, plan));
  }
  return outcomes;
}

/** @param {CheckContext['mutateTarget']} target */
function nothingPlanned(target) {
  return target.kind === 'scope' ? 'no critical-path source file changed in the TypeScript stack' : `${targetLabel(target)} holds no TypeScript source file`;
}

/**
 * @param {CheckContext} ctx
 * @param {TsPackage} pkg
 * @param {string[]} command
 * @param {Plan} plan
 * @returns {Promise<Outcome>}
 */
async function runPackage(ctx, pkg, command, plan) {
  const dir = join(ctx.outDir, pkg.path.replaceAll('/', '_'));
  mkdirSync(dir, { recursive: true });
  const reportFile = reportFileIn(dir);
  const configFile = join(dir, 'stryker.config.json');
  const layout = layoutFor(ctx, pkg);
  /** @type {PackageRun} */
  const job = { ctx, pkg, plan, layout, dir };
  writeFileSync(configFile, `${JSON.stringify(strykerConfig(job), null, 2)}\n`);
  const run = await ctx.exec(command, ['run', configFile], { cwd: layout.cwd });
  const base = { reportPath: ctx.rel(reportFile) };
  if (run.exitCode !== 0 && run.exitCode !== BREAK) {
    return { ...base, status: 'ERROR', error: `${pkg.path}: StrykerJS exited ${run.exitCode}: ${tail(run.stdout + run.stderr)}` };
  }
  const read = readReport(reportFile);
  if ('error' in read) return withoutReport(job, run, read.error);
  const outcome = evaluateMutation({
    tool: 'StrykerJS',
    report: read.report,
    requested: plan.files,
    toRepo: reportKeyToRepo(ctx, pkg, layout.repoSandbox),
    exitCode: run.exitCode,
    breakExit: BREAK,
    audit: auditFiles(ctx, 'typescript', plan.files),
  });
  return { ...base, ...outcome, details: { package: pkg.path, widened: plan.widened, ...outcome.details } };
}

/**
 * sandbox "repo": StrykerJS copies the repository instead of the package, so tests may import
 * files outside it (shared contracts). It runs from the repo root, loads the Vitest runner from
 * the package and leaves the other stacks out of the copy, except a stack path at or above the
 * package, which would take the package with it.
 * @param {CheckContext} ctx @param {TsPackage} pkg
 * @returns {Layout}
 */
function layoutFor(ctx, pkg) {
  const repoSandbox = ctx.config.checks['stryker-js'].sandbox === 'repo';
  const cwd = repoSandbox ? ctx.repoRoot : pkg.dir;
  return { repoSandbox, cwd, fromCwd: (f) => relative(cwd, join(ctx.repoRoot, f)).replaceAll('\\', '/') };
}

/**
 * The StrykerJS config. The runner writes it, so the thresholds cannot be weakened by the repo.
 * @param {PackageRun} job
 */
function strykerConfig(job) {
  const { ctx, pkg, plan, dir } = job;
  const { repoSandbox, fromCwd } = job.layout;
  const tempDir = join(dir, 'stryker-tmp');
  return {
    testRunner: 'vitest',
    ...(repoSandbox ? sandboxOptions(ctx, pkg) : {}),
    ...vitestOption(job),
    mutate: plan.files.map(fromCwd),
    // By default StrykerJS adds `// @ts-nocheck` to the sandbox copies of test and source files
    // and removes their other `// @ts-…` directives. That moves lines, which breaks tests that
    // read a copied file by position (a source next to its recorded coverage, say).
    disableTypeChecks: false,
    thresholds: { high: 100, low: 100, break: 100 },
    reporters: ['json', 'html', 'clear-text'],
    jsonReporter: { fileName: reportFileIn(dir) },
    htmlReporter: { fileName: join(dir, 'mutation-report.html') },
    tempDirName: repoSandbox ? fromCwd(ctx.rel(tempDir)) : tempDir,
    cleanTempDir: true,
  };
}

/**
 * The config entries a sandbox "repo" run adds: the package's Vitest runner, and the other
 * stacks and the gate's output left out of the copy.
 * @param {CheckContext} ctx @param {TsPackage} pkg
 */
function sandboxOptions(ctx, pkg) {
  const others = Object.entries(ctx.config.stacks)
    .filter(([name]) => name !== 'typescript')
    .flatMap(([, stack]) => stack?.paths ?? [])
    .filter((path) => !underPath(path, pkg.path));
  return {
    plugins: [runnerEntry(ctx.repoRoot, pkg.dir)],
    ignorePatterns: [...others, ctx.config.outputDir].map(ignoreLine).concat('**/bin', '**/obj'),
  };
}

/**
 * The `vitest` config entry: named when the policy names a Vitest config, or when StrykerJS runs
 * from the repo root, where it would not find the package's.
 * @param {PackageRun} job
 */
function vitestOption({ ctx, pkg, layout }) {
  const { vitestConfig } = ctx.config.checks['stryker-js'];
  if (!vitestConfig && !layout.repoSandbox) return {};
  return { vitest: { configFile: layout.fromCwd(`${pkg.path}/${vitestConfig ?? 'vitest.config.ts'}`) } };
}

/**
 * @param {string} file
 * @returns {{ report: unknown } | { error: unknown }}
 */
function readReport(file) {
  try {
    return { report: parseJson(readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: e };
  }
}

/**
 * With nothing to mutate, StrykerJS still starts its dry run, finds no related test and stops
 * without a report. Its instrumenter has already said there are no mutants: the spec's SKIP.
 * Without that line the missing report is ERROR.
 * @param {PackageRun} job @param {import('../exec.mjs').ToolRun} run @param {unknown} readError
 * @returns {Outcome}
 */
function withoutReport(job, run, readError) {
  const output = run.stdout + run.stderr;
  const instrumented = /Instrumented (\d+) source file\(s\) with 0 mutant\(s\)/.exec(output);
  if (!instrumented) {
    return { reportPath: job.ctx.rel(reportFileIn(job.dir)), status: 'ERROR', error: `${job.pkg.path}: StrykerJS report cannot be read (exit ${run.exitCode}): ${errorMessage(readError)}. ${tail(output)}` };
  }
  return zeroMutants(job, instrumented[1]);
}

/**
 * The outcome when StrykerJS instrumented `instrumented` files and found no mutant in them.
 * @param {PackageRun} job @param {string} instrumented
 * @returns {Outcome}
 */
function zeroMutants({ ctx, pkg, plan }, instrumented) {
  const n = plan.files.length;
  if (Number(instrumented) !== n) {
    return { status: 'ERROR', error: `${pkg.path}: StrykerJS instrumented ${instrumented} of ${n} planned files: the mutate selection missed some` };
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
  return { status: 'SKIP', skipReason: `${n} ${n === 1 ? 'file' : 'files'} in scope, but StrykerJS instrumented 0 mutants (0 evaluated)`, details };
}

/**
 * Maps a file key of the report to a repo-relative path. Absolute keys outside the repo stay as
 * they are; relative keys are relative to where StrykerJS ran.
 * @param {CheckContext} ctx @param {TsPackage} pkg @param {boolean} repoSandbox
 * @returns {(key: string) => string}
 */
function reportKeyToRepo(ctx, pkg, repoSandbox) {
  const relativeKeyToRepo = repoSandbox ? (/** @type {string} */ key) => key.replaceAll('\\', '/') : (/** @type {string} */ key) => inRepo(pkg, key);
  return (key) => (isAbsolute(key) ? (relativeTo(ctx.repoRoot, key) ?? key) : relativeKeyToRepo(key));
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
  const { dir } = locked;
  const entry = isObject(manifest) && manifest.exports !== undefined ? exportsEntry(manifest.exports, dir) : mainEntry(manifest);
  const path = join(dir, entry);
  if (!existsSync(path)) throw new NodeToolError(`@stryker-mutator/vitest-runner's entry ${entry} does not exist in ${dir}. Run: npm ci`);
  return path.split(sep).join('/');
}

/**
 * The entry `exports` names for ".". With exports, Node resolves only what they name; do not
 * guess past them.
 * @param {unknown} exports @param {string} dir the runner's folder
 */
function exportsEntry(exports, dir) {
  const dot = isObject(exports) ? exports['.'] : exports;
  const entry = asString(dot) ?? conditionEntry(dot);
  if (!entry) throw new NodeToolError(`@stryker-mutator/vitest-runner's package.json has no import or default entry for "." in exports (${join(dir, 'package.json')})`);
  return entry;
}

/** @param {unknown} dot an exports target */
const conditionEntry = (dot) => (isObject(dot) ? (asString(dot.import) ?? asString(dot.default)) : undefined);

/** @param {unknown} manifest */
const mainEntry = (manifest) => (isObject(manifest) ? asString(manifest.main) : undefined) ?? 'index.js';
