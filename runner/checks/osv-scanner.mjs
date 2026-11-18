import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TomlDateTime, parseToml } from '../toml.mjs';
import { tail, errorMessage } from '../exec.mjs';
import { isObject, listOf, optional, optionalString, parseJson } from '../json.mjs';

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
        return { status: 'ERROR', error: `${policy.config} cannot be read: ${errorMessage(e)}` };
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
      return { ...base, status: 'ERROR', error: `osv-scanner report cannot be read: ${errorMessage(e)}` };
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
 * The part of OSV-Scanner's JSON report the check reads.
 * @typedef {{ name?: string, version?: string, ecosystem?: string }} OsvPackageInfo
 * @typedef {{ package?: OsvPackageInfo, groups?: { ids?: string[] }[], vulnerabilities?: { id: string }[] }} OsvPackage
 * @typedef {{ source?: { path?: string }, packages?: OsvPackage[] }} OsvResult
 * @typedef {{ results: OsvResult[] }} OsvReport
 */

/** @param {unknown} v */
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** An optional list whose every item passes the test. @param {unknown} v @param {(item: unknown) => boolean} test */
const optionalList = (/** @type {unknown} */ v, /** @type {import('../json.mjs').Check} */ test) => optional(listOf(test))(v);

/** @param {unknown} info */
const isPackageInfo = (info) => isObject(info) && optionalString(info.name) && optionalString(info.version) && optionalString(info.ecosystem);

/** @param {unknown} p */
const isPackage = (p) =>
  isObject(p) &&
  (p.package === undefined || isPackageInfo(p.package)) &&
  optionalList(p.groups, (g) => isObject(g) && (g.ids === undefined || isStringArray(g.ids))) &&
  optionalList(p.vulnerabilities, (v) => isObject(v) && typeof v.id === 'string');

/** @param {unknown} r */
const isResult = (r) =>
  isObject(r) && (r.source === undefined || (isObject(r.source) && optionalString(r.source.path))) && optionalList(r.packages, isPackage);

/**
 * OSV-Scanner's report, checked: the results list and, in each result, the source path, the
 * packages' name/version/ecosystem, group ids and vulnerability ids.
 * @param {string} text
 * @returns {OsvReport}
 */
function readReport(text) {
  const raw = parseJson(text);
  if (!isObject(raw) || !Array.isArray(raw.results)) throw new Error('no results array');
  for (const r of raw.results) {
    if (!isResult(r)) throw new Error(`a result with a malformed source, package, group or vulnerability: ${JSON.stringify(r).slice(0, 200)}`);
  }
  return /** @type {OsvReport} */ (raw);
}

/**
 * @param {string} text
 * @param {string} configName
 * @returns {import('../run.mjs').Finding[]}
 */
function readVulnerabilities(text, configName) {
  const report = readReport(text);
  /** @type {import('../run.mjs').Finding[]} */
  const findings = [];
  for (const result of report.results) {
    for (const p of result.packages ?? []) {
      const pkg = p.package ?? {};
      const groups = p.groups ?? [];
      const ids = groups.length ? groups.map((g) => (g.ids ?? []).join('/')) : (p.vulnerabilities ?? []).map((v) => v.id);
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
  const parsed = parseToml(text);
  const data = /** @type {Record<string, unknown>} */ (parsed.data);
  const { commentsOf } = parsed;
  /** @type {import('../run.mjs').Finding[]} */
  const problems = [];
  /** @type {Exception[]} */
  const exceptions = [];
  const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());

  /**
   * @param {'IgnoredVulns' | 'PackageOverrides'} kind
   * @param {Record<string, unknown>} entry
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

  /** The tables of an array-of-tables key; anything else in it is a problem, not skipped. @param {string} key */
  const tables = (key) => {
    const value = data[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isObject)) {
      problems.push({ file, message: `${key}: an entry is not a table (write each one as [[${key}]])` });
    }
    return Array.isArray(value) ? value.filter(isObject) : [];
  };
  for (const entry of tables('IgnoredVulns')) {
    const note = (commentsOf.get(entry) ?? []).map((c) => /^package:\s*(.+)$/i.exec(c)?.[1]?.trim()).find(Boolean);
    check('IgnoredVulns', entry, typeof entry.id === 'string' ? entry.id : '', note ?? '');
  }
  for (const entry of tables('PackageOverrides')) {
    const ignores = entry.ignore === true || (isObject(entry.vulnerability) && entry.vulnerability.ignore === true);
    if (!ignores) continue;
    const name = typeof entry.name === 'string' ? entry.name : '(no name)';
    // An exception names one advisory; a package-wide ignore would hide every future one.
    problems.push({ file, message: `PackageOverrides ${name}: ignores every advisory of the package; list each advisory under [[IgnoredVulns]]` });
  }
  return { problems, exceptions };
}

