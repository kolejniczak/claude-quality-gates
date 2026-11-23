import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ENTRY, entry } from './support/command-entry.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { matching } from './support/match.mjs';

const AUDIT_USAGE = 'usage: /quality-gates:audit';
const AFTER_USAGE = 'usage: commands.mjs audit-after <state id>';
const STATE_ID = /^[0-9a-f]{12}$/;

/** Every check a .NET repo runs in a manual run, but gitleaks, moved to commit mode only. */
const ONLY_GITLEAKS = {
  checks: Object.fromEntries(['dotnet-tests', 'crap', 'jscpd', 'codescene', 'osv-scanner'].map((name) => [name, { runOn: ['commit'] }])),
};

/**
 * A gate repo whose only manual check is a clean fake gitleaks, with a crap-allow marker in its
 * source and an uncommitted file, so git status has an entry.
 */
function auditedRepo() {
  const repo = gateRepo({ tools: { gitleaks: GITLEAKS.clean }, config: ONLY_GITLEAKS });
  repo.write('app/src/Demo.Core/Slow.cs', '// crap-allow: 12 — compiler-generated branches\nclass Slow {}\n');
  repo.commitAll('slow');
  repo.write('docs/new.md', 'new\n');
  return repo;
}

/** The audit's output as lines, with durations and the run folder's timestamp blanked. @param {string} stdout */
const blanked = (stdout) => stdout.replace(/\[\d+\.\ds,/g, '[Ns,').replace(/quality-gates\/[\w-]+-manual\//g, 'quality-gates/RUN/').split('\n');

describe('/quality-gates:audit', () => {
  test('records git status, runs the checks on the whole repo without mutation, and lists every marker', () => {
    const repo = auditedRepo();
    const head = repo.git('rev-parse', 'HEAD');
    const top = resolve(repo.git('rev-parse', '--show-toplevel'));
    const { status, stdout, stderr } = entry(repo.root, ['audit']);
    const lines = blanked(stdout);
    const id = lines[0].slice('git status before  '.length);
    expect(id).toMatch(STATE_ID);
    expect({ status, stderr, lines }).toEqual({
      status: 0,
      stderr: '',
      lines: [
        `git status before  ${id}`,
        '  ?? docs/new.md',
        `quality-gates manual (report-only: never blocks) in ${top}`,
        `scope   manual: whole repo, root..${head.slice(0, 12)}, 2 commits, 7 files; plus 1 uncommitted file (working tree checked)`,
        matching(new RegExp(`^state {3}commit:${head}\\+dirty:[0-9a-f]{12}$`)),
        matching(/^config {2}[0-9a-f]{12}$/),
        'warning uncommitted: docs/new.md',
        'PASS  gitleaks [Ns, gitleaks 8.30.1]',
        '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
        'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP',
        'report  .metrics/quality-gates/RUN/result.json',
        'not run by the audit: stryker-net, stryker-js (mutation takes long; run /quality-gates:mutate --all)',
        'crap-allow markers: 1',
        '  app/src/Demo.Core/Slow.cs:1  ceiling 12 — compiler-generated branches',
        'Stryker suppressions: none',
        'OSV exceptions: none (no osv-scanner.toml)',
        `after the audit: node "${ENTRY}" audit-after ${id}`,
        '',
      ],
    });
    // The whole history up to HEAD, not a range from a base.
    expect(repo.calls('gitleaks')[1].slice(0, 3)).toEqual(['git', '--log-opts', head]);
  });

  test('the OSV config the repo names is the one listed', () => {
    const repo = auditedRepo();
    repo.configure((config) => {
      config.checks = { ...ONLY_GITLEAKS.checks, 'osv-scanner': { runOn: ['commit'], config: 'sec/osv.toml' } };
    });
    expect(blanked(entry(repo.root, ['audit']).stdout).at(-3)).toBe('OSV exceptions: none (no sec/osv.toml)');
  });

  test.each([
    { name: 'an argument', args: ['audit', '--all'], status: 0, stdout: `audit takes no arguments\n${AUDIT_USAGE}\n` },
    { name: 'audit-after without a state id', args: ['audit-after'], status: 2, stdout: `audit-after takes the state id the audit printed\n${AFTER_USAGE}\n` },
    { name: 'audit-after with two', args: ['audit-after', 'a', 'b'], status: 2, stdout: `audit-after takes the state id the audit printed\n${AFTER_USAGE}\n` },
  ])('$name is refused with the usage, and nothing runs', ({ args, status, stdout }) => {
    // audit is report-only like check and mutate; audit-after is Claude's, and a usage error exits 2.
    const repo = auditedRepo();
    expect(entry(repo.root, args)).toEqual({ status, stdout, stderr: '' });
    expect(repo.calls('gitleaks')).toEqual([]);
  });
});

describe('audit-after: git status after the audit', () => {
  test('the same state shows the same entries and says it is unchanged', () => {
    const repo = auditedRepo();
    const id = entry(repo.root, ['audit']).stdout.split('\n')[0].slice('git status before  '.length);
    expect(entry(repo.root, ['audit-after', id])).toEqual({
      status: 0,
      stdout: `git status after  ${id}\n  ?? docs/new.md\nunchanged: git status is identical to the one before the audit\n`,
      stderr: '',
    });
  });

  test('a file changed since says so, with the new state, and exits 1', () => {
    const repo = auditedRepo();
    const id = entry(repo.root, ['audit']).stdout.split('\n')[0].slice('git status before  '.length);
    repo.write('docs/new.md', 'changed by the audit\n').write('docs/readme.md', 'edited\n');
    const after = entry(repo.root, ['audit-after', id]);
    const now = after.stdout.split('\n')[0].slice('git status after  '.length);
    expect(now).toMatch(STATE_ID);
    expect(after).toEqual({
      status: 1,
      stdout: `git status after  ${now}\n   M docs/readme.md\n  ?? docs/new.md\nCHANGED: git status differs from the one before the audit (${id})\n`,
      stderr: '',
    });
  });

  test('a clean tree shows (clean)', () => {
    const repo = auditedRepo();
    repo.commitAll('all in');
    const id = entry(repo.root, ['audit']).stdout.split('\n')[0].slice('git status before  '.length);
    expect(entry(repo.root, ['audit-after', id]).stdout).toBe(`git status after  ${id}\n  (clean)\nunchanged: git status is identical to the one before the audit\n`);
  });
});
