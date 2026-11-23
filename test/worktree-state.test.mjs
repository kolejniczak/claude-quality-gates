import { describe, expect, test } from 'vitest';
import { worktreeState } from '../runner/worktree-state.mjs';
import { makeRepo } from './support/git-repo.mjs';

/** @typedef {ReturnType<typeof makeRepo>} Repo */

/**
 * Changes made before and after the first look at the state.
 * @type {{ name: string, before: (r: Repo) => void, after: (r: Repo) => void }[]}
 */
const FURTHER_CHANGES = [
  { name: 'a further edit to a modified file', before: (r) => r.write('a.txt', 'a2\n'), after: (r) => r.write('a.txt', 'a3\n') },
  { name: 'a further edit to an untracked file', before: (r) => r.write('c.txt', 'c\n'), after: (r) => r.write('c.txt', 'c2\n') },
  { name: 'a further edit to a staged file', before: (r) => { r.write('a.txt', 'a2\n'); r.git('add', 'a.txt'); }, after: (r) => { r.write('a.txt', 'a3\n'); r.git('add', 'a.txt'); } },
  { name: 'a new commit', before: () => {}, after: (r) => r.git('commit', '-q', '--allow-empty', '-m', 'more') },
  { name: 'a switch to another branch at the same commit', before: () => {}, after: (r) => r.git('switch', '-q', '-c', 'other') },
];

/** A repo with one commit (a.txt, b.txt, and .gitignore ignoring out/), then `change` applied. */
function repoAfter(/** @type {(repo: Repo) => void} */ change = () => {}) {
  const repo = makeRepo('qg-state-');
  repo.write('.gitignore', 'out/\n').write('a.txt', 'a\n').write('b.txt', 'b\n');
  repo.commitAll('base');
  change(repo);
  return repo;
}

describe('the state git status describes', () => {
  test('a clean tree has no entries, and the same id each time', () => {
    const repo = repoAfter();
    const first = worktreeState(repo.root);
    expect(first.entries).toEqual([]);
    expect(first.id).toMatch(/^[0-9a-f]{12}$/);
    expect(worktreeState(repo.root)).toEqual(first);
  });

  test('entries are git status --porcelain lines, untracked files listed one by one', () => {
    const repo = repoAfter((r) => {
      r.write('a.txt', 'a2\n').write('new/one.txt', '1\n').write('new/two.txt', '2\n').write('out/build.log', 'x\n');
      r.git('add', 'a.txt');
      r.write('b.txt', 'b2\n');
    });
    expect(worktreeState(repo.root).entries).toEqual(['M  a.txt', ' M b.txt', '?? new/one.txt', '?? new/two.txt']);
  });

  test.each(FURTHER_CHANGES)('$name changes the id, though the entries may stay the same', ({ before, after }) => {
    const repo = repoAfter(before);
    const was = worktreeState(repo.root);
    after(repo);
    expect(worktreeState(repo.root).id).not.toBe(was.id);
  });

  test('a change in an ignored folder leaves the state as it was', () => {
    const repo = repoAfter((r) => r.write('a.txt', 'a2\n').write('out/build.log', 'x\n'));
    const was = worktreeState(repo.root);
    repo.write('out/build.log', 'y\n').write('out/more.log', 'z\n');
    expect(worktreeState(repo.root)).toEqual(was);
  });
});
