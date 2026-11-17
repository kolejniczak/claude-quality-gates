import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TomlDateTime, parseToml } from '../toml.mjs';
import { tail } from '../exec.mjs';

const VULNS_FOUND = 1;
const NO_PACKAGES = 128;

/**
 * @typedef {{ kind: 'IgnoredVulns' | 'PackageOverrides', id: string, package: string, reason: string, effectiveUntil: string }} Exception
 */

/** @type {import('../run.mjs').Check} */
export const osvScanner = {
  name: 'osv-scanner',
  kind: 'whole-area',
  applies: () => true,
  async run(ctx) {
    const policy = ctx.config.checks['osv-scanner'];
    const configFile = join(ctx.repoRoot, policy.config);
    const hasConfig = existsSync(configFile);
    let audit = { problems: /** @type {import('../run.mjs').Finding[]} */ ([]), exceptions: /** @type {Exception[]} */ ([]) };
    if (hasConfig) {
      try {
        audit = auditExceptions(readFileSync(configFile, 'utf8'), policy.config, ctx.now());
      } catch (e) {
        return { status: 'ERROR', error: `${policy.config} cannot be read: ${e instanceof Error ? e.message : e}` };
      }
    }
    const tool = await ctx.tool('osv-scanner');
    // Always pass --config: without it osv-scanner would pick up config files the runner never audited.
    const usedConfig = hasConfig ? configFile : join(ctx.outDir, 'empty-osv-scanner.toml');
    if (!hasConfig) writeFileSync(usedConfig, '');
    const reportFile = join(ctx.outDir, 'osv-scanner.json');
    const run = await ctx.exec(tool.command, [
      'scan',
      'source',
      '-r',
      ...policy.paths,
      '--config',
      usedConfig,
      '--format',
      'json',
      '--output-file',
      reportFile,
    ]);
    const base = {
      toolVersion: `osv-scanner ${tool.version}`,
      reportPath: ctx.rel(reportFile),
      details: { config: hasConfig ? policy.config : null, exceptions: audit.exceptions },
    };
    if (run.exitCode === NO_PACKAGES) {
      return {
        ...base,
        status: 'ERROR',
        error: `osv-scanner found no packages under ${policy.paths.join(', ')}: commit lock files (e.g. RestorePackagesWithLockFile) so it can see them`,
      };
    }
    if (run.exitCode !== 0 && run.exitCode !== VULNS_FOUND) {
      return { ...base, status: 'ERROR', error: `osv-scanner exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}` };
    }
    let vulns;
    try {
      vulns = readVulnerabilities(readFileSync(reportFile, 'utf8'), policy.config);
    } catch (e) {
      return { ...base, status: 'ERROR', error: `osv-scanner report cannot be read: ${e instanceof Error ? e.message : e}` };
    }
    if ((run.exitCode === VULNS_FOUND) !== vulns.length > 0) {
      return {
        ...base,
        status: 'ERROR',
        error: `osv-scanner exited ${run.exitCode} but its report lists ${vulns.length} vulnerable package(s)`,
      };
    }
    const findings = [...audit.problems, ...vulns];
    return { ...base, status: findings.length ? 'FAIL' : 'PASS', findings };
  },
};

/**
 * @param {string} text
 * @param {string} configName
 * @returns {import('../run.mjs').Finding[]}
 */
function readVulnerabilities(text, configName) {
  const report = JSON.parse(text);
  if (!report || !Array.isArray(report.results)) throw new Error('no results array');
  /** @type {import('../run.mjs').Finding[]} */
  const findings = [];
  for (const result of report.results) {
    for (const p of result.packages ?? []) {
      const pkg = p.package ?? {};
      const ids = (p.groups ?? []).length
        ? p.groups.map((/** @type {any} */ g) => (g.ids ?? []).join('/'))
        : (p.vulnerabilities ?? []).map((/** @type {any} */ v) => v.id);
      if (ids.length === 0) continue;
      findings.push({
        file: result.source?.path,
        message: `${pkg.ecosystem ?? '?'} ${pkg.name ?? '?'} ${pkg.version ?? '?'}: ${ids.join(', ')} (not in ${configName})`,
        package: pkg.name,
        version: pkg.version,
        advisories: ids,
      });
    }
  }
  return findings;
}

/**
 * Every exception needs the advisory (or package) id, the affected package, a reason and an
 * effectiveUntil date; an expired one fails. IgnoredVulns has no package key in OSV-Scanner v2
 * (unknown keys break its config), so the package is named in a `# package: <name>` comment
 * inside the entry.
 * @param {string} text
 * @param {string} file
 * @param {Date} today
 */
export function auditExceptions(text, file, today) {
  const { data, commentsOf } = parseToml(text);
  /** @type {import('../run.mjs').Finding[]} */
  const problems = [];
  /** @type {Exception[]} */
  const exceptions = [];
  const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());

  /**
   * @param {'IgnoredVulns' | 'PackageOverrides'} kind
   * @param {Record<string, any>} entry
   * @param {string} id
   * @param {string} pkg
   */
  const check = (kind, entry, id, pkg) => {
    const label = `${kind} ${id || '(no id)'}`;
    /** @param {string} m */
    const problem = (m) => problems.push({ file, message: `${label}: ${m}` });
    if (!id) problem(kind === 'IgnoredVulns' ? 'missing id' : 'missing name');
    if (!pkg) problem('names no affected package (add a "# package: <name>" comment to the entry)');
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) problem('missing reason');
    const until = entry.effectiveUntil;
    if (until === undefined && entry.ignoreUntil !== undefined) {
      problem('uses ignoreUntil, deprecated in OSV-Scanner v2: use effectiveUntil');
    } else if (!(until instanceof TomlDateTime)) {
      problem('missing effectiveUntil date (unquoted, e.g. effectiveUntil = 2027-01-31)');
    } else if (until.date.getTime() < midnight) {
      problem(`expired on ${until.text.slice(0, 10)}`);
    }
    exceptions.push({
      kind,
      id,
      package: pkg,
      reason: typeof entry.reason === 'string' ? entry.reason : '',
      effectiveUntil: until instanceof TomlDateTime ? until.text : '',
    });
  };

  for (const entry of asArray(data.IgnoredVulns)) {
    const note = (commentsOf.get(entry) ?? []).map((c) => /^package:\s*(.+)$/i.exec(c)?.[1]?.trim()).find(Boolean);
    check('IgnoredVulns', entry, typeof entry.id === 'string' ? entry.id : '', note ?? '');
  }
  for (const entry of asArray(data.PackageOverrides)) {
    const ignores = entry.ignore === true || entry.vulnerability?.ignore === true;
    if (!ignores) continue;
    const name = typeof entry.name === 'string' ? entry.name : '(no name)';
    // An exception names one advisory; a package-wide ignore would hide every future one.
    problems.push({ file, message: `PackageOverrides ${name}: ignores every advisory of the package; list each advisory under [[IgnoredVulns]]` });
  }
  return { problems, exceptions };
}

/** @param {unknown} v @returns {Record<string, any>[]} */
const asArray = (v) => (Array.isArray(v) ? v : []);
