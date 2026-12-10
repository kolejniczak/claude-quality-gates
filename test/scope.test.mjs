import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ScopeError, resolveScope } from '../runner/scope.mjs';
import { lines, makeRepo } from './support/git-repo.mjs';
import { anyOf } from './support/match.mjs';
import { canSymlink } from './support/symlinks.mjs';

const GATED = ['app'];

/** A repo with app/a.cs (10 lines) and docs/readme.md committed on main. */
function baseRepo() {
  const repo = makeRepo();
  repo.write('app/a.cs', lines(10)).write('docs/readme.md', 'hello\n');
  repo.commitAll('base');
  return repo;
}

/** @param {string} text @param {number} n @param {string} replacement */
const replaceLine = (text, n, replacement) =>
  text
    .split('\n')
    .map((l, i) => (i === n - 1 ? replacement : l))
    .join('\n');

describe('commit scope: the index', () => {
  test('reports staged lines and identifies the staged snapshot by its tree hash', () => {
    const repo = baseRepo();
    repo.write('app/a.cs', replaceLine(lines(10), 4, 'changed'));
    repo.git('add', 'app/a.cs');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED });
    expect(scope.changes).toEqual({ 'app/a.cs': [4] });
    expect(scope.stateId).toBe(`index:${repo.git('write-tree')}`);
    expect(scope.description).toMatch(/staged changes \(index\), 1 file/);
  });

  test('refuses when a gated path has unstaged changes', () => {
    const repo = baseRepo();
    repo.write('app/a.cs', replaceLine(lines(10), 4, 'staged'));
    repo.git('add', 'app/a.cs');
    repo.write('app/a.cs', replaceLine(lines(10), 4, 'then edited again'));
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED })).toThrow(ScopeError);
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED })).toThrow(/app\/a\.cs/);
  });

  test('refuses when a gated path has an untracked file', () => {
    const repo = baseRepo();
    repo.write('app/new.cs', 'x\n');
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED })).toThrow(/untracked.*app\/new\.cs/s);
  });

  test('allows unstaged changes outside the gated paths', () => {
    const repo = baseRepo();
    repo.write('docs/readme.md', 'edited\n');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED });
    expect(scope.changes).toEqual({});
  });

  test('works for the first commit of a repository', () => {
    const repo = makeRepo();
    repo.write('app/a.cs', lines(3));
    repo.git('add', '-A');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED });
    expect(scope.changes).toEqual({ 'app/a.cs': [1, 2, 3] });
  });

  test('lists a staged deletion as deleted', () => {
    const repo = baseRepo();
    repo.git('rm', '-q', 'app/a.cs');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'commit', gatedPaths: GATED });
    expect(scope.changes).toEqual({});
    expect(scope.deleted).toEqual(['app/a.cs']);
  });
});

describe('push scope', () => {
  test('is @{u}..HEAD when the branch has an upstream', () => {
    const origin = makeRepo('qg-origin-');
    origin.git('config', 'receive.denyCurrentBranch', 'ignore');
    const repo = baseRepo();
    repo.git('remote', 'add', 'origin', origin.root);
    repo.git('push', '-q', '-u', 'origin', 'main');
    repo.write('app/a.cs', replaceLine(lines(10), 7, 'pushed next'));
    const head = repo.commitAll('second');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.via).toBe('upstream');
    expect(scope.changes).toEqual({ 'app/a.cs': [7] });
    expect(scope.commits).toEqual({ base: anyOf(String), head, count: 1 });
    expect(scope.stateId).toBe(`commit:${head}`);
    expect(scope.description).toContain('@{u}..HEAD');
  });

  test('falls back to the merge-base with the base branch when there is no upstream', () => {
    const repo = baseRepo();
    const base = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 2, 'feature'));
    repo.commitAll('feature');
    repo.git('checkout', '-q', 'main');
    repo.write('docs/readme.md', 'main moved on\n');
    repo.commitAll('main moves');
    repo.git('checkout', '-q', 'feature');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.via).toBe('merge-base');
    expect(scope.commits?.base).toBe(base);
    expect(scope.changes).toEqual({ 'app/a.cs': [2] });
    expect(scope.description).toMatch(/merge-base with main/);
  });

  test('uses the configured base branch', () => {
    const repo = baseRepo();
    repo.git('branch', 'develop');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 9, 'feature'));
    repo.commitAll('feature');
    repo.git('branch', '-D', 'main');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED, baseBranch: 'develop' });
    expect(scope.description).toMatch(/merge-base with develop/);
    expect(scope.changes).toEqual({ 'app/a.cs': [9] });
  });

  test('widens to the whole history when no base branch exists', () => {
    const repo = makeRepo();
    repo.git('checkout', '-q', '-b', 'orphan');
    repo.write('app/a.cs', lines(2));
    repo.commitAll('only');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.via).toBe('root');
    expect(scope.changes).toEqual({ 'app/a.cs': [1, 2] });
    expect(scope.description).toMatch(/whole history/);
  });

  test('blocks when the scope cannot be computed: no commit yet', () => {
    const repo = makeRepo();
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED })).toThrow(ScopeError);
  });

  test('blocks outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qg-nogit-'));
    expect(() => resolveScope({ repoRoot: dir, mode: 'push', gatedPaths: GATED })).toThrow(ScopeError);
  });

  test('refuses uncommitted changes in gated paths: the checks would not see what is pushed', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 5, 'uncommitted'));
    repo.write('app/b.cs', 'new\n');
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED })).toThrow(
      /unstaged changes: app\/a\.cs.*untracked files: app\/b\.cs/s,
    );
  });

  test('checks the commits only, not uncommitted changes outside gated paths', () => {
    const repo = baseRepo();
    const head = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('docs/readme.md', 'uncommitted\n');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.changes).toEqual({});
    expect(scope.stateId).toBe(`commit:${head}`);
  });

  test('counts a pure deletion as a change at the line where it happened', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', lines(10).split('\n').filter((_, i) => i !== 5).join('\n'));
    repo.commitAll('delete line 6');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.changes['app/a.cs']).toEqual([5, 6]);
  });

  test('lists a deleted file in deleted, not in changes, and counts it', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    repo.git('rm', '-q', 'app/a.cs');
    repo.commitAll('delete a.cs');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.changes).toEqual({});
    expect(scope.deleted).toEqual(['app/a.cs']);
    expect(scope.description).toMatch(/1 commit, 1 file$/);
  });

  test('lists the old side of a rename as deleted', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    repo.git('mv', 'app/a.cs', 'docs/a.cs');
    repo.commitAll('move a.cs out of app');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.deleted).toEqual(['app/a.cs']);
    expect(Object.keys(scope.changes)).toEqual(['docs/a.cs']);
  });
});

describe('manual scope', () => {
  test('is the push scope', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 3, 'x'));
    repo.commitAll('feature');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope.via).toBe('merge-base');
    expect(scope.changes).toEqual({ 'app/a.cs': [3] });
  });

  test('widens to uncommitted changes anywhere and marks the state dirty', () => {
    const repo = baseRepo();
    const head = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 5, 'uncommitted'));
    repo.write('app/b.cs', 'new\n');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope.changes).toEqual({ 'app/a.cs': [5], 'app/b.cs': 'all' });
    expect(scope.dirty).toEqual(['app/a.cs', 'app/b.cs']);
    expect(scope.stateId).toMatch(new RegExp(`^commit:${head}\\+dirty:[0-9a-f]{12}$`));
  });

  test('lists an uncommitted deletion as deleted', () => {
    const repo = baseRepo();
    rmSync(join(repo.root, 'app/a.cs'));
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope.deleted).toEqual(['app/a.cs']);
    expect(scope.dirty).toEqual(['app/a.cs']);
  });

  test('a file removed from the index but kept on disk is a change, not a deletion', () => {
    const repo = baseRepo();
    repo.git('rm', '-q', '--cached', 'app/a.cs');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope.changes['app/a.cs']).toBe('all');
    expect(scope.deleted).toEqual([]);
  });

  test('the dirty state id changes with an uncommitted edit outside gated paths', () => {
    const repo = baseRepo();
    repo.write('app/a.cs', replaceLine(lines(10), 5, 'uncommitted'));
    const first = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED }).stateId;
    repo.write('docs/readme.md', 'edited\n');
    const second = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(second.stateId).not.toBe(first);
    expect(second.dirty).toEqual(['app/a.cs', 'docs/readme.md']);
  });

  // A literal recorded before untracked links were hashed by their text: regular files must keep
  // their ids, so a report made before that change still matches the same working tree.
  test('the dirty state id of regular untracked files is unchanged', () => {
    const repo = baseRepo();
    repo.write('app/b.cs', 'new\n').write('app/c.cs', 'other\n');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope.stateId).toBe(`commit:${repo.git('rev-parse', 'HEAD')}+dirty:ad3bda6ec9eb`);
  });

  describe.skipIf(!canSymlink())('an untracked symbolic link', () => {
    // git hash-object follows a link, and cannot hash a directory.
    test('to a directory inside a gated path is part of the dirty state', () => {
      const repo = baseRepo();
      repo.write('app/real/x.cs', 'x\n').commitAll('real');
      symlinkSync('real', join(repo.root, 'app/linked'), 'dir');
      const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
      expect(scope.dirty).toEqual(['app/linked']);
      expect(scope.stateId).toMatch(/\+dirty:[0-9a-f]{12}$/);
    });

    test('to a file changes the state id when pointed at another file with the same content', () => {
      const repo = baseRepo();
      repo.write('app/one.cs', 'same\n').write('app/two.cs', 'same\n').commitAll('targets');
      const link = join(repo.root, 'app/alias.cs');
      symlinkSync('one.cs', link, 'file');
      const first = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
      rmSync(link);
      symlinkSync('two.cs', link, 'file');
      const second = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
      expect(first.dirty).toEqual(['app/alias.cs']);
      expect(second.stateId).not.toBe(first.stateId);
    });
  });

  test('--base overrides the upstream and base branch', () => {
    const repo = baseRepo();
    const first = repo.git('rev-parse', 'HEAD');
    repo.write('app/a.cs', replaceLine(lines(10), 1, 'one'));
    repo.commitAll('one');
    repo.write('docs/readme.md', 'two\n');
    repo.commitAll('two');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED, base: first });
    expect(scope.via).toBe('base-override');
    expect(scope.commits?.count).toBe(2);
    expect(scope.changes).toEqual({ 'app/a.cs': [1], 'docs/readme.md': [1] });
  });

  test('an unknown --base blocks', () => {
    const repo = baseRepo();
    expect(() => resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED, base: 'nope' })).toThrow(
      /--base nope/,
    );
  });
});

// How the patch walk reads a file's `+++` header. git ends a name that contains a space with a
// tab, which the walk strips; a non-ASCII name matches, since git runs with core.quotePath=false.
// An added line starting `++ ` also starts `+++ ` in the patch, but it comes after the header, so
// it names no file, whichever file its text names.
describe('changed lines and the +++ header', () => {
  const lines2And9 = (/** @type {string} */ two, /** @type {string} */ nine) => replaceLine(replaceLine(lines(10), 2, two), 9, nine);
  /** @type {{ name: string, edits: Record<string, string>, expected: Record<string, number[]> }[]} */
  const rows = [
    { name: 'a non-ASCII name, which git does not quote', edits: { 'app/é.cs': replaceLine(lines(10), 3, 'x') }, expected: { 'app/é.cs': [3] } },
    { name: 'a name with a space, which git ends with a tab', edits: { 'app/s p.cs': replaceLine(lines(10), 3, 'x') }, expected: { 'app/s p.cs': [3] } },
    { name: 'an added line naming a file not in the diff', edits: { 'app/n.cs': lines2And9('x', '++ other.cs') }, expected: { 'app/n.cs': [2, 9] } },
    { name: 'an added line naming its own file', edits: { 'app/n.cs': lines2And9('x', '++ app/n.cs') }, expected: { 'app/n.cs': [2, 9] } },
    {
      name: 'an added line naming another listed file',
      edits: { 'app/n.cs': lines2And9('++ app/o.cs', 'y'), 'app/o.cs': replaceLine(lines(10), 5, 'z') },
      expected: { 'app/n.cs': [2, 9], 'app/o.cs': [5] },
    },
  ];
  test.each(rows)('$name', ({ edits, expected }) => {
    const repo = baseRepo();
    for (const file of Object.keys(edits)) repo.write(file, lines(10));
    repo.commitAll('add');
    repo.git('checkout', '-q', '-b', 'feature');
    for (const [file, edit] of Object.entries(edits)) repo.write(file, edit);
    repo.commitAll('edit');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.changes).toEqual(expected);
  });

  // git quotes a name with a `"` even with core.quotePath=false: the header reads
  // `+++ "b/docs/a\"b.md"`, but --name-only lists it raw, so the header names no listed file and
  // the file stays wholly changed. Windows refuses such a name on disk and in the index, so the
  // commit is built from tree objects; docs/ is outside the gated paths, so the missing file on disk
  // does not block the push.
  test('a name git quotes in the header stays wholly changed', () => {
    const repo = baseRepo();
    repo.git('checkout', '-q', '-b', 'feature');
    const stdin = (/** @type {string} */ input, /** @type {string[]} */ ...args) => spawnSync('git', args, { cwd: repo.root, input, encoding: 'utf8' }).stdout.trim();
    const blob = stdin(lines(3), 'hash-object', '-w', '--stdin');
    const docs = stdin(`100644 blob ${blob}\ta"b.md\n100644 blob ${repo.git('rev-parse', 'HEAD:docs/readme.md')}\treadme.md\n`, 'mktree');
    const tree = stdin(`040000 tree ${repo.git('rev-parse', 'HEAD:app')}\tapp\n040000 tree ${docs}\tdocs\n`, 'mktree');
    repo.git('update-ref', 'refs/heads/feature', repo.git('commit-tree', tree, '-p', 'HEAD', '-m', 'quoted'));
    const scope = resolveScope({ repoRoot: repo.root, mode: 'push', gatedPaths: GATED });
    expect(scope.changes).toEqual({ 'docs/a"b.md': 'all' });
  });
});

// The user's diff prefix settings change the `+++` headers git prints. The runner asks for git's
// default a/ and b/ prefixes, so the changed lines are the same whatever the config says. The
// setting goes in the test repo's own config, which a -c on git's command line overrides as it
// does the global one.
describe('diff prefix settings', () => {
  /** How each mode sees an edit to line 4 of app/a.cs: staged, committed on a branch, or left in the working tree. */
  const finishEdit = {
    commit:(/** @type {ReturnType<typeof baseRepo>} */ repo) => repo.git('add', 'app/a.cs'),
    push: (/** @type {ReturnType<typeof baseRepo>} */ repo) => repo.commitAll('edit'),
    manual: () => {},
  };
  // diff.mnemonicPrefix prints i/ and w/ only when the index or the working tree is a side, so a
  // push (two commits) is not in the table. diff.noprefix leaves `+++ app/a.cs`, which matches
  // without the strip; it changes the dirty hash, tested below.
  /** @type {{ setting: string, value: string, mode: 'commit' | 'push' | 'manual' }[]} */
  const rows = [
    { setting: 'diff.mnemonicPrefix', value: 'true', mode: 'commit' },
    { setting: 'diff.mnemonicPrefix', value: 'true', mode: 'manual' },
    { setting: 'diff.dstPrefix', value: 'new/', mode: 'commit' },
    { setting: 'diff.dstPrefix', value: 'new/', mode: 'push' },
    { setting: 'diff.dstPrefix', value: 'new/', mode: 'manual' },
  ];
  test.each(rows)('$setting=$value in $mode mode keeps the changed lines', ({ setting, value, mode }) => {
    const repo = baseRepo();
    repo.git('config', setting, value);
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('app/a.cs', replaceLine(lines(10), 4, 'changed'));
    finishEdit[mode](repo);
    const scope = resolveScope({ repoRoot: repo.root, mode, gatedPaths: GATED });
    expect(scope.changes).toEqual({ 'app/a.cs': [4] });
  });

  // The dirty hash covers the text of `git diff HEAD`, so every prefix setting would change it.
  // Under a global setting the "without" run has that setting too, so set the same key to its
  // default here; the runner's own values must then give the same id.
  test.each([
    ['diff.noprefix', 'true', 'false'],
    ['diff.mnemonicPrefix', 'true', 'false'],
    ['diff.srcPrefix', 'old/', 'a/'],
    ['diff.dstPrefix', 'new/', 'b/'],
  ])('%s=%s leaves the dirty state id as it is without it', (setting, value, byDefault) => {
    const repo = baseRepo();
    repo.write('app/a.cs', replaceLine(lines(10), 4, 'changed'));
    const stateId = () => resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED }).stateId;
    repo.git('config', setting, byDefault);
    const without = stateId();
    repo.git('config', setting, value);
    expect(stateId()).toBe(without);
  });
});

describe('manual scope with no base: the whole history against the empty tree', () => {
  // The uncommitted change is an untracked file, not an edit. The dirty hash covers the text of
  // `git diff HEAD`, which global settings such as diff.noprefix change; an untracked file adds no
  // diff text, so the pinned hash is the same on every machine.
  test('lists every line of every file and the untracked file', () => {
    const repo = baseRepo();
    repo.git('branch', '-m', 'main', 'trunk');
    const head = repo.git('rev-parse', 'HEAD');
    repo.write('docs/new.md', 'new\n');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED });
    expect(scope).toEqual({
      mode: 'manual',
      via: 'root',
      description: `manual: whole history (no upstream and no base branch found), root..${head.slice(0, 12)}, 1 commit, 3 files; plus 1 uncommitted file (working tree checked)`,
      stateId: `commit:${head}+dirty:9d4f7427fcae`,
      commits: { base: null, head, count: 1 },
      changes: { 'app/a.cs': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'docs/new.md': 'all', 'docs/readme.md': [1] },
      deleted: [],
      dirty: ['docs/new.md'],
    });
  });
});

describe('manual scope with --whole', () => {
  test('starts at the root whatever the base branch, and says it is whole, unlike the no-base fallback', () => {
    const repo = baseRepo();
    const head = repo.git('rev-parse', 'HEAD');
    const scope = resolveScope({ repoRoot: repo.root, mode: 'manual', gatedPaths: GATED, baseBranch: 'main', whole: true });
    expect({ via: scope.via, description: scope.description, commits: scope.commits }).toEqual({
      via: 'whole',
      description: `manual: whole repo, root..${head.slice(0, 12)}, 1 commit, 2 files`,
      commits: { base: null, head, count: 1 },
    });
  });
});
