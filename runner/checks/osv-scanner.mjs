import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tail, errorMessage } from '../exec.mjs';
import { isObject, listOf, optional, optionalString, parseJson } from '../json.mjs';
import { auditExceptions } from './osv-exceptions.mjs';

export { auditExceptions };

const VULNS_FOUND = 1;
const NO_PACKAGES = 128;

/**
 * @typedef {import('../run.mjs').Finding} Finding
 * @typedef {import('../run.mjs').Outcome} Outcome
 * @typedef {import('../config.mjs').Config['checks']['osv-scanner']} OsvPolicy
 * @typedef {{ problems: Finding[], exceptions: import('./osv-exceptions.mjs').Exception[] }} Audit
 */

/** @type {Audit} */
const NO_AUDIT = { problems: [], exceptions: [] };

/**
 * The audit of the config file, or the ERROR when it cannot be read.
 * @param {string} configFile @param {string} configName @param {Date} today
 * @returns {Audit | Outcome}
 */
function readAudit(configFile, configName, today) {
  try {
    return auditExceptions(readFileSync(configFile, 'utf8'), configName, today);
  } catch (e) {
    return { status: 'ERROR', error: `${configName} cannot be read: ${errorMessage(e)}` };
  }
}

/**
 * Run osv-scanner over the policy's paths. It always gets --config: without it osv-scanner would
 * pick up config files the runner never audited, so with no config file it gets an empty one.
 * @param {import('../run.mjs').CheckContext} ctx @param {OsvPolicy} policy @param {string | null} configFile
 */
async function scan(ctx, policy, configFile) {
  const tool = await ctx.tool('osv-scanner');
  const usedConfig = configFile ?? join(ctx.outDir, 'empty-osv-scanner.toml');
  if (!configFile) writeFileSync(usedConfig, '');
  const reportFile = join(ctx.outDir, 'osv-scanner.json');
  const args = ['scan', 'source', '-r', ...policy.paths, '--config', usedConfig, '--format', 'json', '--output-file', reportFile];
  const run = await ctx.exec(tool.command, args);
  return { tool, run, reportFile };
}

/**
 * The ERROR an exit code means before the report is read, if any.
 * @param {import('../exec.mjs').ToolRun} run @param {OsvPolicy} policy
 */
function exitCodeError(run, policy) {
  if (run.exitCode === NO_PACKAGES) {
    return `osv-scanner found no packages under ${policy.paths.join(', ')}: commit lock files (e.g. RestorePackagesWithLockFile) so it can see them`;
  }
  if (run.exitCode !== 0 && run.exitCode !== VULNS_FOUND) return `osv-scanner exited ${run.exitCode}: ${tail(run.stderr || run.stdout)}`;
  return undefined;
}

/**
 * The run's status: the audit problems and the report's vulnerabilities, or the ERROR when the
 * exit code, the report or the two together cannot be trusted.
 * @param {import('../exec.mjs').ToolRun} run @param {string} reportFile @param {OsvPolicy} policy @param {Finding[]} problems
 * @returns {Outcome}
 */
function outcome(run, reportFile, policy, problems) {
  const exitError = exitCodeError(run, policy);
  if (exitError) return { status: 'ERROR', error: exitError };
  let vulns;
  try {
    vulns = readVulnerabilities(readFileSync(reportFile, 'utf8'), policy.config);
  } catch (e) {
    return { status: 'ERROR', error: `osv-scanner report cannot be read: ${errorMessage(e)}` };
  }
  if ((run.exitCode === VULNS_FOUND) !== vulns.length > 0) {
    return { status: 'ERROR', error: `osv-scanner exited ${run.exitCode} but its report lists ${vulns.length} vulnerable package(s)` };
  }
  const findings = [...problems, ...vulns];
  return { status: findings.length ? 'FAIL' : 'PASS', findings };
}

/** @type {import('../run.mjs').Check} */
export const osvScanner = {
  name: 'osv-scanner',
  kind: 'whole-area',
  applies: () => true,
  async run(ctx) {
    const policy = ctx.config.checks['osv-scanner'];
    const configFile = join(ctx.repoRoot, policy.config);
    const hasConfig = existsSync(configFile);
    const audit = hasConfig ? readAudit(configFile, policy.config, ctx.now()) : NO_AUDIT;
    if ('status' in audit) return audit;
    const { tool, run, reportFile } = await scan(ctx, policy, hasConfig ? configFile : null);
    return {
      toolVersion: `osv-scanner ${tool.version}`,
      reportPath: ctx.rel(reportFile),
      details: { config: hasConfig ? policy.config : null, exceptions: audit.exceptions },
      ...outcome(run, reportFile, policy, audit.problems),
    };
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
 * The advisories a package is vulnerable to: one per group (its aliases joined by `/`), or,
 * without groups, one per vulnerability id.
 * @param {OsvPackage} p
 */
function advisoryIds(p) {
  const groups = p.groups ?? [];
  if (groups.length) return groups.map((g) => (g.ids ?? []).join('/'));
  return (p.vulnerabilities ?? []).map((v) => v.id);
}

/**
 * @param {OsvResult} result @param {OsvPackageInfo} pkg @param {string[]} ids @param {string} configName
 * @returns {Finding}
 */
const toFinding = (result, pkg, ids, configName) => ({
  file: result.source?.path,
  message: `${pkg.ecosystem ?? '?'} ${pkg.name ?? '?'} ${pkg.version ?? '?'}: ${ids.join(', ')} (not in ${configName})`,
  package: pkg.name,
  version: pkg.version,
  advisories: ids,
});

/**
 * A finding per vulnerable package in the report, in report order.
 * @param {string} text
 * @param {string} configName
 * @returns {Finding[]}
 */
function readVulnerabilities(text, configName) {
  /** @type {Finding[]} */
  const findings = [];
  for (const result of readReport(text).results) {
    for (const p of result.packages ?? []) {
      const ids = advisoryIds(p);
      if (ids.length) findings.push(toFinding(result, p.package ?? {}, ids, configName));
    }
  }
  return findings;
}
