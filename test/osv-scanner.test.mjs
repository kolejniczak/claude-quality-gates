import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { auditExceptions } from '../runner/checks/osv-exceptions.mjs';
import { osvTool } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { outcome, wholeOutcome } from './support/outcome.mjs';

// Characterisation tests for runner/checks/osv-scanner.mjs and osv-exceptions.mjs: the exit-code
// branches of the run, the report reading and the exception audit, with whole values pinned. The happy paths are in
// gates.test.mjs.

const NOW = new Date('2026-11-17T12:00:00Z');
const FILE = 'osv-scanner.toml';

/**
 * Run the osv-scanner check in a fresh repo, with `config` as osv-scanner.toml when given.
 * `whole` runs it with --whole.
 * @param {NonNullable<Parameters<typeof osvTool>[0]> & { config?: string, whole?: boolean }} options
 */
async function runOsv(options) {
  const repo = gateRepo({ tools: { 'osv-scanner': osvTool(options) } });
  if (options.config !== undefined) repo.write(FILE, options.config);
  const { result } = await repo.gate(['--mode', 'manual', ...(options.whole ? ['--whole'] : []), '--only', 'osv-scanner'], { now: NOW });
  const runs = readdirSync(join(repo.root, '.metrics', 'quality-gates')).filter((n) => n.endsWith('-manual'));
  expect(runs).toHaveLength(1);
  return { result: result('osv-scanner'), reportPath: `.metrics/quality-gates/${runs[0]}/osv-scanner/osv-scanner.json` };
}

/** A report of one lock file with these packages. @param {unknown[]} packages */
const lockReport = (...packages) => ({ results: [{ source: { path: 'packages.lock.json' }, packages }] });

const NEWTONSOFT = { name: 'Newtonsoft.Json', version: '12.0.1', ecosystem: 'NuGet' };

describe('osv-scanner check: exit codes, and reports it cannot read', () => {
  const CANNOT = 'osv-scanner report cannot be read: ';
  const PACKAGE = `${CANNOT}/results/0/packages/0`;
  test.each([
    { name: 'an unknown exit code, quoting stdout then stderr', code: 2, stderr: 'boom\n', stdout: 'scanning\n', error: 'osv-scanner exited 2: scanning\nboom' },
    { name: 'an unknown exit code, with only stdout', code: 3, stdout: 'out\n', error: 'osv-scanner exited 3: out' },
    {
      name: 'exit 128: no packages',
      code: 128,
      stderr: 'No package sources found\n',
      error: 'osv-scanner found no packages under .: commit lock files (e.g. RestorePackagesWithLockFile) so it can see them',
    },
    { name: 'exit 1 with no vulnerable package', code: 1, error: 'osv-scanner exited 1 but its report lists 0 vulnerable package(s)' },
    {
      name: 'exit 0 with a vulnerable package',
      report: lockReport({ package: NEWTONSOFT, groups: [{ ids: ['GHSA-1'] }] }),
      error: 'osv-scanner exited 0 but its report lists 1 vulnerable package(s)',
    },
    { name: 'a report that is not JSON', text: 'not json', error: `${CANNOT}Unexpected token 'o', "not json" is not valid JSON` },
    { name: 'a report that is not an object', text: 'null', error: `${CANNOT}(root): must be object in null` },
    { name: 'a report without results', report: {}, error: `${CANNOT}/results: is missing in {}` },
    { name: 'results that is not a list', report: { results: {} }, error: `${CANNOT}/results: must be array in {}` },
    { name: 'a source path that is not a string', report: { results: [{ source: { path: 5 } }] }, error: `${CANNOT}/results/0/source/path: must be string in 5` },
    { name: 'packages that is not a list', report: { results: [{ packages: {} }] }, error: `${CANNOT}/results/0/packages: must be array in {}` },
    { name: 'a package name that is not a string', report: lockReport({ package: { name: 1 } }), error: `${PACKAGE}/package/name: must be string in 1` },
    { name: 'group ids that are not strings', report: lockReport({ groups: [{ ids: [1] }] }), error: `${PACKAGE}/groups/0/ids/0: must be string in 1` },
    { name: 'a vulnerability without an id', report: lockReport({ vulnerabilities: [{}] }), error: `${PACKAGE}/vulnerabilities/0/id: is missing in {}` },
    {
      name: 'a bad result after a good one, its snippet cut to 200 characters',
      report: { results: [{}, { packages: [{ vulnerabilities: [{ note: 'x'.repeat(300) }] }] }] },
      error: `${CANNOT}/results/1/packages/0/vulnerabilities/0/id: is missing in {"note":"${'x'.repeat(191)}`,
    },
  ])('$name is ERROR', async ({ error, ...options }) => {
    const { result, reportPath } = await runOsv(options);
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error, toolVersion: 'osv-scanner 2.7.1', reportPath, details: { config: null, exceptions: [] } }));
  });
});

describe('osv-scanner check: a run that wrote no report', () => {
  // The tool step's "wrote no report" (ticket 09, owner decision 2): it quotes the run, and the
  // outcome names no report.
  test.each([
    { name: 'exit 0', code: 0, stdout: 'scanning\n', error: 'osv-scanner wrote no report (exit 0): scanning\nodd' },
    { name: 'exit 1', code: 1, stdout: '', error: 'osv-scanner wrote no report (exit 1): odd' },
  ])('$name is ERROR quoting the run', async ({ code, stdout, error }) => {
    const { result } = await runOsv({ text: null, code, stdout, stderr: 'odd\n' });
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error, toolVersion: 'osv-scanner 2.7.1', details: { config: null, exceptions: [] } }));
  });
});

describe('osv-scanner check: a config it cannot read', () => {
  test('is ERROR before the tool runs, with no tool version or report', async () => {
    const { result } = await runOsv({ config: 'IgnoredVulns = [\n' });
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'ERROR', error: 'osv-scanner.toml cannot be read: line 1: unsupported value [' }));
    expect(result).not.toHaveProperty('details');
  });
});

describe('osv-scanner check: reading the report', () => {
  test('missing fields read as "?", groups win over vulnerabilities, and a package with no ids is skipped', async () => {
    const report = {
      results: [
        { packages: [{ vulnerabilities: [{ id: 'GHSA-v1' }, { id: 'GHSA-v2' }] }] },
        { source: {} },
        {
          source: { path: 'a/packages.lock.json' },
          packages: [
            { package: NEWTONSOFT, groups: [{ ids: ['GHSA-g1', 'CVE-1'] }, {}], vulnerabilities: [{ id: 'GHSA-not-used' }] },
            { package: { name: 'Quiet' } },
            { package: { name: 'Empty' }, groups: [], vulnerabilities: [] },
            { package: {}, groups: [{}] },
          ],
        },
      ],
    };
    const { result } = await runOsv({ report, code: 1 });
    expect(result.status).toBe('FAIL');
    expect(result.findings).toEqual([
      { message: '? ? ?: GHSA-v1, GHSA-v2 (not in osv-scanner.toml)', advisories: ['GHSA-v1', 'GHSA-v2'] },
      {
        file: 'a/packages.lock.json',
        message: 'NuGet Newtonsoft.Json 12.0.1: GHSA-g1/CVE-1,  (not in osv-scanner.toml)',
        package: 'Newtonsoft.Json',
        version: '12.0.1',
        advisories: ['GHSA-g1/CVE-1', ''],
      },
      { file: 'a/packages.lock.json', message: '? ? ?:  (not in osv-scanner.toml)', advisories: [''] },
    ]);
  });
});

/** A sound IgnoredVulns entry for X that ends on `date`. @param {string} date */
const entryUntil = (date) => `[[IgnoredVulns]]\nid = "X"\n# package: P\nreason = "r"\neffectiveUntil = ${date}\n`;

describe('osv-scanner check: an exception that expires within 14 days', () => {
  // Commit and push gates stay change-scoped and only note it; the whole-repo run (the scheduled
  // CI audit) fails on it, so it shows up before the exception expires and starts blocking commits.
  const EXPIRING = 'IgnoredVulns X: expires on 2026-11-24, 7 days from today: fix it or renew the exception with a fresh review';
  const details = { config: FILE, exceptions: [{ kind: 'IgnoredVulns', id: 'X', package: 'P', reason: 'r', effectiveUntil: '2026-11-24' }] };

  test('is a note in a change-scoped run, which still passes', async () => {
    const { result, reportPath } = await runOsv({ config: entryUntil('2026-11-24') });
    expect(outcome(result)).toEqual(wholeOutcome({ status: 'PASS', notes: [EXPIRING], toolVersion: 'osv-scanner 2.7.1', reportPath, details }));
  });

  test('fails a whole-repo run', async () => {
    const { result, reportPath } = await runOsv({ config: entryUntil('2026-11-24'), whole: true });
    expect(outcome(result)).toEqual(
      wholeOutcome({ status: 'FAIL', findings: [{ file: FILE, message: EXPIRING }], toolVersion: 'osv-scanner 2.7.1', reportPath, details }),
    );
  });
});

/** An exception with every field, for a test to change. @param {string} kind @param {string} id */
const exception = (kind, id) => ({ kind, id, package: '', reason: '', effectiveUntil: '' });

describe('auditExceptions', () => {
  const NO_PACKAGE = 'names no affected package (add a "# package: <name>" comment to the entry)';
  const NO_DATE = 'missing effectiveUntil date (unquoted, e.g. effectiveUntil = 2027-01-31)';

  test.each([
    {
      name: 'an IgnoredVulns entry with nothing in it',
      toml: '[[IgnoredVulns]]\n',
      problems: [
        'IgnoredVulns (no id): missing id',
        `IgnoredVulns (no id): ${NO_PACKAGE}`,
        'IgnoredVulns (no id): missing reason',
        `IgnoredVulns (no id): ${NO_DATE}`,
      ],
      exceptions: [exception('IgnoredVulns', '')],
    },
    {
      name: 'an id that is not a string, a blank reason and a quoted date',
      toml: '[[IgnoredVulns]]\nid = 7\n# package: NuGet/P\nreason = "  "\neffectiveUntil = "2027-01-31"\n',
      problems: ['IgnoredVulns (no id): missing id', 'IgnoredVulns (no id): missing reason', `IgnoredVulns (no id): ${NO_DATE}`],
      exceptions: [{ ...exception('IgnoredVulns', ''), package: 'NuGet/P', reason: '  ' }],
    },
    {
      name: 'comments that name no package, then one that does',
      toml: '[[IgnoredVulns]]\n# just a note\n# Package:   NuGet/Q  \nid = "X"\nreason = "r"\neffectiveUntil = 2027-01-31\n',
      problems: [],
      exceptions: [{ kind: 'IgnoredVulns', id: 'X', package: 'NuGet/Q', reason: 'r', effectiveUntil: '2027-01-31' }],
    },
    {
      name: 'a value that is not a list of tables',
      toml: 'IgnoredVulns = "GHSA-aaaa"\nPackageOverrides = 3\n',
      problems: [
        'IgnoredVulns: an entry is not a table (write each one as [[IgnoredVulns]])',
        'PackageOverrides: an entry is not a table (write each one as [[PackageOverrides]])',
      ],
      exceptions: [],
    },
    {
      name: 'package overrides: vulnerability.ignore, a name that is not a string, and ones that do not ignore',
      toml: `[[PackageOverrides]]
name = 5
vulnerability.ignore = true

[[PackageOverrides]]
name = "Kept"
ignore = false

[[PackageOverrides]]
name = "Also.Kept"
vulnerability.ignore = false

[[PackageOverrides]]
name = "Lib"
ignore = true
`,
      problems: [
        'PackageOverrides (no name): ignores every advisory of the package; list each advisory under [[IgnoredVulns]]',
        'PackageOverrides Lib: ignores every advisory of the package; list each advisory under [[IgnoredVulns]]',
      ],
      exceptions: [],
    },
    {
      name: 'an empty file',
      toml: '',
      problems: [],
      exceptions: [],
    },
  ])('$name', ({ toml, problems, exceptions }) => {
    expect(auditExceptions(toml, FILE, NOW)).toEqual({ problems: problems.map((message) => ({ file: FILE, message })), exceptions, expiring: [] });
  });

  const lateToday = new Date('2026-11-17T23:59:59Z');

  test('a date earlier today is not expired; yesterday is, measured in UTC', () => {
    expect(auditExceptions(entryUntil('2026-11-17'), FILE, lateToday).problems).toEqual([]);
    expect(auditExceptions(entryUntil('2026-11-16T23:00:00Z'), FILE, lateToday)).toEqual({
      problems: [{ file: FILE, message: 'IgnoredVulns X: expired on 2026-11-16' }],
      exceptions: [{ kind: 'IgnoredVulns', id: 'X', package: 'P', reason: 'r', effectiveUntil: '2026-11-16T23:00:00Z' }],
      expiring: [],
    });
  });

  test.each([
    { name: 'today', date: '2026-11-17', days: 0 },
    { name: 'later today, as a date-time', date: '2026-11-17T20:00:00Z', days: 0 },
    { name: '14 days from today', date: '2026-12-01', days: 14 },
  ])('an exception that ends $name is expiring', ({ date, days }) => {
    const message = `IgnoredVulns X: expires on ${date.slice(0, 10)}, ${days} days from today: fix it or renew the exception with a fresh review`;
    expect(auditExceptions(entryUntil(date), FILE, lateToday).expiring).toEqual([{ file: FILE, message }]);
  });

  test.each([
    { name: '15 days from today', date: '2026-12-02' },
    { name: 'yesterday (expired: a problem instead)', date: '2026-11-16' },
  ])('an exception that ends $name is not expiring', ({ date }) => {
    expect(auditExceptions(entryUntil(date), FILE, lateToday).expiring).toEqual([]);
  });
});
