import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileKind } from '../file-kinds.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { lockedPackage } from '../node-tools.mjs';
import { toolStep } from '../tool-step.mjs';
import { upstreamCoverage } from './coverage.mjs';
import { displayScore, relativeTo } from './crap.mjs';
import { parserFrom, scoreTsCrap } from './ts-crap.mjs';
import { tsPackages } from './ts-packages.mjs';

const PARSER = '@typescript-eslint/typescript-estree';

/** @typedef {import('./ts-crap.mjs').ScoredFunction} ScoredFunction @typedef {import('./ts-crap.mjs').TsCrapResult} TsCrapResult */
/** @typedef {{ version: string, parse: (code: string, options: object) => unknown }} Parser a package's typescript-estree */

/**
 * What the scored packages add up to. files: what ts-crap.json records; findings: functions over
 * the limit; synthetic: `file:line reason` of the functions the scorer made up, for the details.
 * @typedef {{
 *   files: { file: string, functions: ScoredFunction[], synthetic: TsCrapResult['synthetic'] }[],
 *   findings: import('../run.mjs').Finding[],
 *   synthetic: string[],
 * }} Scores
 */

/** @type {import('../run.mjs').Check} */
export const tsCrapCheck = {
  name: 'ts-crap',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    const packages = tsPackages(ctx);
    // The parser comes from each package's own node_modules at its locked version, so the runner
    // keeps no runtime dependency. Resolve it first: a skip must not hide a missing parser.
    /** @type {Parser[]} */
    const parsers = [];
    for (const pkg of packages) parsers.push(await loadParser(ctx.repoRoot, pkg.dir));
    return toolStep(ctx, () => Promise.resolve(parserTool(parsers)), (step) => Promise.resolve(scoreChanged(ctx, step, packages, parsers)));
  },
};

/**
 * Scores the changed functions of every package from vitest's coverage in this run.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('../tool-step.mjs').ToolStep} step
 * @param {import('./ts-packages.mjs').TsPackage[]} packages
 * @param {Parser[]} parsers one per package
 * @returns {import('../run.mjs').Outcome}
 */
function scoreChanged(ctx, step, packages, parsers) {
  const upstream = upstreamCoverage(ctx, 'vitest');
  if ('outcome' in upstream) return upstream.outcome;
  const coverageOf = new Map(upstream.coverage.map((c) => [c.package, c.file]));

  /** @type {Scores} */
  const scores = { files: [], findings: [], synthetic: [] };
  for (const [i, pkg] of packages.entries()) {
    const scored = scorePackage(ctx, pkg, coverageOf.get(pkg.path), parsers[i].parse);
    if ('error' in scored) return { status: 'ERROR', error: scored.error };
    scores.files.push(...scored.files);
    scores.findings.push(...scored.findings);
    scores.synthetic.push(...scored.synthetic);
  }
  return buildOutcome(ctx, step, scores);
}

/**
 * The packages' parsers as the tool step takes them. The parser runs in this process, so there is
 * no command; its versions, one per package, are the tool version.
 * @param {Parser[]} parsers
 * @returns {import('../tool-step.mjs').ResolvedTool}
 */
const parserTool = (parsers) => ({ label: PARSER, command: [], toolVersion: [...new Set(parsers.map((p) => `${PARSER} ${p.version}`))].join(', ') });

/**
 * Scores the package's changed source files from its Vitest coverage; the first error stops it.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('./ts-packages.mjs').TsPackage} pkg
 * @param {string | undefined} coverageFile the package's coverage-final.json, if Vitest wrote one
 * @param {(code: string, options: object) => unknown} parse
 * @returns {{ error: string | undefined } | Scores} error: as scoreTsCrap gives it
 */
function scorePackage(ctx, pkg, coverageFile, parse) {
  /** @type {Scores} */
  const scores = { files: [], findings: [], synthetic: [] };
  // Tests, configs and declarations are not in Vitest's coverage; only source files are scored.
  const changed = pkg.changed.filter((f) => fileKind('typescript', f) === 'source');
  if (changed.length === 0) return scores;
  if (!coverageFile) return { error: `vitest produced no coverage for ${pkg.path}` };
  const report = parseJson(readFileSync(coverageFile, 'utf8'));
  if (!isObject(report)) return { error: `${ctx.rel(coverageFile)} is not Istanbul coverage (no object of files)` };
  // Each file's coverage is checked by scoreTsCrap; here only its path is read.
  /** @type {Record<string, unknown>} */
  const byFile = {};
  for (const [path, cov] of Object.entries(report)) {
    byFile[relativeTo(ctx.repoRoot, (isObject(cov) ? asString(cov.path) : undefined) ?? path) ?? path] = cov;
  }
  for (const file of changed) {
    const result = scoreTsCrap({
      file,
      source: readFileSync(join(ctx.repoRoot, file), 'utf8'),
      coverage: byFile[file],
      parse,
      changes: ctx.scope.changes[file],
      limit: ctx.config.checks['ts-crap'].limit,
    });
    if (result.status === 'ERROR') return { error: result.error };
    scores.files.push({ file, functions: result.functions, synthetic: result.synthetic });
    scores.findings.push(...result.findings);
    scores.synthetic.push(...result.synthetic.map((s) => `${file}:${s.line} ${s.reason}`));
  }
  return scores;
}

/**
 * Writes ts-crap.json and judges the changed functions: SKIP when none changed, else FAIL on a finding.
 * @param {import('../run.mjs').CheckContext} ctx
 * @param {import('../tool-step.mjs').ToolStep} step
 * @param {Scores} scores
 * @returns {import('../run.mjs').Outcome}
 */
function buildOutcome(ctx, step, { files, findings, synthetic }) {
  const scored = files.flatMap((f) => f.functions.filter((fn) => fn.changed).map((fn) => ({ ...fn, file: f.file })));
  writeFileSync(step.reportAt('ts-crap.json'), `${JSON.stringify({ limit: ctx.config.checks['ts-crap'].limit, files }, null, 2)}\n`);
  if (scored.length === 0) return { status: 'SKIP', skipReason: 'no changed function in the TypeScript packages' };
  return {
    status: findings.length ? 'FAIL' : 'PASS',
    findings,
    details: {
      functionsScored: scored.length,
      synthetic,
      worst: scored.toSorted((a, b) => b.crap - a.crap).slice(0, 10).map((f) => `${displayScore(f.crap)} ${f.name} (${f.file}:${f.startLine})`),
    },
  };
}

/**
 * typescript-estree from the package's node_modules, at the version its lock file pins.
 * @param {string} repoRoot @param {string} pkgDir
 * @returns {Promise<Parser>}
 */
async function loadParser(repoRoot, pkgDir) {
  const { version } = lockedPackage(repoRoot, pkgDir, PARSER);
  const entry = createRequire(join(pkgDir, 'package.json')).resolve(PARSER);
  const parse = parserFrom(/** @type {unknown} */ (await import(pathToFileURL(entry).href)));
  if (!parse) throw new Error(`${PARSER} ${version} has no parse function (${entry})`);
  return { version, parse };
}
