import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Gitleaks exits 1 for a scan error as well as for leaks by default; --exit-code 2 tells them apart.
const LEAKS = 2;

/** @type {import('../run.mjs').Check} */
export const gitleaks = {
  name: 'gitleaks',
  kind: 'change-scoped',
  applies: () => true,
  async run(ctx) {
    const { scope } = ctx;
    // Resolve the tool first: an empty scope must not hide a missing or wrong tool.
    const tool = await ctx.tool('gitleaks');
    /** @type {string[]} */
    let target;
    if (scope.mode === 'commit') {
      target = ['--pre-commit', '--staged'];
    } else {
      const commits = /** @type {NonNullable<typeof scope.commits>} */ (scope.commits);
      if (commits.count === 0) {
        return { status: 'SKIP', skipReason: 'no commits in the push scope', toolVersion: `gitleaks ${tool.version}` };
      }
      target = ['--log-opts', commits.base ? `${commits.base}..${commits.head}` : commits.head];
    }
    const reportFile = join(ctx.outDir, 'gitleaks.json');
    const run = await ctx.exec(tool.command, [
      'git',
      ...target,
      '--no-banner',
      '--redact',
      '--report-format',
      'json',
      '--report-path',
      reportFile,
      '--exit-code',
      String(LEAKS),
      ctx.repoRoot,
    ]);
    const base = { toolVersion: `gitleaks ${tool.version}`, reportPath: ctx.rel(reportFile) };
    if (run.exitCode !== 0 && run.exitCode !== LEAKS) {
      return { ...base, status: 'ERROR', error: `gitleaks exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}` };
    }
    let leaks;
    try {
      leaks = JSON.parse(readFileSync(reportFile, 'utf8'));
      if (!Array.isArray(leaks)) throw new Error('report is not a JSON array');
    } catch (e) {
      return { ...base, status: 'ERROR', error: `gitleaks report cannot be read: ${e instanceof Error ? e.message : e}` };
    }
    if (run.exitCode === 0 && leaks.length > 0) {
      return { ...base, status: 'ERROR', error: `gitleaks exited 0 but its report lists ${leaks.length} leak(s)` };
    }
    if (run.exitCode === LEAKS && leaks.length === 0) {
      return { ...base, status: 'ERROR', error: 'gitleaks reported leaks but its report lists none' };
    }
    const findings = leaks.map((/** @type {any} */ l) => ({
      file: String(l.File ?? ''),
      line: Number(l.StartLine) || undefined,
      rule: l.RuleID,
      commit: l.Commit || undefined,
      message: `${l.RuleID}: ${l.Description ?? 'secret'}${l.Commit ? ` (commit ${String(l.Commit).slice(0, 12)})` : ''}`,
    }));
    return { ...base, status: findings.length ? 'FAIL' : 'PASS', findings };
  },
};

/** @param {string} text */
export const tail = (text) => text.trim().split(/\r?\n/).slice(-15).join('\n').slice(-2000);
