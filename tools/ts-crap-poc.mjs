#!/usr/bin/env node
// The TS CRAP proof of concept on a real package: scores every function of every file in an
// Istanbul coverage-final.json (as if every line had changed) and reports each mapping error.
//
//   node tools/ts-crap-poc.mjs <packageDir> <coverage-final.json> [--limit 10]
//
// typescript-estree is loaded from the package's node_modules, as the ts-crap check does.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayScore } from '../runner/checks/crap.mjs';
import { parserFrom, scoreTsCrap } from '../runner/checks/ts-crap.mjs';
import { asString, isObject, parseJson } from '../runner/json.mjs';

const [pkgArg, coverageArg, , limitArg] = process.argv.slice(2);
if (!pkgArg || !coverageArg) {
  console.error('usage: ts-crap-poc.mjs <packageDir> <coverage-final.json> [--limit 10]');
  process.exit(2);
}
const pkgDir = resolve(pkgArg);
const limit = Number(limitArg ?? 10);
const entry = createRequire(join(pkgDir, 'package.json')).resolve('@typescript-eslint/typescript-estree');
const parse = parserFrom(/** @type {unknown} */ (await import(pathToFileURL(entry).href)));
if (!parse) {
  console.error(`no parse function in ${entry}`);
  process.exit(2);
}

const coverage = parseJson(readFileSync(coverageArg, 'utf8'));
if (!isObject(coverage)) {
  console.error(`${coverageArg} is not Istanbul coverage (no object of files)`);
  process.exit(2);
}
let functions = 0;
let errors = 0;
let synthetic = 0;
/** @type {{ file: string, name: string, line: number, crap: number, complexity: number, coverage: number }[]} */
const over = [];
for (const [key, cov] of Object.entries(coverage)) {
  const path = (isObject(cov) ? asString(cov.path) : undefined) ?? key;
  const file = relative(pkgDir, path).replaceAll('\\', '/');
  const result = scoreTsCrap({ file, source: readFileSync(path, 'utf8'), coverage: cov, parse, changes: 'all', limit });
  if (result.status === 'ERROR') {
    errors++;
    console.log(`ERROR ${result.error}`);
    continue;
  }
  functions += result.functions.length;
  synthetic += result.synthetic.length;
  for (const f of result.functions) {
    if (f.crap >= limit) over.push({ file, name: f.name, line: f.startLine, crap: f.crap, complexity: f.complexity, coverage: f.coverage });
  }
}
console.log(`files ${Object.keys(coverage).length}, mapping errors ${errors}, functions scored ${functions}, synthetic constructors ${synthetic}, at or over ${limit}: ${over.length}`);
for (const f of over.toSorted((a, b) => b.crap - a.crap)) {
  console.log(`  ${displayScore(f.crap).padStart(7)}  ${f.name}  ${f.file}:${f.line}  (c=${f.complexity}, cov=${Math.round(f.coverage * 100)}%)`);
}
process.exitCode = errors ? 1 : 0;
