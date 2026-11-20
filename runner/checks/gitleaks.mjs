import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail, errorMessage } from '../exec.mjs';
import { git } from '../git.mjs';
import { decodeOrThrow, listOf, number, optional, shape, string } from '../decode.mjs';
import { parseJson } from '../json.mjs';

// Gitleaks exits 1 for a scan error as well as for leaks by default; --exit-code 2 tells them apart.
const LEAKS = 2;

// Gitleaks treats anything git writes to stderr (such as an LF/CRLF warning) as a failed diff,
// logs ERR and then reports "no leaks found" with exit 0. Silence that warning, and treat an
// ERR line as an error so a scan that did not happen can never pass.
const GIT_ENV = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.safecrlf', GIT_CONFIG_VALUE_0: 'false' };
// Built from the escape code, so the source holds no control character.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const LOGGED_ERROR = /^\S+\s+(?:ERR|FTL)\s+(.*)$/m;

/**
 * @typedef {{ name: string, args: string[], target: string }} Scan
 *   name: names the scan's report file; args: the subcommand and how it scans; target: the repo or
 *   file it scans, passed last after `--` so a file named `-…` is a path, not a flag
 */

// A leak in gitleaks' JSON report: the fields the check reads; the rest is copied to the report.
const gitleaksLeak = shape({
  RuleID: string,
  File: string,
  StartLine: number,
  Commit: optional(string),
  Description: optional(string),
  Fingerprint: optional(string),
});
const gitleaksReport = listOf(gitleaksLeak);

/** @typedef {import('../decode.mjs').Infer<typeof gitleaksLeak>} Leak */

/** @type {import('../run.mjs').Check} */
export const gitleaks = {
  name: 'gitleaks',
  kind: 'change-scoped',
  applies: () => true,
  async run(ctx) {
    // Resolve the tool first: an empty scope must not hide a missing or wrong tool.
    const tool = await ctx.tool('gitleaks');
    const toolVersion = `gitleaks ${tool.version}`;
    const scans = plan(ctx);
    if (scans.length === 0) {
      const skipReason = ctx.scope.mode === 'manual' ? 'no commits and no uncommitted files in scope' : 'no commits in the push scope';
      return { status: 'SKIP', skipReason, toolVersion };
    }
    const config = join(ctx.repoRoot, '.gitleaks.toml');
    const common = ['--no-banner', '--redact', '--report-format', 'json', '--exit-code', String(LEAKS)];
    if (existsSync(config)) common.push('--config', config);
    const scanDir = join(ctx.outDir, 'scans');
    mkdirSync(scanDir, { recursive: true });
    const reportFile = join(ctx.outDir, 'gitleaks.json');
    const base = { toolVersion, reportPath: ctx.rel(reportFile) };

    /** @type {Map<string, Leak>} */
    const leaks = new Map();
    for (const scan of scans) {
      const scanReport = join(scanDir, `${scan.name}.json`);
      const run = await ctx.exec(tool.command, [...scan.args, ...common, '--report-path', scanReport, '--', scan.target], { env: { ...process.env, ...GIT_ENV } });
      const found = readScan(run, scanReport);
      if (typeof found === 'string') return { ...base, status: 'ERROR', error: `${scan.name} scan: ${found}` };
      // `||`, not `??`: a report can hold Fingerprint "", and every such leak would share that key.
      for (const l of found) leaks.set(l.Fingerprint || `${l.Commit}:${l.File}:${l.RuleID}:${l.StartLine}`, l);
    }
    writeFileSync(reportFile, `${JSON.stringify([...leaks.values()], null, 2)}\n`);
    const findings = [...leaks.values()].map(toFinding);
    return { ...base, status: findings.length ? 'FAIL' : 'PASS', findings, details: { scans: scans.map((s) => s.name) } };
  },
};

/**
 * What to scan. A commit scans the index; a push the pushed commits; a manual run the commits and
 * the working tree: staged and unstaged edits of tracked files, and each untracked file whole.
 * @param {import('../run.mjs').CheckContext} ctx
 * @returns {Scan[]}
 */
function plan(ctx) {
  const { scope, repoRoot } = ctx;
  if (scope.mode === 'commit') return [{ name: 'staged', args: ['git', '--pre-commit', '--staged'], target: repoRoot }];
  const commits = /** @type {NonNullable<typeof scope.commits>} */ (scope.commits);
  /** @type {Scan[]} */
  const scans = [];
  if (commits.count > 0) {
    scans.push({ name: 'commits', args: ['git', '--log-opts', commits.base ? `${commits.base}..${commits.head}` : commits.head], target: repoRoot });
  }
  if (scope.mode !== 'manual' || scope.dirty.length === 0) return scans;
  const untracked = new Set(
    git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']).stdout.split('\0').filter(Boolean),
  );
  if (scope.dirty.some((f) => !untracked.has(f))) {
    scans.push({ name: 'staged', args: ['git', '--pre-commit', '--staged'], target: repoRoot });
    scans.push({ name: 'unstaged', args: ['git', '--pre-commit'], target: repoRoot });
  }
  // Relative to the repo root (the cwd), so findings and .gitleaksignore fingerprints use repo paths.
  scope.dirty.filter((f) => untracked.has(f)).forEach((f, i) => scans.push({ name: `untracked-${i + 1}`, args: ['dir'], target: f }));
  return scans;
}


/**
 * A leak as a finding: line 0 means no line, and an empty commit means uncommitted work.
 * @param {Leak} l
 * @returns {import('../run.mjs').Finding}
 */
const toFinding = (l) => ({
  file: l.File,
  line: l.StartLine || undefined,
  rule: l.RuleID,
  commit: l.Commit || undefined,
  message: `${l.RuleID}: ${l.Description || 'secret'}${l.Commit ? ` (commit ${l.Commit.slice(0, 12)})` : ' (uncommitted)'}`,
});

/**
 * The gitleaks report, checked: an array whose every leak has RuleID, File and StartLine. A
 * malformed one throws, naming the first bad field.
 * @param {string} text
 */
const readReport = (text) => decodeOrThrow(gitleaksReport, parseJson(text));

/**
 * The leaks one gitleaks run reported, or why its result cannot be trusted.
 * @param {import('../exec.mjs').ToolRun} run
 * @param {string} reportFile
 * @returns {Leak[] | string}
 */
function readScan(run, reportFile) {
  if (run.exitCode !== 0 && run.exitCode !== LEAKS) return `gitleaks exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}`;
  const logged = LOGGED_ERROR.exec(`${run.stderr}\n${run.stdout}`.replace(ANSI, ''));
  if (logged) return `gitleaks logged an error, so its result is not trusted: ${logged[1].trim()}`;
  let leaks;
  try {
    leaks = readReport(readFileSync(reportFile, 'utf8'));
  } catch (e) {
    return `gitleaks report cannot be read: ${errorMessage(e)}`;
  }
  if (run.exitCode === 0 && leaks.length > 0) return `gitleaks exited 0 but its report lists ${leaks.length} leak(s)`;
  if (run.exitCode === LEAKS && leaks.length === 0) return 'gitleaks reported leaks but its report lists none';
  return leaks;
}
