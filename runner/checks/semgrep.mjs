import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail, errorMessage } from '../exec.mjs';
import { isStackSource } from '../file-kinds.mjs';
import { hasArrays, isObject, optionalString, parseJson } from '../json.mjs';

/**
 * The part of semgrep's JSON output the check reads.
 * @typedef {{ check_id: string, path: string, start: { line: number }, end?: { line: number }, extra?: { message?: string, severity?: string } }} SemgrepResult
 * @typedef {{ level?: string, type?: string | [string, ...unknown[]], path?: string, rule_id?: string, message?: string }} SemgrepError
 * @typedef {{ version?: string, results: SemgrepResult[], errors: SemgrepError[], paths?: { scanned?: string[] } }} SemgrepReport
 */

/** @param {unknown} r */
const isResult = (r) =>
  isObject(r) &&
  typeof r.check_id === 'string' &&
  typeof r.path === 'string' &&
  isObject(r.start) &&
  typeof r.start.line === 'number' &&
  (r.end === undefined || (isObject(r.end) && typeof r.end.line === 'number')) &&
  (r.extra === undefined || (isObject(r.extra) && optionalString(r.extra.severity) && optionalString(r.extra.message)));

/** @param {unknown} e */
const isError = (e) =>
  isObject(e) &&
  (optionalString(e.type) || (Array.isArray(e.type) && typeof e.type[0] === 'string')) &&
  optionalString(e.level) &&
  optionalString(e.path) &&
  optionalString(e.rule_id) &&
  optionalString(e.message);

/** @param {unknown} paths */
const isPaths = (paths) =>
  paths === undefined || (isObject(paths) && (paths.scanned === undefined || (Array.isArray(paths.scanned) && paths.scanned.every((p) => typeof p === 'string'))));

/**
 * Semgrep's report, checked field by field for everything the check and the C# trial tool read.
 * @param {string} text
 * @returns {SemgrepReport}
 */
export function readSemgrepReport(text) {
  const raw = parseJson(text);
  if (!hasArrays(raw, ['results', 'errors'])) throw new Error('no results or errors list');
  const result = raw.results.find((r) => !isResult(r));
  if (result !== undefined) throw new Error(`a result without check_id, path or start.line, or with a malformed end or extra: ${JSON.stringify(result).slice(0, 200)}`);
  const error = raw.errors.find((e) => !isError(e));
  if (error !== undefined) throw new Error(`an error without a readable type, level, path or message: ${JSON.stringify(error).slice(0, 200)}`);
  if (!optionalString(raw.version) || !isPaths(raw.paths)) throw new Error('version or paths.scanned has the wrong type');
  return /** @type {SemgrepReport} */ (raw);
}

/** A semgrep error's type; PartialParsing comes as ["PartialParsing", locations]. @param {SemgrepError} e */
export const errorType = (e) => (Array.isArray(e.type) ? e.type[0] : (e.type ?? '?'));

/** @type {import('../run.mjs').Check} */
export const semgrep = {
  name: 'semgrep',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    // Resolve the tool first: an empty scope must not hide a missing semgrep.
    const tool = await ctx.tool('semgrep');
    const toolVersion = `semgrep ${tool.version}`;
    const files = Object.keys(ctx.scope.changes).filter((f) => isStackSource(ctx.config, ['typescript'], f));
    if (files.length === 0) return { status: 'SKIP', toolVersion, skipReason: 'no changed TypeScript source file in scope' };

    const reportFile = join(ctx.outDir, 'semgrep.json');
    const run = await ctx.exec(
      tool.command,
      [
        'scan',
        ...ctx.config.checks.semgrep.configs.flatMap((c) => ['--config', c]),
        '--metrics=off',
        '--disable-version-check',
        '--json',
        '--output',
        reportFile,
        ...files,
      ],
      // Semgrep on Windows needs UTF-8 mode.
      { env: { ...process.env, PYTHONUTF8: '1' } },
    );
    const base = { toolVersion, reportPath: ctx.rel(reportFile) };
    // Without --error, semgrep exits 0 with or without findings; anything else is its own failure.
    if (run.exitCode !== 0) return { ...base, status: 'ERROR', error: `semgrep exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}` };
    let report;
    try {
      report = readSemgrepReport(readFileSync(reportFile, 'utf8'));
    } catch (e) {
      return { ...base, status: 'ERROR', error: `semgrep report cannot be read: ${errorMessage(e)}` };
    }
    // A file semgrep could not parse, or a rule that failed, means code was not looked at.
    const problems = report.errors.filter((e) => e.level !== 'info');
    if (problems.length > 0) {
      const shown = problems.slice(0, 5).map((e) => `${errorType(e)} in ${e.path ?? e.rule_id ?? '?'}: ${e.message ?? ''}`.trim());
      return { ...base, status: 'ERROR', error: `semgrep reported ${problems.length} error(s): ${shown.join('; ')}` };
    }
    const scanned = new Set((report.paths?.scanned ?? []).map((p) => p.replaceAll('\\', '/')));
    const missed = files.filter((f) => !scanned.has(f));
    if (missed.length > 0) return { ...base, status: 'ERROR', error: `semgrep did not scan ${missed.join(', ')} (ignored or too large?)` };

    // Findings on changed lines fail; the rest of a touched file is counted, not judged.
    const onChanged = (/** @type {SemgrepResult} */ r) => {
      const change = ctx.scope.changes[r.path.replaceAll('\\', '/')];
      if (change === 'all') return true;
      const from = r.start.line;
      const to = r.end?.line ?? from;
      return Array.isArray(change) && change.some((l) => l >= from && l <= to);
    };
    const failing = report.results.filter(onChanged);
    const findings = failing.map((r) => ({
      file: r.path.replaceAll('\\', '/'),
      line: r.start.line,
      rule: r.check_id,
      message: `${r.extra?.severity ?? '?'} ${r.check_id}: ${(r.extra?.message ?? '').split('\n')[0]}`,
    }));
    return {
      ...base,
      status: findings.length ? 'FAIL' : 'PASS',
      findings,
      details: { files, configs: ctx.config.checks.semgrep.configs, onUnchangedLines: report.results.length - failing.length },
    };
  },
};
