import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lockedPackage } from '../node-tools.mjs';
import { displayScore, relativeTo } from './crap.mjs';
import { scoreTsCrap } from './ts-crap.mjs';
import { tsPackages } from './ts-packages.mjs';

const PARSER = '@typescript-eslint/typescript-estree';
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
// Files Vitest leaves out of coverage by default: tests, declarations, configs and test helpers.
const NOT_COVERED = [/\.d\.[cm]?ts$/, /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)[^/]*\.config\.[cm]?[jt]s$/, /(^|\/)(test|tests|__tests__|__mocks__)\//];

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
    const coverageOf = new Map(
      /** @type {any[]} */ (tests.details?.packages ?? [tests.details]).filter((d) => d?.coverageFile).map((d) => [d.package, String(d.coverageFile)]),
    );

    /** @type {any[]} */
    const files = [];
    /** @type {import('../run.mjs').Finding[]} */
    const findings = [];
    const synthetic = [];
    for (const [i, pkg] of packages.entries()) {
      const changed = pkg.changed.filter((f) => SOURCE.test(f) && !NOT_COVERED.some((re) => re.test(f)));
      if (changed.length === 0) continue;
      const coverageFile = coverageOf.get(pkg.path);
      if (!coverageFile) return { status: 'ERROR', toolVersion, error: `vitest produced no coverage for ${pkg.path}` };
      /** @type {Record<string, any>} */
      const byFile = {};
      for (const [path, cov] of Object.entries(JSON.parse(readFileSync(join(ctx.repoRoot, coverageFile), 'utf8')))) {
        byFile[relativeTo(ctx.repoRoot, String(/** @type {any} */ (cov).path ?? path)) ?? path] = cov;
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
    const scored = files.flatMap((f) => f.functions.filter((/** @type {any} */ fn) => fn.changed).map((/** @type {any} */ fn) => ({ ...fn, file: f.file })));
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
 * @returns {Promise<{ version: string, parse: (code: string, options: object) => any }>}
 */
async function loadParser(repoRoot, pkgDir) {
  const { version } = lockedPackage(repoRoot, pkgDir, PARSER);
  const entry = createRequire(join(pkgDir, 'package.json')).resolve(PARSER);
  const mod = await import(pathToFileURL(entry).href);
  const parse = mod.parse ?? mod.default?.parse;
  if (typeof parse !== 'function') throw new Error(`${PARSER} ${version} has no parse function (${entry})`);
  return { version, parse };
}
