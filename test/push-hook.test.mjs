import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { GITLEAKS, MANIFEST, mutant, strykerNet } from './support/fake-tools.mjs';
import { gateRepo } from './support/gate-repo.mjs';
import { bashInput, elsewhere, entry, hook } from './support/hook-entry.mjs';

/** The push checks a dotnet repo runs besides gitleaks. */
const OTHER_PUSH_CHECKS = ['dotnet-tests', 'crap', 'jscpd', 'codescene', 'semgrep', 'osv-scanner', 'stryker-net'];

/**
 * A config whose push checks are gitleaks and `on`; the others run only in manual mode, so a run
 * is fast and its outcome is the fakes'.
 * @param {string[]} [on] @param {Record<string, unknown>} [more]
 */
const pushConfig = (on = [], more = {}) => ({
  baseBranch: 'main',
  criticalPaths: ['app/src/Demo.Core/**'],
  checks: Object.fromEntries(OTHER_PUSH_CHECKS.filter((name) => !on.includes(name)).map((name) => [name, { runOn: ['manual'] }])),
  ...more,
});

/**
 * A gate repo on a branch `feature` with one commit over main that changes `file`; with an
 * upstream, main is feature's upstream.
 * @param {{ tools: Record<string, string>, config?: Record<string, unknown>, upstream?: boolean, file?: string }} o
 */
function pushRepo({ tools, config = pushConfig(), upstream = true, file = 'app/src/Demo.Core/Calc.cs' }) {
  const repo = gateRepo({ tools, config });
  repo.write('app/dotnet-tools.json', MANIFEST);
  const base = repo.commitAll('pin stryker');
  repo.git('checkout', '-q', '-b', 'feature');
  repo.write(file, '// changed\n'.repeat(20));
  const head = repo.commitAll('change');
  if (upstream) repo.git('branch', '-q', '--set-upstream-to=main');
  return { repo, base, head, top: resolve(repo.git('rev-parse', '--show-toplevel')) };
}

/** @typedef {ReturnType<typeof pushRepo>} PushRun */

/** The runner's first lines for a push run of one commit and one file. @param {PushRun} run @param {string} from */
const runLines = ({ top, base, head }, from) => [
  `quality-gates push in ${top}`,
  `scope   push: ${from}, ${base.slice(0, 12)}..${head.slice(0, 12)}, 1 commit, 1 file`,
  `state   commit:${head}`,
  'config  HASH',
];

const REPORT = 'report  .metrics/quality-gates/RUN/result.json';
const GITLEAKS_PASS = ['PASS  gitleaks [Ns, gitleaks 8.30.1]', '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json'];
/** The fake leak, the verdict and the report path. */
const GITLEAKS_LEAK = [
  'FAIL  gitleaks [Ns, gitleaks 8.30.1]',
  '      app/src/Demo.Core/Keys.cs:3  aws-access-token: AWS key (uncommitted)',
  '      report: .metrics/quality-gates/RUN/gitleaks/gitleaks.json',
  'BLOCK 0 PASS, 1 FAIL, 0 ERROR, 0 SKIP',
  REPORT,
];

/** The hook's whole answer when the push goes ahead with these lines. @param {string[]} lines */
const allowed = (lines) => ({ status: 0, stdout: `${JSON.stringify({ systemMessage: lines.join('\n') })}\n`, stderr: '' });
/** The hook's whole answer when it blocks the push with these lines. @param {string[]} lines */
const blocked = (lines) => ({ status: 2, stdout: '', stderr: ['quality-gates blocked this push.', ...lines, ''].join('\n') });
/** The hook's whole answer when it refuses the push. @param {string} reason */
const refused = (reason) => ({ status: 2, stdout: '', stderr: `quality-gates refused this push: ${reason}\n` });

describe('a push', () => {
  test('that passes the push checks goes ahead, and the scope (@{u}..HEAD) is shown', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    expect(await hook(bashInput('git push', run.repo.root))).toEqual(allowed([...runLines(run, '@{u}..HEAD'), ...GITLEAKS_PASS, 'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP', REPORT]));
    expect(run.repo.lastCall('gitleaks').slice(0, 3)).toEqual(['git', '--log-opts', `${run.base}..${run.head}`]);
  });

  test('that passes gives the same answer from the entry script, run from a fresh directory', () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    expect(entry(bashInput('git push', run.repo.root))).toEqual(allowed([...runLines(run, '@{u}..HEAD'), ...GITLEAKS_PASS, 'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP', REPORT]));
  });

  test('that fails a check is blocked, with the scope and the failing check in the reason', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.leak } });
    expect(await hook(bashInput('git push origin feature', run.repo.root))).toEqual(blocked([...runLines(run, '@{u}..HEAD'), ...GITLEAKS_LEAK]));
  });

  test('with no upstream checks from the merge-base with baseBranch', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean }, upstream: false });
    expect(await hook(bashInput('git push -u origin HEAD', run.repo.root))).toEqual(
      allowed([...runLines(run, 'merge-base with main'), ...GITLEAKS_PASS, 'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP', REPORT]),
    );
  });

  test.each([
    {
      name: 'whose scope cannot be computed',
      repo: () => pushRepo({ tools: { gitleaks: GITLEAKS.clean }, upstream: false, config: pushConfig([], { baseBranch: 'unrelated' }) }),
      /** @param {PushRun} run */
      spoil: (run) => {
        run.repo.git('checkout', '-q', '--orphan', 'unrelated');
        const unrelated = run.repo.commitAll('unrelated history');
        run.repo.git('checkout', '-q', 'feature');
        return `No merge-base between ${unrelated.slice(0, 12)} and ${run.head.slice(0, 12)}.`;
      },
    },
    {
      name: 'with uncommitted changes in gated paths',
      repo: () => pushRepo({ tools: { gitleaks: GITLEAKS.clean } }),
      /** @param {PushRun} run */
      spoil: (run) => {
        run.repo.write('app/src/Demo.Core/Calc.cs', 'not committed\n');
        return 'Gated paths have uncommitted changes, so the checks would not see what is pushed. Commit or stash them first. unstaged changes: app/src/Demo.Core/Calc.cs';
      },
    },
  ])('$name is blocked, naming the cause, and nothing is checked', async ({ repo, spoil }) => {
    const run = repo();
    const why = spoil(run);
    expect(await hook(bashInput('git push', run.repo.root))).toEqual(blocked([`quality-gates push in ${run.top}`, `ERROR scope: ${why}`, `BLOCK ${why}`]));
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('of a ref that is not HEAD is refused, since the gate checks the commits HEAD adds', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    expect(await hook(bashInput('git push origin main', run.repo.root))).toEqual(
      refused(`\`git push\` sends main, which is not HEAD in ${run.top}, so the gate cannot check what is pushed: it checks the commits HEAD adds. Check out main and push from there.`),
    );
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('of a ref that names no commit is refused', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    expect(await hook(bashInput('git push origin nosuch', run.repo.root))).toEqual(
      refused(`\`git push\` sends nosuch, which is not HEAD in ${run.top}, so the gate cannot check what is pushed: it checks the commits HEAD adds. Check out nosuch and push from there.`),
    );
  });

  test.each([
    ['push.default', 'matching'],
    ['remote.origin.push', 'refs/heads/*:refs/heads/*'],
    ['remote.origin.mirror', 'true'],
  ])('from a repo whose git config sets %s %s is refused, and nothing is checked', async (key, value) => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    run.repo.git('config', key, value);
    expect(await hook(bashInput('git push', run.repo.root))).toEqual(
      refused(
        `the git config of ${run.top} sets ${key} ${value}, so \`git push\` sends more than HEAD and the gate cannot check what is pushed: it checks the commits HEAD adds. Unset it (\`git config --unset ${key}\`) to push through the gate.`,
      ),
    );
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('after a commit in the same line is refused, and nothing is checked', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    expect(await hook(bashInput('git commit -m x && git push', run.repo.root))).toEqual(
      refused(
        '`git commit` runs before `git push` in this command, so the gate would check commits that are not the ones pushed. Run `git commit` on its own first, then `git push`.',
      ),
    );
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('in a line that cannot be read reliably is gated in the working directory anyway', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.leak } });
    expect(await hook(bashInput('bash -c "git push"', run.repo.root))).toEqual(
      blocked(['quality-gates cannot read this command reliably (git run through bash), so it gates the working directory.', ...runLines(run, '@{u}..HEAD'), ...GITLEAKS_LEAK]),
    );
  });

  test('and a commit in a line that cannot be read reliably are both gated, and the push refuses the staged change', async () => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.clean } });
    run.repo.write('app/src/Demo.Core/New.cs', 'class New {}\n');
    run.repo.git('add', 'app/src/Demo.Core/New.cs');
    const tree = run.repo.git('write-tree');
    const why =
      'Gated paths have uncommitted changes, so the checks would not see what is pushed. Commit or stash them first. unstaged changes: app/src/Demo.Core/New.cs';
    expect(await hook(bashInput('bash -c "git commit -m x && git push"', run.repo.root))).toEqual({
      status: 2,
      stdout: '',
      stderr: [
        'quality-gates blocked this commit and push.',
        'quality-gates cannot read this command reliably (git run through bash), so it gates the working directory.',
        `quality-gates commit in ${run.top}`,
        `scope   commit: staged changes (index), 1 file, tree ${tree.slice(0, 12)}`,
        `state   index:${tree}`,
        'config  HASH',
        ...GITLEAKS_PASS,
        'PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP',
        REPORT,
        `quality-gates push in ${run.top}`,
        `ERROR scope: ${why}`,
        `BLOCK ${why}`,
        '',
      ].join('\n'),
    });
  });

  test.each([['git push --dry-run'], ['git stash push'], ['git push origin --delete old']])('%j sends no commits: it passes through and runs nothing', async (command) => {
    const run = pushRepo({ tools: { gitleaks: GITLEAKS.leak } });
    expect(await hook(bashInput(command, run.repo.root))).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(run.repo.calls('gitleaks')).toEqual([]);
  });

  test('outside any git repo blocks, naming the directory', async () => {
    const dir = elsewhere();
    expect(await hook(bashInput('git push', dir))).toEqual({
      status: 2,
      stdout: '',
      stderr: `quality-gates blocked this push: ${dir} is not in a git work tree, so the gate cannot tell which repo it pushes from.\n`,
    });
  });
});

describe('mutation in a push', () => {
  const tools = { gitleaks: GITLEAKS.clean, 'dotnet-stryker': strykerNet({ mutants: [mutant('Killed')] }) };
  const config = pushConfig(['stryker-net']);

  test('runs on the critical-path files the push changes', async () => {
    const run = pushRepo({ tools, config });
    expect(await hook(bashInput('git push', run.repo.root))).toEqual(
      allowed([
        ...runLines(run, '@{u}..HEAD'),
        ...GITLEAKS_PASS,
        'PASS  stryker-net [Ns, dotnet-stryker 5.0.0]',
        '      report: .metrics/quality-gates/RUN/stryker-net/stryker/reports/mutation-report.json',
        'PASS  2 PASS, 0 FAIL, 0 ERROR, 0 SKIP',
        REPORT,
      ]),
    );
    expect(run.repo.lastCall('dotnet-stryker').filter((_, i, a) => a[i - 1] === '-m')).toEqual(['**/app/src/Demo.Core/Calc.cs']);
  });

  test('is skipped, with the reason, when the push changes no critical path', async () => {
    const run = pushRepo({ tools, config, file: 'docs/readme.md' });
    expect(await hook(bashInput('git push', run.repo.root))).toEqual(
      allowed([
        ...runLines(run, '@{u}..HEAD'),
        ...GITLEAKS_PASS,
        'SKIP  stryker-net [Ns, dotnet-stryker 5.0.0]',
        '      skipped: no critical-path source file changed in the .NET stack',
        'PASS  1 PASS, 0 FAIL, 0 ERROR, 1 SKIP',
        REPORT,
      ]),
    );
    expect(run.repo.calls('dotnet-stryker')).toEqual([]);
  });
});

describe('a check that cannot give a verdict is ERROR and blocks the push (DoD 7)', () => {
  test.each([
    { name: 'a timeout', gitleaks: { tool: GITLEAKS.slow, timeoutSeconds: 1 }, error: 'gitleaks timed out after 1s: COMMAND', took: '[Ns]' },
    { name: 'a missing tool', gitleaks: { command: ['/no/such/dir/gitleaks'] }, error: 'gitleaks is not installed (not found on PATH). Install: INSTALL', took: '[Ns]' },
    { name: 'an unreadable report', gitleaks: { tool: GITLEAKS.garbage }, error: 'commits scan: gitleaks report cannot be read: REASON', took: '[Ns, gitleaks 8.30.1]' },
  ])('$name', async ({ gitleaks, error, took }) => {
    /** @type {Record<string, string>} */
    const tools = gitleaks.tool ? { gitleaks: gitleaks.tool } : {};
    const config = pushConfig([], {
      checks: { ...pushConfig().checks, gitleaks: gitleaks.timeoutSeconds ? { timeoutSeconds: gitleaks.timeoutSeconds } : {} },
      ...(gitleaks.command ? { tools: { gitleaks: { command: gitleaks.command } } } : {}),
    });
    const run = pushRepo({ tools, config });
    const result = await hook(bashInput('git push', run.repo.root));
    expect({ ...result, stderr: blankError(result.stderr) }).toEqual(
      blocked([...runLines(run, '@{u}..HEAD'), `ERROR gitleaks ${took}`, `      error: ${error}`, 'BLOCK 0 PASS, 0 FAIL, 1 ERROR, 0 SKIP', REPORT]),
    );
  });
});

/**
 * The parts of an ERROR that change from run to run or name this machine: a duration with no tool version, the
 * command line, the install command, the parser's reason.
 * @param {string} text
 */
const blankError = (text) =>
  text
    .replace(/\[\d+\.\ds\]/g, '[Ns]')
    .replace(/(timed out after 1s: ).*/, '$1COMMAND')
    .replace(/(Install: ).*/, '$1INSTALL')
    .replace(/(report cannot be read: ).*/, '$1REASON');
