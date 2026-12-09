// The OSV adoption inventory: every advisory OSV-Scanner finds with no exceptions, as a proposed
// report. Nothing goes into osv-scanner.toml: critical, high and unrated advisories each need an
// explicit decision, and an exception someone approves expires at most 90 days after adoption.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { decodeOrThrow, listOf, optional, shape, string } from '../decode.mjs';
import { errorMessage, findOnPath, runTool, ToolMissingError } from '../exec.mjs';
import { PINNED } from '../pins.mjs';
import { parseJson } from '../json.mjs';
import { auditExceptions } from '../checks/osv-exceptions.mjs';
import { readText } from './text-file.mjs';

const VULNS_FOUND = 1;
const SCANNED = [0, VULNS_FOUND];
const NO_PACKAGES = 128;
const TIMEOUT_MS = 600_000;
const MAX_DAYS = 90;
const DAY_MS = 86_400_000;

const TITLE = 'OSV adoption (proposed): nothing is added to osv-scanner.toml';

/**
 * What the inventory needs: where to scan, the config's osv-scanner.toml (repo-relative), how to
 * start osv-scanner when the config says, and where to look for it otherwise.
 * @typedef {{ repoRoot: string, paths: string[], configPath: string, command?: string[], env: NodeJS.ProcessEnv, today: Date }} AdoptionInput
 * @typedef {{ id: string, label: string, severity: string, urgent: boolean, file: string }} Advisory
 */

const osvGroup = shape({ ids: optional(listOf(string)), max_severity: optional(string) });
const osvPackage = shape({
  package: optional(shape({ name: optional(string), version: optional(string), ecosystem: optional(string) })),
  groups: optional(listOf(osvGroup)),
});
const osvReport = shape({ results: listOf(shape({ source: optional(shape({ path: optional(string) })), packages: optional(listOf(osvPackage)) })) });

/** @param {Date} date */
const day = (date) => date.toISOString().slice(0, 10);

/**
 * A CVSS score as the severity OSV-Scanner's own table names it; critical, high and unrated ones
 * need an explicit decision.
 * @param {string | undefined} score @returns {{ severity: string, urgent: boolean }}
 */
function rate(score) {
  const n = Number.parseFloat(score ?? '');
  if (Number.isNaN(n)) return { severity: 'unknown severity', urgent: true };
  const [name] = [['critical', 9], ['high', 7], ['medium', 4], ['low', 0]].find(([, min]) => n >= Number(min)) ?? ['none'];
  return { severity: `${name} (${score})`, urgent: n >= 7 };
}

/** A report's file path, repo-relative when it is inside the repo. @param {string} path @param {string} repoRoot */
function shownPath(path, repoRoot) {
  if (!isAbsolute(path)) return path;
  const inRepo = relative(repoRoot, path);
  return inRepo.startsWith('..') ? path : inRepo.replaceAll('\\', '/');
}

/**
 * Every advisory in the report: one per group of aliases, in report order.
 * @param {import('../decode.mjs').Infer<typeof osvReport>} report @param {string} repoRoot @returns {Advisory[]}
 */
function advisories(report, repoRoot) {
  return report.results.flatMap((result) => {
    const file = shownPath(result.source?.path ?? '?', repoRoot);
    return (result.packages ?? []).flatMap(({ package: pkg = {}, groups = [] }) =>
      groups.map((group) => ({
        id: (group.ids ?? []).join('/'),
        label: `${pkg.ecosystem ?? '?'} ${pkg.name ?? '?'} ${pkg.version ?? '?'}`,
        file,
        ...rate(group.max_severity),
      })),
    );
  });
}

/**
 * The exceptions osv-scanner.toml already has: advisory id -> effectiveUntil.
 * @param {AdoptionInput} input @returns {Map<string, string>}
 */
function excepted({ repoRoot, configPath, today }) {
  const text = readText(repoRoot, configPath);
  if (text === null) return new Map();
  return new Map(auditExceptions(text, configPath, today).exceptions.map((e) => [e.id, e.effectiveUntil.slice(0, 10)]));
}

/** @param {Advisory} a */
const advisoryLine = (a) => `  ${a.id}  ${a.label}  ${a.severity}  ${a.file}`;

/**
 * The report lines for the advisories found.
 * @param {Advisory[]} found @param {AdoptionInput} input
 */
function inventoryLines(found, input) {
  const exceptions = excepted(input);
  const until = (/** @type {Advisory} */ a) => a.id.split('/').map((id) => exceptions.get(id)).find(Boolean);
  const open = found.filter((a) => !until(a));
  const covered = found.filter((a) => until(a));
  const urgent = open.filter((a) => a.urgent);
  const other = open.filter((a) => !a.urgent);
  const expiry = day(new Date(input.today.getTime() + MAX_DAYS * DAY_MS));
  return [
    ...(found.length ? [] : ['no known advisories']),
    ...(urgent.length ? ['needs a decision: fix it, or record a mitigation in osv-scanner.toml', ...urgent.map(advisoryLine)] : []),
    ...(other.length ? ['other advisories', ...other.map(advisoryLine)] : []),
    ...(covered.length ? [`already in ${input.configPath}`, ...covered.map((a) => `${advisoryLine(a)}  until ${until(a)}`)] : []),
    ...(open.length ? exceptionTemplate(expiry) : []),
  ];
}

/** How an approved exception is written, expiring by `by`. @param {string} by */
const exceptionTemplate = (by) => [
  `an approved exception expires by ${by} (${MAX_DAYS} days at most), written as:`,
  '  [[IgnoredVulns]]',
  '  # package: <package>',
  '  id = "<advisory id>"',
  '  reason = "<why it is safe until then>"',
  `  effectiveUntil = ${by}`,
];

/** The osv-scanner command: the configured one, else the one on PATH. @param {AdoptionInput} input */
function osvCommand({ command, env }) {
  const exe = findOnPath(command?.[0] ?? 'osv-scanner', env);
  if (!exe) throw new ToolMissingError('osv-scanner', PINNED['osv-scanner'].install);
  return [exe, ...(command ?? []).slice(1)];
}

/**
 * Run osv-scanner with no exceptions and read the advisories it reports, or why it cannot.
 * @param {AdoptionInput} input @param {string} dir a scratch folder
 * @returns {Promise<Advisory[] | string>}
 */
async function scan(input, dir) {
  const config = join(dir, 'empty-osv-scanner.toml');
  const output = join(dir, 'osv-adoption.json');
  writeFileSync(config, '');
  const args = ['scan', 'source', '-r', ...input.paths, '--config', config, '--format', 'json', '--output-file', output];
  const run = await runTool(osvCommand(input), args, { cwd: input.repoRoot, timeoutMs: TIMEOUT_MS, env: input.env });
  if (run.exitCode === NO_PACKAGES) return `osv-scanner found no packages under ${input.paths.join(', ')}: commit lock files so it can see them`;
  if (run.timedOut || !SCANNED.includes(run.exitCode ?? -1)) {
    return `ERROR: osv-scanner ${run.timedOut ? 'timed out' : `exited ${run.exitCode}`}: ${run.stderr.trim().slice(0, 300)}`;
  }
  return advisories(decodeOrThrow(osvReport, parseJson(readFileSync(output, 'utf8'))), input.repoRoot);
}

/**
 * The proposed adoption report, one line each; the first line is its title.
 * @param {AdoptionInput} input @returns {Promise<string[]>}
 */
export async function osvAdoption(input) {
  const dir = mkdtempSync(join(tmpdir(), 'qg-osv-adoption-'));
  try {
    const found = await scan(input, dir);
    const scanned = `scanned ${input.paths.join(', ')} with no exceptions on ${day(input.today)}`;
    return [TITLE, ...(typeof found === 'string' ? [found] : [scanned, ...inventoryLines(found, input)])];
  } catch (e) {
    return [TITLE, `${e instanceof ToolMissingError ? 'not run' : 'ERROR'}: ${errorMessage(e)}`];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
