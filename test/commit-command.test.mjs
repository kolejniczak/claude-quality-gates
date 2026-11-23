import { describe, expect, test } from 'vitest';
import { recogniseCommit } from '../runner/commit-command.mjs';

const HEREDOC_MESSAGE = `git commit -m "$(cat <<'EOF'
Fix the push hook (don't skip it)

It's a body with ) and " and git push in it.
EOF
)"`;

describe('commands that are not commits pass through', () => {
  test.each([
    ['npm test'],
    ['git status'],
    ['git push origin main'],
    ['git commit-tree 4b825dc -m x'],
    ['git log --grep commit'],
    ['git log --grep "git commit"'],
    ['echo git commit'],
    ['echo "git commit" && git status'],
    ['grep -rn "git commit" docs'],
    ['printf \'%s\\n\' "git commit -a" | wc -l'],
    ['# git commit\nnpm test'],
    ['git show HEAD:commit.txt'],
  ])('%j', (command) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'none' });
  });
});

describe('commits are gated in the repo they run in', () => {
  test.each([
    ['git commit -m "msg"', ['.']],
    ['npm run check && git commit -m x', ['.']],
    ['npm test; git commit -m x', ['.']],
    ['npm test || git commit -m x', ['.']],
    ['git status\ngit commit -m x', ['.']],
    ['git commit -m x | tee commit.log', ['.']],
    ['git commit -m x 2>&1', ['.']],
    ['git commit -m x > out.txt 2> err.txt', ['.']],
    ['git commit -m x &', ['.']],
    ['cd sub && git commit -m x', ['sub']],
    ['cd sub; cd deeper && git commit -m x', ['sub/deeper']],
    ['cd /c/src/repo && git commit -m x', ['/c/src/repo']],
    ['cd "C:\\src\\my repo" && git commit -m x', ['C:\\src\\my repo']],
    ['git -C ../other commit -m x', ['../other']],
    ['cd a && git -C b commit -m x', ['a/b']],
    ['git -C a -C b commit -m x', ['a/b']],
    ['git -c user.name=x commit -m x', ['.']],
    ['git -c core.hooksPath=/dev/null -C sub commit -m x', ['sub']],
    ['git --no-pager commit -m x', ['.']],
    ['"git" commit -m x', ['.']],
    ["'git' 'commit' -m 'x'", ['.']],
    ['git "commit" -m "it\'s \\"quoted\\""', ['.']],
    ['/usr/bin/git commit -m x', ['.']],
    ['git.exe commit -m x', ['.']],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" commit -m x', ['.']],
    ['GIT_AUTHOR_NAME=x git commit -m x', ['.']],
    ['env GIT_AUTHOR_NAME=x git commit -m x', ['.']],
    ['command git commit -m x', ['.']],
    ['git commit -m "fix the push hook"', ['.']],
    ['git commit -m "git push later"; git status', ['.']],
    ['git commit -qm x', ['.']],
    ['git commit --amend --no-edit', ['.']],
    ['git commit --message=x --author="A <a@b.c>"', ['.']],
    ['git commit -m x -- ', ['.']],
    [HEREDOC_MESSAGE, ['.']],
    ["git commit -F - <<'EOF'\nsubject git push\nEOF", ['.']],
    ['git commit -F - <<-EOF\n\tsubject\n\tEOF\ngit status', ['.']],
    ['git status && git diff --cached && git commit -m x', ['.']],
    ['git -C a commit -m x && git -C b commit -m y', ['a', 'b']],
    ['if true; then git commit -m x; fi', ['.']],
    ['if git commit -m x; then echo ok; fi', ['.']],
    ['for d in a; do git commit -m x; done', ['.']],
    ['while false; do :; done; git commit -m x', ['.']],
    ['! git commit -m x', ['.']],
    ['git commit -uno -m x', ['.']],
    ['git commit -Skey -m x', ['.']],
    ['git commit --au="A <a@b.c>" -m x', ['.']],
    ['git commit --mess x', ['.']],
    ['git co""mmit -m x', ['.']],
    ['g\\it commit -m x', ['.']],
    ['git commit -m "$(cat <<\'EOF\'\nfix the git commit hook\nEOF\n)"', ['.']],
    ['git commit -m x && git commit --allow-empty -m y', ['.']],
  ])('%j -> %j', (command, dirs) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'gate', dirs });
  });
});

const ADD_FIRST =
  '`git add` runs before `git commit` in this command, so the gate would check an index that is not the one committed. Run `git add` on its own first, then `git commit`.';
const WITH_PATHS =
  '`git commit` with paths commits their working-tree content, not the index, so the gate cannot check what is committed. Stage them first, then run `git commit` without paths.';
/** @param {string} flag */
const bypass = (flag) =>
  `\`git commit ${flag}\` commits more than the index, so the gate cannot check what is committed. Stage the changes first, then run \`git commit\` without ${flag}.`;
/** @param {string} what */
const otherRepo = (what) =>
  `${what} points git at another repo, work tree or index, so the hook cannot tell what is committed. Run \`git commit\` without it.`;

describe('commits that would not commit the index as it is now are refused', () => {
  test.each([
    ['git add -A && git commit -m x', ADD_FIRST],
    ['git add . ; git commit -m x', ADD_FIRST],
    ['git stash && git commit -m x', ADD_FIRST.replaceAll('`git add`', '`git stash`')],
    ['git -C sub rm old.ts && git -C sub commit -m x', ADD_FIRST.replaceAll('`git add`', '`git rm`')],
    ['git commit -a -m x', bypass('-a')],
    ['git commit -am x', bypass('-a')],
    ['git commit --all -m x', bypass('--all')],
    ['git commit -i -m x src/a.ts', bypass('-i')],
    ['git commit --include -m x src/a.ts', bypass('--include')],
    ['git commit -o -m x src/a.ts', bypass('-o')],
    ['git commit --only -m x src/a.ts', bypass('--only')],
    ['git commit -p', bypass('-p')],
    ['git commit --patch', bypass('--patch')],
    ['git commit --interactive', bypass('--interactive')],
    ['git commit --pathspec-from-file=list.txt -m x', bypass('--pathspec-from-file')],
    ['git commit --pathspec-from=list.txt -m x', bypass('--pathspec-from-file')],
    ['git commit --inc -m x a.ts', bypass('--include')],
    ['git commit --al -m x', bypass('--all')],
    ['git commit -m x src/a.ts', WITH_PATHS],
    ['git commit -m x -- src/a.ts', WITH_PATHS],
    ['git commit src/a.ts -m x', WITH_PATHS],
    ['GIT_DIR=other.git git commit -m x', otherRepo('GIT_DIR')],
    ['export GIT_DIR=other.git; git commit -m x', otherRepo('GIT_DIR')],
    ['export GIT_INDEX_FILE=/tmp/i && git commit -m x', otherRepo('GIT_INDEX_FILE')],
    ['GIT_WORK_TREE=.. git commit -m x', otherRepo('GIT_WORK_TREE')],
    ['GIT_INDEX_FILE=/tmp/i git commit -m x', otherRepo('GIT_INDEX_FILE')],
    ['git --git-dir=.git commit -m x', otherRepo('--git-dir')],
    ['git --work-tree . commit -m x', otherRepo('--work-tree')],
  ])('%j', (command, reason) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'refuse', reason });
  });
});

describe('a command that cannot be parsed reliably but mentions git and commit is gated anyway', () => {
  test.each([
    ['git commit -m "x', 'an unclosed quote'],
    ["git commit -m 'x", 'an unclosed quote'],
    ['git commit -F - <<EOF\nno end', 'an unclosed heredoc'],
    ['git commit -m $(echo x', 'an unclosed command substitution'],
    ['(cd sub && git commit -m x)', 'a subshell or group'],
    ['{ git commit -m x; }', 'a subshell or group'],
    ['git -C "$DIR" commit -m x', 'a word that expands when the command runs: "$DIR"'],
    ['cd $(git rev-parse --show-toplevel) && git commit -m x', 'a word that expands when the command runs: $(git rev-parse --show-toplevel)'],
    ['$GIT commit -m x', 'a word that expands when the command runs: $GIT'],
    ['git commit -m x `cat files`', 'a word that expands when the command runs: `cat files`'],
    ['echo $(git commit -m x)', 'git run inside a command substitution: $(git commit -m x)'],
    ['r=$(git commit -m x)', 'git run inside a command substitution: r=$(git commit -m x)'],
    ['echo `git commit -m x`', 'git run inside a command substitution: `git commit -m x`'],
    ['env -i git commit -m x', 'git run through env with options'],
    ['command -p git commit -m x', 'git run through command with options'],
    ['find . -name x -exec git commit -m x {} ;', 'git run through find'],
    ['npx some-tool git commit', 'git run through npx'],
    ['node -e "require(\'child_process\').execSync(\'git commit -m x\')"', 'git run through node'],
    ['python -c "import os; os.system(\'git commit -m x\')"', 'git run through python'],
    ['git -c alias.ci=commit ci -m x', 'a git alias defined on the command line: alias.ci=commit'],
    ['case x in x) git commit -m x;; esac', 'a subshell or group'],
    ['bash -c "git commit -m x"', 'git run through bash'],
    ['sh -c "cd sub && git commit -m x"', 'git run through sh'],
    ['eval git commit -m x', 'git run through eval'],
    ['echo src | xargs git commit -m x', 'git run through xargs'],
    ['timeout 600 git commit -m x', 'git run through timeout'],
    ['git --frobnicate commit -m x', 'an unknown git option: --frobnicate'],
    ['cd - && git commit -m x', 'a directory change by cd -'],
    ['cd && git commit -m x', 'a directory change by cd'],
    ['pushd sub && git commit -m x', 'a directory change by pushd'],
  ])('%j', (command, reason) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'unsure', reason });
  });

  test.each([['(npm test)'], ['echo "$(date)"'], ['bash -c "npm test"'], ['echo "unclosed']])(
    '%j does not mention a git commit, so it passes through',
    (command) => {
      expect(recogniseCommit(command)).toEqual({ kind: 'none' });
    },
  );
});
