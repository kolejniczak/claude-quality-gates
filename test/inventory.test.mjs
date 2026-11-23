import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { inventory, inventoryLines } from '../runner/inventory.mjs';
import { makeRepo } from './support/git-repo.mjs';

const TODAY = new Date('2026-11-23T10:00:00Z');
const NO_REASON = 'crap-allow marker gives no reason: use // crap-allow: <score> — <reason>';
const BLANKET = 'Stryker suppression disables all mutators; name the ones that cannot be killed';

/** A repo with every kind of marker, suppression and exception, sound and not, plus files that must be left out. */
function markedRepo() {
  const repo = makeRepo('qg-inventory-');
  repo.write('.gitignore', 'node_modules/\n');
  repo.write('app/src/Run.cs', [
    'class Run {',
    '  // crap-allow: 12 — compiler-generated branches in the async state machine',
    '  async Task RunAsync() {}',
    '  // crap-allow: 11',
    '  void Other() {}',
    '  // Stryker disable once Statement : the log line has no observable effect',
    '  Log();',
    '}',
  ].join('\n'));
  repo.write('web/src/view.ts', '// Stryker disable next-line all: lazy\nexport const a = 1;\n// crap-allow: 14 - legacy parser\n');
  repo.write('web/src/view.test.ts', '// crap-allow: 99 — a test file is not scored\n// Stryker disable next-line all\n');
  repo.write('node_modules/x/index.js', '// Stryker disable next-line all\n');
  repo.write('osv-scanner.toml', [
    '[[IgnoredVulns]]',
    'id = "GHSA-aaaa"',
    '# package: npm/lodash',
    'reason = "not reachable: we never call template()"',
    'effectiveUntil = 2027-01-31',
    '',
    '[[IgnoredVulns]]',
    'id = "GHSA-bbbb"',
    '# package: NuGet/Old',
    'reason = "waiting on upstream"',
    'effectiveUntil = 2026-10-01',
    '',
  ].join('\n'));
  repo.commitAll('base');
  repo.write('web/src/new.ts', '// Stryker disable next-line ConditionalExpression: an uncommitted file counts too\n');
  return repo;
}

describe('inventory: every marker, suppression and exception in the repo', () => {
  test('lists each one with its place and reason, and the problem of each broken one; test files, ignored files and markers outside .NET are left out', () => {
    const repo = markedRepo();
    expect(inventory(repo.root, TODAY)).toEqual({
      markers: [
        { file: 'app/src/Run.cs', line: 2, ceiling: 12, reason: 'compiler-generated branches in the async state machine' },
        { file: 'app/src/Run.cs', line: 4, ceiling: 11, reason: '', problem: NO_REASON },
      ],
      suppressions: [
        { file: 'app/src/Run.cs', line: 6, mutators: ['Statement'], reason: 'the log line has no observable effect' },
        { file: 'web/src/new.ts', line: 1, mutators: ['ConditionalExpression'], reason: 'an uncommitted file counts too' },
        { file: 'web/src/view.ts', line: 1, mutators: [], reason: '', problem: BLANKET },
      ],
      osv: {
        file: 'osv-scanner.toml',
        found: true,
        exceptions: [
          { kind: 'IgnoredVulns', id: 'GHSA-aaaa', package: 'npm/lodash', reason: 'not reachable: we never call template()', effectiveUntil: '2027-01-31' },
          { kind: 'IgnoredVulns', id: 'GHSA-bbbb', package: 'NuGet/Old', reason: 'waiting on upstream', effectiveUntil: '2026-10-01' },
        ],
        problems: ['IgnoredVulns GHSA-bbbb: expired on 2026-10-01'],
      },
    });
  });

  test('the lines show the same, one per entry, under a count', () => {
    const repo = markedRepo();
    expect(inventoryLines(inventory(repo.root, TODAY))).toEqual([
      'crap-allow markers: 2',
      '  app/src/Run.cs:2  ceiling 12 — compiler-generated branches in the async state machine',
      `  app/src/Run.cs:4  PROBLEM ${NO_REASON}`,
      'Stryker suppressions: 3',
      '  app/src/Run.cs:6  Statement — the log line has no observable effect',
      '  web/src/new.ts:1  ConditionalExpression — an uncommitted file counts too',
      `  web/src/view.ts:1  PROBLEM ${BLANKET}`,
      'OSV exceptions in osv-scanner.toml: 2',
      '  GHSA-aaaa  npm/lodash  until 2027-01-31 — not reachable: we never call template()',
      '  GHSA-bbbb  NuGet/Old  until 2026-10-01 — waiting on upstream',
      '  PROBLEM IgnoredVulns GHSA-bbbb: expired on 2026-10-01',
    ]);
  });

  test('a repo with none of them says so, and names the OSV config it looked for', () => {
    const repo = makeRepo('qg-inventory-');
    repo.write('src/app.ts', 'export const one = 1;\n');
    repo.commitAll('base');
    const found = inventory(repo.root, TODAY, 'security/osv.toml');
    expect(found).toEqual({ markers: [], suppressions: [], osv: { file: 'security/osv.toml', found: false, exceptions: [], problems: [] } });
    expect(inventoryLines(found)).toEqual([
      'crap-allow markers: none',
      'Stryker suppressions: none',
      'OSV exceptions: none (no security/osv.toml)',
    ]);
  });

  test('a tracked file deleted from the working tree is not read', () => {
    const repo = markedRepo();
    rmSync(join(repo.root, 'app/src/Run.cs'));
    const found = inventory(repo.root, TODAY);
    expect({ markers: found.markers, suppressedIn: found.suppressions.map((s) => s.file) }).toEqual({ markers: [], suppressedIn: ['web/src/new.ts', 'web/src/view.ts'] });
  });

  test('an OSV config that cannot be parsed is a problem, not an empty list', () => {
    const repo = makeRepo('qg-inventory-');
    repo.write('osv-scanner.toml', 'IgnoredVulns = [\n');
    repo.commitAll('base');
    const found = inventory(repo.root, TODAY);
    expect(found.osv).toEqual({ file: 'osv-scanner.toml', found: true, exceptions: [], problems: ['osv-scanner.toml cannot be read: line 1: unsupported value ['] });
    expect(inventoryLines(found)).toEqual([
      'crap-allow markers: none',
      'Stryker suppressions: none',
      'OSV exceptions in osv-scanner.toml: 0',
      '  PROBLEM osv-scanner.toml cannot be read: line 1: unsupported value [',
    ]);
  });
});
