import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail } from '../exec.mjs';
import { fileKind } from '../file-kinds.mjs';
import { globMatch } from '../glob.mjs';

/** @type {import('../run.mjs').Check} */
export const semgrep = {
  name: 'semgrep',
  kind: 'change-scoped',
  applies: (config) => Boolean(config.stacks.typescript),
  async run(ctx) {
    // Resolve the tool first: an empty scope must not hide a missing semgrep.
    const tool = await ctx.tool('semgrep');
    const toolVersion = `semgrep ${tool.version}`;
    const paths = ctx.config.stacks.typescript?.paths ?? [];
    const files = Object.keys(ctx.scope.changes).filter(
      (f) => paths.some((p) => p === '.' || globMatch(p, f)) && fileKind('typescript', f) === 'source',
    );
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
      report = JSON.parse(readFileSync(reportFile, 'utf8'));
      if (!Array.isArray(report.results) || !Array.isArray(report.errors)) throw new Error('no results or errors list');
    } catch (e) {
      return { ...base, status: 'ERROR', error: `semgrep report cannot be read: ${e instanceof Error ? e.message : e}` };
    }
    // A file semgrep could not parse, or a rule that failed, means code was not looked at.
    const problems = report.errors.filter((/** @type {any} */ e) => e.level !== 'info');
    if (problems.length > 0) {
      const shown = problems.slice(0, 5).map((/** @type {any} */ e) => `${Array.isArray(e.type) ? e.type[0] : e.type} in ${e.path ?? e.rule_id ?? '?'}: ${e.message ?? ''}`.trim());
      return { ...base, status: 'ERROR', error: `semgrep reported ${problems.length} error(s): ${shown.join('; ')}` };
    }
    const scanned = new Set((report.paths?.scanned ?? []).map((/** @type {string} */ p) => p.replaceAll('\\', '/')));
    const missed = files.filter((f) => !scanned.has(f));
    if (missed.length > 0) return { ...base, status: 'ERROR', error: `semgrep did not scan ${missed.join(', ')} (ignored or too large?)` };

    // Findings on changed lines fail; the rest of a touched file is counted, not judged.
    const onChanged = (/** @type {any} */ r) => {
      const change = ctx.scope.changes[String(r.path).replaceAll('\\', '/')];
      if (change === 'all') return true;
      const from = Number(r.start?.line);
      const to = Number(r.end?.line ?? from);
      return Array.isArray(change) && change.some((l) => l >= from && l <= to);
    };
    const failing = report.results.filter(onChanged);
    const findings = failing.map((/** @type {any} */ r) => ({
      file: String(r.path).replaceAll('\\', '/'),
      line: Number(r.start?.line) || undefined,
      rule: r.check_id,
      message: `${r.extra?.severity ?? '?'} ${r.check_id}: ${String(r.extra?.message ?? '').split('\n')[0]}`,
    }));
    return {
      ...base,
      status: findings.length ? 'FAIL' : 'PASS',
      findings,
      details: { files, configs: ctx.config.checks.semgrep.configs, onUnchangedLines: report.results.length - failing.length },
    };
  },
};
