import { describe, expect, test } from 'vitest';
import { recognisePush } from '../runner/push-command.mjs';

const HEAD = ['HEAD'];

describe('commands that send no commits pass through', () => {
  test.each([
    ['npm test'],
    ['git status'],
    ['git commit -m x'],
    ['git commit -m "fix the push hook"'],
    ['git commit -m "git push later"; git status'],
    ['git stash push'],
    ['git stash push -m wip src/a.ts'],
    ['git log --grep push'],
    ['echo git push'],
    ['grep -rn "git push" docs'],
    ['git remote set-url --push origin git@example.invalid:x.git'],
    ['git config push.default simple'],
    ['# git push\nnpm test'],
    // A dry run sends nothing; gating it would run the whole push gate for no push.
    ['git push --dry-run'],
    ['git push -n origin main'],
    ['git push -nu origin main'],
    ['git push --dry origin main'],
    // A deletion sends no commits.
    ['git push origin --delete old'],
    ['git push -d origin old'],
    ['git push origin :old'],
    ['git push origin :old :older'],
  ])('%j', (command) => {
    expect(recognisePush(command)).toEqual({ kind: 'none' });
  });
});

/** @param {string} earlier */
const changedFirst = (earlier) =>
  `\`git ${earlier}\` runs before \`git push\` in this command, so the gate would check commits that are not the ones pushed. Run \`git ${earlier}\` on its own first, then \`git push\`.`;
/** @param {string} what */
const pushesMore = (what) =>
  `\`git push ${what}\` pushes more than HEAD, so the gate cannot check what is pushed: it checks the commits HEAD adds. Push one branch at a time, from its checkout.`;
/** @param {string} what */
const otherRepo = (what) =>
  `${what} points git at another repo, work tree or index, so the hook cannot tell what is pushed. Run \`git push\` without it.`;

/** @param {string} key */
const pushConfig = (key) =>
  `\`-c ${key}\` changes what \`git push\` sends, so the gate cannot check what is pushed. Run \`git push\` without it.`;

describe('pushes the gate cannot check are refused', () => {
  test.each([
    ['git commit -m x && git push', changedFirst('commit')],
    ['git commit -m "x" ; git push origin main', changedFirst('commit')],
    ['git pull --rebase && git push', changedFirst('pull')],
    ['git checkout main && git push', changedFirst('checkout')],
    ['git switch main && git push', changedFirst('switch')],
    ['git rebase main && git push --force-with-lease', changedFirst('rebase')],
    ['git merge feature && git push', changedFirst('merge')],
    ['git reset --hard HEAD~1 && git push -f', changedFirst('reset')],
    ['git branch -u origin/main && git push', changedFirst('branch')],
    ['git config branch.main.merge refs/heads/x && git push', changedFirst('config')],
    ['git -C sub am patch && git -C sub push', changedFirst('am')],
    ['git tag -f v1 other && git push origin v1', changedFirst('tag')],
    ['git fetch . other:rel && git push origin rel', changedFirst('fetch')],
    ['git fetch && git push', changedFirst('fetch')],
    ['git push --all', pushesMore('--all')],
    ['git push --tags', pushesMore('--tags')],
    ['git push --tags origin', pushesMore('--tags')],
    ['git push --recurse-submodules=on-demand origin main', pushesMore('--recurse-submodules=on-demand')],
    ['git push --recurse-submodules=only', pushesMore('--recurse-submodules=only')],
    ['git -c remote.origin.push=refs/heads/*:refs/heads/* push', pushConfig('remote.origin.push')],
    ['git -c remote.origin.mirror=true push', pushConfig('remote.origin.mirror')],
    ['git -c push.default=matching push', pushConfig('push.default')],
    ['git -c Remote.Origin.Push=x push', pushConfig('remote.origin.push')],
    ['git push --al origin', pushesMore('--all')],
    ['git push --branches origin', pushesMore('--branches')],
    ['git push --mirror backup', pushesMore('--mirror')],
    ['git push origin "refs/heads/*:refs/heads/*"', pushesMore('refs/heads/*:refs/heads/*')],
    ['GIT_DIR=other.git git push', otherRepo('GIT_DIR')],
    ['export GIT_DIR=other.git; git push', otherRepo('GIT_DIR')],
    ['export A=1 GIT_WORK_TREE=..\ngit push', otherRepo('GIT_WORK_TREE')],
    ['GIT_WORK_TREE=.. git push', otherRepo('GIT_WORK_TREE')],
    ['git --git-dir=.git push', otherRepo('--git-dir')],
  ])('%j', (command, reason) => {
    expect(recognisePush(command)).toEqual({ kind: 'refuse', reason });
  });
});

describe('a command that cannot be read reliably but mentions git and push is gated anyway', () => {
  test.each([
    ['bash -c "git push"', 'git run through bash'],
    ['timeout 600 git push', 'git run through timeout'],
    ['(git push)', 'a subshell or group'],
    ['echo $(git push)', 'git run inside a command substitution: $(git push)'],
    ['git push "$REMOTE" main', 'a word that expands when the command runs: "$REMOTE"'],
    ['git push origin "$(git branch --show-current)"', 'a word that expands when the command runs: "$(git branch --show-current)"'],
    ['git -C "$DIR" push', 'a word that expands when the command runs: "$DIR"'],
    ['git push --frobnicate', 'an unknown git push option: --frobnicate'],
    ['git push -x origin', 'an unknown git push option: -x'],
    ['git -c alias.p=push p', 'a git alias defined on the command line: alias.p=push'],
    ['git push "unclosed', 'an unclosed quote'],
  ])('%j', (command, reason) => {
    expect(recognisePush(command)).toEqual({ kind: 'unsure', reason });
  });
});

describe('pushes are gated in the repo they run in, with what they push', () => {
  test.each([
    ['git push', '.', HEAD],
    ['git push origin', '.', HEAD],
    ['git push origin main', '.', ['main']],
    ['git push origin main feature', '.', ['main', 'feature']],
    ['git push -u origin feature', '.', ['feature']],
    ['git push --set-upstream origin HEAD', '.', HEAD],
    ['git push origin HEAD:refs/heads/feature', '.', HEAD],
    ['git push origin +main:main', '.', ['main']],
    ['git push origin main :old', '.', ['main']],
    ['git push origin tag v1.0', '.', ['refs/tags/v1.0']],
    ['git push origin v1.0', '.', ['v1.0']],
    ['git push --force-with-lease', '.', HEAD],
    ['git push --force-with-lease origin main', '.', ['main']],
    ['git push --force-with-lease=main:abc123 origin main', '.', ['main']],
    ['git push --force-if-includes --force-with-lease origin main', '.', ['main']],
    ['git push -f origin main', '.', ['main']],
    ['git push --force origin main', '.', ['main']],
    ['git push -uf origin main', '.', ['main']],
    ['git push --follow-tags origin main', '.', ['main']],
    ['git push -o ci.skip origin main', '.', ['main']],
    ['git push --push-option=ci.skip', '.', HEAD],
    ['git push --push-option ci.skip origin main', '.', ['main']],
    ['git push --repo=origin', '.', HEAD],
    ['git push --no-verify -q origin main', '.', ['main']],
    ['git push --atomic --porcelain origin main', '.', ['main']],
    ['git push --recurse-submodules=check origin main', '.', ['main']],
    ['git push --no-recurse-submodules origin main', '.', ['main']],
    ['git push origin main --', '.', ['main']],
    ['git push --forc origin main', '.', ['main']],
    ['npm run check && git push', '.', HEAD],
    ['npm test; git push', '.', HEAD],
    ['npm test || git push', '.', HEAD],
    ['git push 2>&1 | tail -5', '.', HEAD],
    ['git status && git log -1 && git push', '.', HEAD],
    ['cd sub && git push', 'sub', HEAD],
    ['cd /c/src/repo && git push origin main', '/c/src/repo', ['main']],
    ['git -C ../other push', '../other', HEAD],
    ['git -C a -C b push', 'a/b', HEAD],
    ['git -c core.quotepath=off push', '.', HEAD],
    ['"git" push', '.', HEAD],
    ["'git' 'push' 'origin' 'main'", '.', ['main']],
    ['git.exe push', '.', HEAD],
    ['GIT_TRACE=1 git push', '.', HEAD],
    ['git pu""sh', '.', HEAD],
    ['if git push; then echo ok; fi', '.', HEAD],
  ])('%j -> %j %j', (command, dir, sources) => {
    expect(recognisePush(command)).toEqual({ kind: 'gate', pushes: [{ dir, sources }] });
  });

  test('two pushes in a line are each gated', () => {
    expect(recognisePush('git -C a push && git -C b push origin main')).toEqual({
      kind: 'gate',
      pushes: [
        { dir: 'a', sources: HEAD },
        { dir: 'b', sources: ['main'] },
      ],
    });
  });
});
