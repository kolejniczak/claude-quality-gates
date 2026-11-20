import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { auditExceptions } from '../runner/checks/osv-exceptions.mjs';
import { osvTool } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';

// Characterisation tests for runner/checks/osv-scanner.mjs and osv-exceptions.mjs: the exit-code
// branches of the run, the report reading and the exception audit, with whole values pinned. The happy paths are in
// gates.test.mjs.

const NOW = new Date('2026-11-17T12:00:00Z');
const FILE = 'osv-scanner.toml';

/**
 * Run the osv-scanner check in a fresh repo, with `config` as osv-scanner.toml when given.
 * @param {NonNullable<Parameters<typeof osvTool>[0]> & { config?: string }} options
 */
async function runOsv(options) {
  const repo = gateRepo({ tools: { 'osv-scanner': osvTool(options) } });
  if (options.config !== undefined) repo.write(FILE, options.config);
  const { result } = await repo.gate(['--mode', 'manual', '--only', 'osv-scanner'], { now: NOW });
  const runs = readdirSync(join(repo.root, '.metrics', 'quality-gates')).filter((n) => n.endsWith('-manual'));
  expect(runs).toHaveLength(1);
  return { result: result('osv-scanner'), reportPath: `.metrics/quality-gates/${runs[0]}/osv-scanner/osv-scanner.json` };
}

/** A report of one lock file with these packages. @param {unknown[]} packages */
const lockReport = (...packages) => ({ results: [{ source: { path: 'packages.lock.json' }, packages }] });

const NEWTONSOFT = { name: 'Newtonsoft.Json', version: '12.0.1', ecosystem: 'NuGet' };

describe('osv-scanner check: exit codes', () => {
  test.each([
    { name: 'an unknown exit code, with stderr', code: 2, stderr: 'boom\n', stdout: 'ignored\n', error: 'osv-scanner exited 2: boom' },
    { name: 'an unknown exit code, falling back to stdout', code: 3, stdout: 'out\n', error: 'osv-scanner exited 3: out' },
    { name: 'exit 1 with no vulnerable package', code: 1, error: 'osv-scanner exited 1 but its report lists 0 vulnerable package(s)' },
    {
      name: 'exit 0 with a vulnerable package',
      report: lockReport({ package: NEWTONSOFT, groups: [{ ids: ['GHSA-1'] }] }),
      error: 'osv-scanner exited 0 but its report lists 1 vulnerable package(s)',
    },
  ])('$name is ERROR', async ({ error, ...options }) => {
    const { result, reportPath } = await runOsv(options);
    expect(result).toMatchObject({
      status: 'ERROR',
      error,
      toolVersion: 'osv-scanner 2.7.1',
      reportPath,
      details: { config: null, exceptions: [] },
      findings: [],
    });
  });
});

describe('osv-scanner check: a config it cannot read', () => {
  test('is ERROR before the tool runs, with no tool version or report', async () => {
    const { result } = await runOsv({ config: 'IgnoredVulns = [\n' });
    expect(result).toMatchObject({ status: 'ERROR', error: 'osv-scanner.toml cannot be read: line 1: unsupported value [', toolVersion: null, reportPath: null, findings: [] });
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

describe('osv-scanner check: a report it cannot read', () => {
  const CANNOT = 'osv-scanner report cannot be read: ';
  const BAD = `${CANNOT}a result with a malformed source, package, group or vulnerability: `;
  const long = 'x'.repeat(300);
  test.each([
    { name: 'a report that is not JSON', text: 'not json', error: `${CANNOT}Unexpected token 'o', "not json" is not valid JSON` },
    { name: 'a report that is not an object', text: 'null', error: `${CANNOT}no results array` },
    { name: 'a report without results', report: {}, error: `${CANNOT}no results array` },
    { name: 'results that is not a list', report: { results: {} }, error: `${CANNOT}no results array` },
    { name: 'a source path that is not a string', report: { results: [{ source: { path: 5 } }] }, error: `${BAD}{"source":{"path":5}}` },
    { name: 'packages that is not a list', report: { results: [{ packages: {} }] }, error: `${BAD}{"packages":{}}` },
    { name: 'a package name that is not a string', report: lockReport({ package: { name: 1 } }), error: `${BAD}{"source":{"path":"packages.lock.json"},"packages":[{"package":{"name":1}}]}` },
    { name: 'group ids that are not strings', report: lockReport({ groups: [{ ids: [1] }] }), error: `${BAD}{"source":{"path":"packages.lock.json"},"packages":[{"groups":[{"ids":[1]}]}]}` },
    { name: 'a vulnerability without an id', report: lockReport({ vulnerabilities: [{}] }), error: `${BAD}{"source":{"path":"packages.lock.json"},"packages":[{"vulnerabilities":[{}]}]}` },
    {
      name: 'a bad result after a good one, cut to 200 characters',
      report: { results: [{}, { packages: [{ package: { name: long, version: 1 } }] }] },
      error: `${BAD}{"packages":[{"package":{"name":"${'x'.repeat(167)}`,
    },
  ])('$name is ERROR', async ({ error, ...options }) => {
    const { result, reportPath } = await runOsv(options);
    expect(result).toMatchObject({ status: 'ERROR', error, toolVersion: 'osv-scanner 2.7.1', reportPath, details: { config: null, exceptions: [] }, findings: [] });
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
    expect(auditExceptions(toml, FILE, NOW)).toEqual({ problems: problems.map((message) => ({ file: FILE, message })), exceptions });
  });

  test('a date earlier today is not expired; yesterday is, measured in UTC', () => {
    const toml = (/** @type {string} */ date) => `[[IgnoredVulns]]\nid = "X"\n# package: P\nreason = "r"\neffectiveUntil = ${date}\n`;
    const lateToday = new Date('2026-11-17T23:59:59Z');
    expect(auditExceptions(toml('2026-11-17'), FILE, lateToday).problems).toEqual([]);
    expect(auditExceptions(toml('2026-11-16T23:00:00Z'), FILE, lateToday)).toEqual({
      problems: [{ file: FILE, message: 'IgnoredVulns X: expired on 2026-11-16' }],
      exceptions: [{ kind: 'IgnoredVulns', id: 'X', package: 'P', reason: 'r', effectiveUntil: '2026-11-16T23:00:00Z' }],
    });
  });
});
