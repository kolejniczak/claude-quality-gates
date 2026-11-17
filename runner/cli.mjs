#!/usr/bin/env node
// quality-gates runner. Internal to the plugin: entry points call it via ${CLAUDE_PLUGIN_ROOT}.
//
//   node runner/cli.mjs --mode <commit|push|manual> [--base <ref>] [--repo <dir>]
//                       [--only <check,...>] [--report-only]
//
// Exit codes: 0 = no required check failed; 1 = blocked (a required check is FAIL or ERROR, or
// the config or scope is unusable); 2 = bad arguments. --report-only always exits 0.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { git } from './git.mjs';
import { CHECKS, runGates } from './run.mjs';

export const USAGE = 'usage: cli.mjs --mode <commit|push|manual> [--base <ref>] [--repo <dir>] [--only <check,...>] [--report-only]';

/**
 * @param {string[]} argv
 * @param {{ log?: (line: string) => void, now?: () => Date }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((/** @type {string} */ line) => console.log(line));
  const reportOnly = argv.includes('--report-only');
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv,
        options: {
          mode: { type: 'string' },
          base: { type: 'string' },
          repo: { type: 'string' },
          only: { type: 'string' },
          'report-only': { type: 'boolean' },
        },
        allowPositionals: false,
      }));
    } catch (e) {
      log(`${e instanceof Error ? e.message : e}\n${USAGE}`);
      return reportOnly ? 0 : 2;
    }
    const mode = values.mode;
    if (mode !== 'commit' && mode !== 'push' && mode !== 'manual') {
      log(`--mode must be commit, push or manual\n${USAGE}`);
      return reportOnly ? 0 : 2;
    }
    if (values.base !== undefined && mode !== 'manual') {
      log(`--base applies to --mode manual only\n${USAGE}`);
      return reportOnly ? 0 : 2;
    }
    const only = values.only?.split(',').map((s) => s.trim()).filter(Boolean);
    const known = CHECKS.map((c) => c.name);
    const unknown = (only ?? []).filter((name) => !known.includes(/** @type {any} */ (name)));
    if (only && (only.length === 0 || unknown.length > 0)) {
      // A typo must not become a run of no checks that passes.
      log(`unknown check: ${unknown.join(', ') || '(none given)'}; checks are ${known.join(', ')}\n${USAGE}`);
      return reportOnly ? 0 : 2;
    }
    const start = resolve(values.repo ?? process.cwd());
    const top = git(start, ['rev-parse', '--show-toplevel'], { allowFail: true });
    const repoRoot = top.ok ? resolve(top.stdout.trim()) : start;
    log(`quality-gates ${mode}${reportOnly ? ' (report-only: never blocks)' : ''} in ${repoRoot}`);
    const report = await runGates({
      repoRoot,
      mode,
      base: values.base,
      only,
      reportOnly,
      log,
      now: io.now,
    });
    const counts = ['PASS', 'FAIL', 'ERROR', 'SKIP']
      .map((s) => `${report.results.filter((r) => r.status === s).length} ${s}`)
      .join(', ');
    log(`${report.verdict === 'PASS' ? 'PASS ' : 'BLOCK'} ${report.error ? report.error : counts}`);
    if (report.reportPath) log(`report  ${report.reportPath}`);
    if (reportOnly) return 0;
    return report.verdict === 'PASS' ? 0 : 1;
  } catch (e) {
    log(`ERROR runner: ${e instanceof Error ? (e.stack ?? e.message) : e}`);
    return reportOnly ? 0 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
