import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileKind } from '../file-kinds.mjs';
import { asString, isObject, parseJson } from '../json.mjs';
import { lockedPackage } from '../node-tools.mjs';
import { displayScore, relativeTo } from './crap.mjs';
import { parserFrom, scoreTsCrap } from './ts-crap.mjs';
import { tsPackages } from './ts-packages.mjs';

const PARSER = '@typescript-eslint/typescript-estree';

/** @typedef {import('./ts-crap.mjs').ScoredFunction} ScoredFunction @typedef {import('./ts-crap.mjs').TsCrapResult} TsCrapResult */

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

    const tests = ctx.results.get('vitest');
    if (!tests) return { status: 'ERROR', toolVersion, error: 'the vitest check did not run in this run, so there is no coverage' };
    if (tests.status === 'SKIP') return { status: 'SKIP', toolVersion, skipReason: `vitest skipped: ${tests.skipReason}` };
    if (tests.status !== 'PASS') return { status: 'ERROR', toolVersion, error: `vitest is ${tests.status}; coverage from this run is not trusted` };
    // The vitest check's details: one per package ({ packages: [...] }) or a single package.
    const perPackage = tests.details?.packages;
    const reports = Array.isArray(perPackage) ? /** @type {unknown[]} */ (perPackage) : [tests.details];
    /** @type {Map<string | undefined, string>} */
    const coverageOf = new Map();
    for (const d of reports) {
      const coverageFile = isObject(d) ? asString(d.coverageFile) : undefined;
      if (isObject(d) && coverageFile) coverageOf.set(asString(d.package), coverageFile);
    }

    /** @type {{ file: string, functions: ScoredFunction[], synthetic: TsCrapResult['synthetic'] }[]} */
    const files = [];
    /** @type {import('../run.mjs').Finding[]} */
    const findings = [];
    /** @type {string[]} */
    const synthetic = [];
    for (const [i, pkg] of packages.entries()) {
      // Tests, configs and declarations are not in Vitest's coverage; only source files are scored.
      const changed = pkg.changed.filter((f) => fileKind('typescript', f) === 'source');
      if (changed.length === 0) continue;
      const coverageFile = coverageOf.get(pkg.path);
      if (!coverageFile) return { status: 'ERROR', toolVersion, error: `vitest produced no coverage for ${pkg.path}` };
      const report = parseJson(readFileSync(join(ctx.repoRoot, coverageFile), 'utf8'));
      if (!isObject(report)) return { status: 'ERROR', toolVersion, error: `${coverageFile} is not Istanbul coverage (no object of files)` };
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
          parse: parsers[i].parse,
          changes: ctx.scope.changes[file],
          limit: ctx.config.checks['ts-crap'].limit,
        });
        if (result.status === 'ERROR') return { status: 'ERROR', toolVersion, error: result.error };
        files.push({ file, functions: result.functions, synthetic: result.synthetic });
        findings.push(...result.findings);
        synthetic.push(...result.synthetic.map((s) => `${file}:${s.line} ${s.reason}`));
      }
    }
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
  },
};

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
