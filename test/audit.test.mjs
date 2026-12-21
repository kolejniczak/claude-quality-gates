import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { worktreeState } from '../runner/worktree-state.mjs';
import { ENTRY, entry, runLines } from './support/command-entry.mjs';
import { GITLEAKS } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { matching } from './support/match.mjs';

/** @typedef {ReturnType<typeof gateRepo>} Repo */

const AUDIT_USAGE = 'usage: /quality-gates:audit';
const AFTER_REFUSAL = 'audit-after takes the state id the audit printed\nusage: commands.mjs audit-after <state id>\n';
const NO_MUTATION = 'not run by the audit: stryker-net, stryker-js (mutation takes long; run /quality-gates:mutate --all)';
const UNCHANGED = 'unchanged: git status is identical to the one before the audit';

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

/** The repo's git status state id, taken apart from the audit. @param {Repo} repo */
const stateOf = (repo) => worktreeState(repo.root).id;

/** Run the audit, and give the state id it printed first. @param {Repo} repo */
const auditId = (repo) => entry(repo.root, ['audit']).stdout.split('\n')[0].slice('git status before  '.length);

/**
 * The whole audit output of an audited repo whose gitleaks run passes, around its inventory lines.
 * @param {Repo} repo @param {string} id the state before @param {string[]} inventory
 */
function passingAudit(repo, id, inventory) {
  const head = repo.git('rev-parse', 'HEAD');
  return [
    `git status before  ${id}`,
    '  ?? docs/new.md',
    `quality-gates manual (report-only: never blocks) in ${resolve(repo.git('rev-parse', '--show-toplevel'))}`,
    `scope   manual: whole repo, root..${head.slice(0, 12)}, 2 commits, 7 files; plus 1 uncommitted file (working tree checked)`,
    matching(new RegExp(`^state {3}commit:${head}\\+dirty:[0-9a-f]{12}$`)),
    matching(/^config {2}[0-9a-f]{12}$/),
    'warning uncommitted: docs/new.md',
    'PASS  gitleaks [Ns, gitleaks 8.30.1]',
    '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
    'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP',
    'report  .metrics/quality-gates/RUN/result.json',
    NO_MUTATION,
    ...inventory,
    `after the audit: node "${ENTRY}" audit-after ${id}`,
    '',
  ];
}

describe('/quality-gates:audit', () => {
  test('records git status, runs the checks on the whole repo without mutation, and lists every marker', () => {
    const repo = auditedRepo();
    const id = stateOf(repo);
    const { status, stdout, stderr } = entry(repo.root, ['audit']);
    expect({ status, stderr, lines: runLines(stdout) }).toEqual({
      status: 0,
      stderr: '',
      lines: passingAudit(repo, id, [
        'crap-allow markers: 1',
        '  app/src/Demo.Core/Slow.cs:1  ceiling 12 — compiler-generated branches',
        'Stryker suppressions: none',
        'mutation exclusions: none',
        'OSV exceptions: none (no osv-scanner.toml)',
      ]),
    });
    // The whole history up to HEAD, not a range from a base.
    expect(repo.calls('gitleaks')[1].slice(0, 3)).toEqual(['git', '--log-opts', repo.git('rev-parse', 'HEAD')]);
  });

  test('the OSV config the repo names is the one listed', () => {
    const repo = auditedRepo();
    repo.configure((config) => {
      config.checks = { ...ONLY_GITLEAKS.checks, 'osv-scanner': { runOn: ['commit'], config: 'sec/osv.toml' } };
    });
    const id = stateOf(repo);
    expect(runLines(entry(repo.root, ['audit']).stdout)).toEqual(
      passingAudit(repo, id, [
        'crap-allow markers: 1',
        '  app/src/Demo.Core/Slow.cs:1  ceiling 12 — compiler-generated branches',
        'Stryker suppressions: none',
        'mutation exclusions: none',
        'OSV exceptions: none (no sec/osv.toml)',
      ]),
    );
  });

  test('the exclusions in the repo\'s criticalPaths are listed, one that matches nothing as a problem', () => {
    const repo = auditedRepo();
    repo.configure((config) => {
      config.criticalPaths = ['!app/src/Demo.Core/Slow.cs', '!web/**'];
    });
    const id = stateOf(repo);
    expect(runLines(entry(repo.root, ['audit']).stdout)).toEqual(
      passingAudit(repo, id, [
        'crap-allow markers: 1',
        '  app/src/Demo.Core/Slow.cs:1  ceiling 12 — compiler-generated branches',
        'Stryker suppressions: none',
        'mutation exclusions in criticalPaths: 2',
        '  !app/src/Demo.Core/Slow.cs  excludes 1 tracked file',
        '  !web/**  PROBLEM matches no tracked file: a typo or a renamed folder?',
        'OSV exceptions: none (no osv-scanner.toml)',
      ]),
    );
  });

  test('with an unusable config, the checks do not run, and the OSV list says it is the default, not the one the checks use', () => {
    const repo = auditedRepo();
    repo.write('.claude/quality-gates.json', '{');
    const id = stateOf(repo);
    const error = ".claude/quality-gates.json is not valid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)";
    expect(entry(repo.root, ['audit'])).toEqual({
      status: 0,
      stderr: '',
      stdout: [
        `git status before  ${id}`,
        '  ?? docs/new.md',
        `quality-gates manual (report-only: never blocks) in ${resolve(repo.git('rev-parse', '--show-toplevel'))}`,
        `ERROR config: ${error}`,
        `BLOCK ${error}`,
        NO_MUTATION,
        'crap-allow markers: 1',
        '  app/src/Demo.Core/Slow.cs:1  ceiling 12 — compiler-generated branches',
        'Stryker suppressions: none',
        'mutation exclusions: unknown (the quality-gates config cannot be loaded)',
        'OSV exceptions: none (no osv-scanner.toml)',
        '  PROBLEM the quality-gates config cannot be loaded, so this is the default osv-scanner.toml, which the checks may not use',
        `after the audit: node "${ENTRY}" audit-after ${id}`,
        '',
      ].join('\n'),
    });
  });

  test('outside a git repo, the audit fails before anything runs: no state, no after line, exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-nogit-'));
    expect(entry(dir, ['audit'])).toEqual({
      status: 2,
      stdout: '',
      stderr: 'git rev-parse --show-toplevel failed (exit 128): fatal: not a git repository (or any of the parent directories): .git\n',
    });
  });

  test.each([
    { name: 'an argument', args: ['audit', '--all'], status: 0, stdout: `audit takes no arguments\n${AUDIT_USAGE}\n` },
    { name: 'audit-after without a state id', args: ['audit-after'], status: 2, stdout: AFTER_REFUSAL },
    { name: 'audit-after with two', args: ['audit-after', 'a', 'b'], status: 2, stdout: AFTER_REFUSAL },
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
    const id = auditId(repo);
    expect(entry(repo.root, ['audit-after', id])).toEqual({ status: 0, stdout: `git status after  ${id}\n  ?? docs/new.md\n${UNCHANGED}\n`, stderr: '' });
  });

  test('a file changed since says so, with the new state, and exits 1', () => {
    const repo = auditedRepo();
    const id = auditId(repo);
    repo.write('docs/new.md', 'changed by the audit\n').write('docs/readme.md', 'edited\n');
    const now = stateOf(repo);
    expect(entry(repo.root, ['audit-after', id])).toEqual({
      status: 1,
      stdout: `git status after  ${now}\n   M docs/readme.md\n  ?? docs/new.md\nCHANGED: git status differs from the one before the audit (${id})\n`,
      stderr: '',
    });
  });

  test('a clean tree shows (clean)', () => {
    const repo = auditedRepo();
    repo.commitAll('all in');
    const id = auditId(repo);
    expect(entry(repo.root, ['audit-after', id]).stdout).toBe(`git status after  ${id}\n  (clean)\n${UNCHANGED}\n`);
  });
});
