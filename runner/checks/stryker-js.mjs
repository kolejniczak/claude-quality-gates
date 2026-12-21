import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { NodeToolError, lockedPackage } from '../node-tools.mjs';
import { NPM_RESTORE } from '../pins.mjs';
import { underPath } from '../glob.mjs';
import { asString, isObject } from '../json.mjs';
import { trackedFiles } from '../git.mjs';
import { auditFiles, targetLabel, withNotMutated } from '../mutation/common.mjs';
import { planMutation } from '../mutation/plan.mjs';
import { evaluateMutation, evaluateZeroMutants, mutationReport } from '../mutation/report.mjs';
import { relativeTo } from './crap.mjs';
import { combine, inRepo, packageStep, packageTool, tsPackages } from './ts-packages.mjs';

// StrykerJS exits 1 both when the score is below thresholds.break and on its own errors, so a
// 1 without a survivor is ERROR.
const BREAK = 1;

/** The JSON report StrykerJS writes into a package's output folder. @param {string} dir */
const reportFileIn = (dir) => join(dir, 'mutation-report.json');

/** @typedef {import('../run.mjs').CheckContext} CheckContext */
/** @typedef {import('../run.mjs').Outcome} Outcome */
/** @typedef {import('./ts-packages.mjs').TsPackage} TsPackage */
/** @typedef {{ command: string[], version: string }} PackageStryker a package's StrykerJS core */
/** @typedef {import('../mutation/plan.mjs').MutationPlan} Plan */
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
    const toolVersion = [...new Set(tools.map(strykerVersion))].join('; ');

    const target = ctx.mutateTarget;
    const { outcomes, notMutated } = await runPlanned(ctx, packages, tools);
    if (outcomes.length === 0) return withNotMutated({ status: 'SKIP', toolVersion, skipReason: nothingPlanned(target) }, notMutated);
    // One outcome combines to itself, so its details are the package's own.
    const outcome = combine(outcomes);
    return withNotMutated({ ...outcome, toolVersion, details: { target: targetLabel(target), ...outcome.details } }, notMutated);
  },
};

/** The versions a package's StrykerJS run reports. @param {PackageStryker} tool */
const strykerVersion = (tool) => `@stryker-mutator/core ${tool.version}, @stryker-mutator/vitest-runner ${tool.version}`;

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
 * Runs StrykerJS for every package with a file to mutate, in package order; also returns the
 * changed source files no package mutates because criticalPaths leave them out.
 * @param {CheckContext} ctx @param {TsPackage[]} packages @param {PackageStryker[]} tools
 * @returns {Promise<{ outcomes: Outcome[], notMutated: string[] }>}
 */
async function runPlanned(ctx, packages, tools) {
  const tracked = trackedFiles(ctx.repoRoot);
  const outcomes = [];
  /** @type {Set<string>} */
  const notMutated = new Set();
  for (const [i, pkg] of packages.entries()) {
    const plan = planMutation({
      stack: 'typescript',
      stackPaths: [pkg.path],
      criticalPaths: ctx.config.criticalPaths,
      tracked,
      changed: Object.keys(ctx.scope.changes),
      target: ctx.mutateTarget,
    });
    for (const f of plan.notMutated) notMutated.add(f);
    if (plan.files.length > 0) outcomes.push(await runPackage(ctx, pkg, tools[i], plan));
  }
  return { outcomes, notMutated: [...notMutated].sort() };
}

/** @param {CheckContext['mutateTarget']} target */
function nothingPlanned(target) {
  return target.kind === 'scope' ? 'no critical-path source file changed in the TypeScript stack' : `${targetLabel(target)} holds no TypeScript source file`;
}

/**
 * Runs StrykerJS for one package through the tool step, labelled with the package.
 * @param {CheckContext} ctx @param {TsPackage} pkg @param {PackageStryker} tool @param {Plan} plan
 * @returns {Promise<Outcome>}
 */
function runPackage(ctx, pkg, tool, plan) {
  /** @type {PackageRun} */
  const job = { ctx, pkg, plan, layout: layoutFor(ctx, pkg), dir: join(ctx.outDir, pkg.path.replaceAll('/', '_')) };
  return packageStep(ctx, pkg, { label: 'StrykerJS', tool, toolVersion: strykerVersion(tool) }, (step) => mutatePackage(job, step));
}

/**
 * Writes the package's StrykerJS config, runs it and judges the report. A run that says it found
 * no mutant writes no report, so it is judged by what it printed.
 * @param {PackageRun} job @param {import('../tool-step.mjs').ToolStep} step
 * @returns {Promise<Outcome>}
 */
async function mutatePackage(job, step) {
  const { ctx, pkg, plan, layout, dir } = job;
  mkdirSync(dir, { recursive: true });
  step.reportAt(relative(ctx.outDir, reportFileIn(dir)));
  const configFile = join(dir, 'stryker.config.json');
  writeFileSync(configFile, `${JSON.stringify(strykerConfig(job), null, 2)}\n`);
  const run = await step.exec(['run', configFile], { exitCodes: [0, BREAK], cwd: layout.cwd });
  const instrumented = zeroMutantFiles(run);
  if (instrumented !== undefined) return withoutMutants(job, instrumented);
  const outcome = evaluateMutation({
    tool: 'StrykerJS',
    report: step.readReport(mutationReport),
    requested: plan.files,
    toRepo: reportKeyToRepo(ctx, pkg, layout.repoSandbox),
    exitCode: run.exitCode,
    breakExit: BREAK,
    audit: auditFiles(ctx, 'typescript', plan.files),
  });
  return withPackage(job, outcome);
}

/**
 * The outcome with the package and its plan's widening in front of the outcome's details.
 * @param {PackageRun} job @param {Outcome} outcome
 * @returns {Outcome}
 */
const withPackage = ({ pkg, plan }, outcome) => ({ ...outcome, details: { package: pkg.path, widened: plan.widened, ...outcome.details } });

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
  const { concurrency, timeoutSeconds } = ctx.config.checks['stryker-js'];
  return {
    testRunner: 'vitest',
    ...(repoSandbox ? sandboxOptions(ctx, pkg) : {}),
    ...vitestOption(job),
    mutate: plan.files.map(fromCwd),
    // By default StrykerJS adds `// @ts-nocheck` to the sandbox copies of test and source files
    // and removes their other `// @ts-…` directives. That moves lines, which breaks tests that
    // read a copied file by position (a source next to its recorded coverage, say).
    disableTypeChecks: false,
    // StrykerJS stops a dry run after 5 minutes; under per-test coverage a large suite needs
    // longer. The check's own timeout already bounds the whole run, so give the dry run all of it.
    dryRunTimeoutMinutes: Math.ceil(timeoutSeconds / 60),
    ...(concurrency ? { concurrency } : {}),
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
 * The `vitest` config entry. The pool is forks, as in `vitest run`: StrykerJS's default worker
 * threads give each test a case-sensitive copy of the env (`COMSPEC`, no `comspec`), so a test
 * that spawns a .cmd through a shell loses `cmd.exe`. The config file is named when the policy
 * names one, or when StrykerJS runs from the repo root, where it would not find the package's.
 * @param {PackageRun} job
 */
function vitestOption({ ctx, pkg, layout }) {
  const { vitestConfig } = ctx.config.checks['stryker-js'];
  const namesConfig = Boolean(vitestConfig) || layout.repoSandbox;
  const configFile = namesConfig ? { configFile: layout.fromCwd(`${pkg.path}/${vitestConfig ?? 'vitest.config.ts'}`) } : {};
  return { vitest: { pool: 'forks', ...configFile } };
}

/**
 * How many files StrykerJS's instrumenter says it instrumented with no mutant; undefined when it
 * does not say so. With nothing to mutate, StrykerJS still starts its dry run, finds no related
 * test and stops without a report, so this line is all there is to judge.
 * @param {import('../exec.mjs').ToolRun} run
 */
function zeroMutantFiles(run) {
  const instrumented = /Instrumented (\d+) source file\(s\) with 0 mutant\(s\)/.exec(`${run.stdout}\n${run.stderr}`);
  return instrumented ? Number(instrumented[1]) : undefined;
}

/**
 * The outcome of a run that found no mutant in `instrumented` files: the mutation module judges
 * that count.
 * @param {PackageRun} job @param {number} instrumented
 * @returns {Outcome}
 */
function withoutMutants(job, instrumented) {
  const { ctx, plan } = job;
  const outcome = evaluateZeroMutants({ tool: 'StrykerJS', instrumented, requested: plan.files, audit: auditFiles(ctx, 'typescript', plan.files) });
  return withPackage(job, outcome);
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
  if (!existsSync(path)) throw new NodeToolError(`@stryker-mutator/vitest-runner's entry ${entry} does not exist in ${dir}. Run: ${NPM_RESTORE}`);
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
