import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../exec.mjs';
import { listOf, optional, shape, string } from '../decode.mjs';
import { toolStep } from '../tool-step.mjs';
import { auditExceptions } from './osv-exceptions.mjs';

const VULNS_FOUND = 1;
const NO_PACKAGES = 128;

/**
 * @typedef {import('../run.mjs').Finding} Finding
 * @typedef {import('../run.mjs').Outcome} Outcome
 * @typedef {import('../config.mjs').Config['checks']['osv-scanner']} OsvPolicy
 * @typedef {ReturnType<typeof auditExceptions>} Audit
 */

/** @type {Audit} */
const NO_AUDIT = { problems: [], exceptions: [], expiring: [] };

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
 * The config file osv-scanner gets. It always gets one: without --config it would pick up config
 * files the runner never audited, so with no config file it gets an empty one.
 * @param {string} outDir @param {string | null} configFile
 */
function usedConfig(outDir, configFile) {
  if (configFile) return configFile;
  const empty = join(outDir, 'empty-osv-scanner.toml');
  writeFileSync(empty, '');
  return empty;
}

/**
 * Run osv-scanner over the policy's paths and read its report: the audit problems and the
 * report's vulnerabilities, or the ERROR when the exit code, the report or the two together cannot
 * be trusted.
 * @param {import('../tool-step.mjs').ToolStep} step @param {OsvPolicy} policy @param {string} config
 * @param {Finding[]} problems
 * @returns {Promise<Outcome>}
 */
async function scan(step, policy, config, problems) {
  const reportFile = step.reportAt('osv-scanner.json');
  const args = ['scan', 'source', '-r', ...policy.paths, '--config', config, '--format', 'json', '--output-file', reportFile];
  const run = await step.exec(args, { exitCodes: [0, VULNS_FOUND, NO_PACKAGES] });
  if (run.exitCode === NO_PACKAGES) {
    step.fail(`osv-scanner found no packages under ${policy.paths.join(', ')}: commit lock files (e.g. RestorePackagesWithLockFile) so it can see them`);
  }
  const vulns = vulnerabilities(step.readReport(osvReport), policy.config);
  if ((run.exitCode === VULNS_FOUND) !== vulns.length > 0) {
    step.fail(`osv-scanner exited ${run.exitCode} but its report lists ${vulns.length} vulnerable package(s)`);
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
    // The whole-repo run (the scheduled audit) fails on an exception about to expire; the
    // change-scoped gates only note it, so it blocks no commit before it has expired.
    const whole = ctx.scope.via === 'whole';
    const problems = whole ? [...audit.problems, ...audit.expiring] : audit.problems;
    const outcome = await toolStep(ctx, 'osv-scanner', (step) => scan(step, policy, usedConfig(ctx.outDir, hasConfig ? configFile : null), problems));
    const notes = whole ? [] : audit.expiring.map((f) => f.message);
    return { ...outcome, ...(notes.length ? { notes } : {}), details: { config: hasConfig ? policy.config : null, exceptions: audit.exceptions } };
  },
};

/** @template D @typedef {import('../decode.mjs').Infer<D>} Infer */

// The part of OSV-Scanner's JSON report the check reads.
const osvPackageInfo = shape({ name: optional(string), version: optional(string), ecosystem: optional(string) });
const osvPackage = shape({
  package: optional(osvPackageInfo),
  groups: optional(listOf(shape({ ids: optional(listOf(string)) }))),
  vulnerabilities: optional(listOf(shape({ id: string }))),
});
const osvResult = shape({ source: optional(shape({ path: optional(string) })), packages: optional(listOf(osvPackage)) });
const osvReport = shape({ results: listOf(osvResult) });

/**
 * @typedef {Infer<typeof osvPackageInfo>} OsvPackageInfo
 * @typedef {Infer<typeof osvPackage>} OsvPackage
 * @typedef {Infer<typeof osvResult>} OsvResult
 */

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
 * @param {import('../decode.mjs').Infer<typeof osvReport>} report
 * @param {string} configName
 * @returns {Finding[]}
 */
function vulnerabilities(report, configName) {
  /** @type {Finding[]} */
  const findings = [];
  for (const result of report.results) {
    for (const p of result.packages ?? []) {
      const ids = advisoryIds(p);
      if (ids.length) findings.push(toFinding(result, p.package ?? {}, ids, configName));
    }
  }
  return findings;
}
