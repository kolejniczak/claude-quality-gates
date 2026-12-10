import { TomlDateTime, parseToml } from '../toml.mjs';
import { isObject } from '../json.mjs';

/**
 * @typedef {{ kind: 'IgnoredVulns' | 'PackageOverrides', id: string, package: string, reason: string, effectiveUntil: string }} Exception
 * @typedef {(label: string, message: string) => void} AddProblem
 */

const NO_PACKAGE = 'names no affected package (add a "# package: <name>" comment to the entry)';
const PACKAGE_WIDE = 'ignores every advisory of the package; list each advisory under [[IgnoredVulns]]';
/** A day, in milliseconds. */
export const DAY_MS = 86_400_000;

/** An exception that ends within this many days of today is expiring. */
const EXPIRING_WITHIN_DAYS = 14;

/** `value` when it is a string, else `fallback`. @param {unknown} value @param {string} fallback */
const stringOr = (value, fallback) => (typeof value === 'string' ? value : fallback);

/** @param {Record<string, unknown>} entry */
const hasReason = (entry) => typeof entry.reason === 'string' && entry.reason.trim() !== '';

/** The package a `# package: <name>` comment names, or ''. @param {string[]} comments */
const packageNote = (comments) => comments.map((c) => /^package:\s*(.+)$/i.exec(c)?.[1]?.trim()).find(Boolean) ?? '';

/** Whether a PackageOverrides entry ignores the package's advisories. @param {Record<string, unknown>} entry */
const ignoresAll = (entry) => entry.ignore === true || (isObject(entry.vulnerability) && entry.vulnerability.ignore === true);

/**
 * What is wrong with an exception's dates, if anything.
 * @param {Record<string, unknown>} entry
 * @param {number} midnight today, at midnight UTC
 */
function dateProblem(entry, midnight) {
  const until = entry.effectiveUntil;
  if (until === undefined && entry.ignoreUntil !== undefined) return 'uses ignoreUntil, deprecated in OSV-Scanner v2: use effectiveUntil';
  if (!(until instanceof TomlDateTime)) return 'missing effectiveUntil date (unquoted, e.g. effectiveUntil = 2027-01-31)';
  if (until.date.getTime() < midnight) return `expired on ${until.text.slice(0, 10)}`;
  return undefined;
}

/**
 * Whole days from today to the day an exception ends, when it ends within EXPIRING_WITHIN_DAYS
 * and has not expired; else undefined.
 * @param {Record<string, unknown>} entry
 * @param {number} midnight today, at midnight UTC
 */
function daysToEnd(entry, midnight) {
  const until = entry.effectiveUntil;
  if (!(until instanceof TomlDateTime) || until.date.getTime() < midnight) return undefined;
  const days = Math.floor((until.date.getTime() - midnight) / DAY_MS);
  return days <= EXPIRING_WITHIN_DAYS ? days : undefined;
}

/** @param {string} until @param {number} days */
const expiringMessage = (until, days) => `expires on ${until.slice(0, 10)}, ${days} days from today: fix it or renew the exception with a fresh review`;

/**
 * The problems with one IgnoredVulns entry, in the order they are reported.
 * @param {Record<string, unknown>} entry @param {string} id @param {string} pkg @param {number} midnight
 */
function ignoredVulnProblems(entry, id, pkg, midnight) {
  const problems = [id ? '' : 'missing id', pkg ? '' : NO_PACKAGE, hasReason(entry) ? '' : 'missing reason', dateProblem(entry, midnight) ?? ''];
  return problems.filter(Boolean);
}

/** @param {Record<string, unknown>} entry @param {string} id @param {string} pkg @returns {Exception} */
function toException(entry, id, pkg) {
  const until = entry.effectiveUntil;
  return {
    kind: 'IgnoredVulns',
    id,
    package: pkg,
    reason: stringOr(entry.reason, ''),
    effectiveUntil: until instanceof TomlDateTime ? until.text : '',
  };
}

/**
 * The tables of an array-of-tables key; anything else in it is reported, not skipped.
 * @param {Record<string, unknown>} data @param {string} key @param {AddProblem} addProblem
 */
function tables(data, key, addProblem) {
  const value = data[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isObject)) addProblem(key, `an entry is not a table (write each one as [[${key}]])`);
  return Array.isArray(value) ? value.filter(isObject) : [];
}

/**
 * Every exception needs the advisory (or package) id, the affected package, a reason and an
 * effectiveUntil date; an expired one fails. IgnoredVulns has no package key in OSV-Scanner v2
 * (unknown keys break its config), so the package is named in a `# package: <name>` comment
 * inside the entry. A PackageOverrides entry that ignores the package fails outright: an
 * exception names one advisory, and a package-wide ignore would hide every future one. An
 * exception that ends within EXPIRING_WITHIN_DAYS is listed under `expiring`, so a run can warn
 * before it expires and starts failing.
 * @param {string} text
 * @param {string} file
 * @param {Date} today
 */
export function auditExceptions(text, file, today) {
  const parsed = parseToml(text);
  const data = /** @type {Record<string, unknown>} */ (parsed.data);
  /** @type {import('../run.mjs').Finding[]} */
  const problems = [];
  /** @type {Exception[]} */
  const exceptions = [];
  /** @type {import('../run.mjs').Finding[]} */
  const expiring = [];
  /** @type {AddProblem} */
  const addProblem = (label, message) => {
    problems.push({ file, message: `${label}: ${message}` });
  };
  const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());

  for (const entry of tables(data, 'IgnoredVulns', addProblem)) {
    const id = stringOr(entry.id, '');
    const pkg = packageNote(parsed.commentsOf.get(entry) ?? []);
    const label = `IgnoredVulns ${id || '(no id)'}`;
    for (const message of ignoredVulnProblems(entry, id, pkg, midnight)) addProblem(label, message);
    const exception = toException(entry, id, pkg);
    exceptions.push(exception);
    const days = daysToEnd(entry, midnight);
    if (days !== undefined) expiring.push({ file, message: `${label}: ${expiringMessage(exception.effectiveUntil, days)}` });
  }
  for (const entry of tables(data, 'PackageOverrides', addProblem).filter(ignoresAll)) {
    addProblem(`PackageOverrides ${stringOr(entry.name, '(no name)')}`, PACKAGE_WIDE);
  }
  return { problems, exceptions, expiring };
}
