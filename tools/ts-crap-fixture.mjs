#!/usr/bin/env node
// Regenerates test/fixtures/ts-crap/coverage-final.json: real Istanbul output from Vitest for
// the TS CRAP fixture, with absolute paths made relative to the fixture folder. The expected
// scores in test/ts-crap.test.mjs are hand-calculated, not derived from this file.
//
//   node tools/ts-crap-fixture.mjs

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('../test/fixtures/ts-crap/', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'ts-crap-fixture-'));
const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const run = spawnSync(
  process.execPath,
  [
    vitest,
    'run',
    '--config',
    join(fixture, 'vitest.config.mjs'),
    '--coverage.enabled=true',
    '--coverage.provider=istanbul',
    '--coverage.reporter=json',
    '--coverage.include=src/**',
    `--coverage.reportsDirectory=${out}`,
  ],
  { cwd: fixture, encoding: 'utf8' },
);
if (run.status !== 0) {
  console.error(run.stdout, run.stderr);
  process.exit(1);
}
/** @type {Record<string, any>} */
const coverage = JSON.parse(readFileSync(join(out, 'coverage-final.json'), 'utf8'));
const relativeCoverage = Object.fromEntries(
  Object.values(coverage).map((file) => {
    const path = relative(fixture, file.path).replaceAll('\\', '/');
    return [path, { ...file, path }];
  }),
);
writeFileSync(join(fixture, 'coverage-final.json'), `${JSON.stringify(relativeCoverage, null, 1)}\n`);
console.log(`wrote ${join(fixture, 'coverage-final.json')}`);
