import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileKind } from '../file-kinds.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { lockedPackage } from '../node-tools.mjs';
import { upstreamCoverage } from './coverage.mjs';
import { displayScore, relativeTo } from './crap.mjs';
import { parserFrom, scoreTsCrap } from './ts-crap.mjs';
import { tsPackages } from './ts-packages.mjs';

const PARSER = '@typescript-eslint/typescript-estree';

/** @typedef {import('./ts-crap.mjs').ScoredFunction} ScoredFunction @typedef {import('./ts-crap.mjs').TsCrapResult} TsCrapResult */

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
    const parsers = [];
    for (const pkg of packages) parsers.push(await loadParser(ctx.repoRoot, pkg.dir));
    const toolVersion = [...new Set(parsers.map((p) => `${PARSER} ${p.version}`))].join(', ');

    const upstream = upstreamCoverage(ctx, 'vitest');
    if ('outcome' in upstream) return { ...upstream.outcome, toolVersion };
    const coverageOf = new Map(upstream.coverage.map((c) => [c.package, c.file]));

    /** @type {Scores} */
    const scores = { files: [], findings: [], synthetic: [] };
    for (const [i, pkg] of packages.entries()) {
      const scored = scorePackage(ctx, pkg, coverageOf.get(pkg.path), parsers[i].parse);
      if ('error' in scored) return { status: 'ERROR', toolVersion, error: scored.error };
      scores.files.push(...scored.files);
      scores.findings.push(...scored.findings);
      scores.synthetic.push(...scored.synthetic);
    }
    return buildOutcome(ctx, toolVersion, scores);
  },
};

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
 * @param {string} toolVersion
 * @param {Scores} scores
 * @returns {import('../run.mjs').Outcome}
 */
function buildOutcome(ctx, toolVersion, { files, findings, synthetic }) {
  const scored = files.flatMap((f) => f.functions.filter((fn) => fn.changed).map((fn) => ({ ...fn, file: f.file })));
  const reportFile = join(ctx.outDir, 'ts-crap.json');
  writeFileSync(reportFile, `${JSON.stringify({ limit: ctx.config.checks['ts-crap'].limit, files }, null, 2)}\n`);
  const base = { toolVersion, reportPath: ctx.rel(reportFile) };
  if (scored.length === 0) return { ...base, status: 'SKIP', skipReason: 'no changed function in the TypeScript packages' };
  return {
    ...base,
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
 * @returns {Promise<{ version: string, parse: (code: string, options: object) => unknown }>}
 */
async function loadParser(repoRoot, pkgDir) {
  const { version } = lockedPackage(repoRoot, pkgDir, PARSER);
  const entry = createRequire(join(pkgDir, 'package.json')).resolve(PARSER);
  const parse = parserFrom(/** @type {unknown} */ (await import(pathToFileURL(entry).href)));
  if (!parse) throw new Error(`${PARSER} ${version} has no parse function (${entry})`);
  return { version, parse };
}
