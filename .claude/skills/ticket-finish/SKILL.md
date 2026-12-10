---
name: ticket-finish
description: Finish a ticket. `open` pushes the branch and opens its PR; `merged` cleans up after the merge and marks the ticket done.
disable-model-invocation: true
argument-hint: "open|merged <ticket file>"
---

Two branches: **open** (the work is committed, the PR does not exist yet) and **merged** (the owner has merged the PR). The argument names the branch and the ticket file. If either is missing, ask.

The branch rules (which integration branch, the PR base, the base SHA in the notes) live in the recipe: `.scratch/!archive/code-health/RECIPE.md`, §0 (git-ignored, local only). Below, `<integration>` is the branch the recipe names, and `<branch>` is the ticket's branch.

## open

Run from the main checkout, on `<branch>` (`git rev-parse --abbrev-ref HEAD` prints it; if not, stop and report).

1. **Clean tree.** `git status --porcelain` prints nothing. If it prints anything, stop and report the files. The owner decides what to commit or drop.
2. **Push.** `git push -u origin <branch>`. A rejected push (the remote has commits you lack) is a stop: report it, leave the remote alone.
3. **Pushed.** `git status -sb` shows the branch tracking `origin/<branch>` with no `ahead` or `behind`. Otherwise stop and report.
4. **PR body.** Invoke the `mattpocock-skills:pr` skill and write the body from the ticket file: its criteria and its "Notes from ticket NN" section (scores, gate results, base SHA). Every claim in the body comes from the notes or the diff.
5. **Open the PR.** If `gh --version` works: `gh pr create --base <integration> --head <branch> --title "<conventional title>" --body-file <file in the scratchpad>`. If `gh` is missing or not logged in, give the owner the compare URL from the recipe, with `<branch>` filled in, and the title and body in a fenced block ready to paste.

**Done when:** `gh pr view <branch> --json url,baseRefName` returns a URL with `baseRefName` equal to `<integration>`, or, without `gh`, the owner has the compare URL and the pasteable body. Report the PR URL (or the compare URL).

## merged

Run from the main checkout.

1. **Confirm the merge.** With `gh`: `gh pr view <branch> --json state,mergedAt,baseRefName` shows `state` `MERGED` into `<integration>`. Without `gh`: `git fetch origin`, then `git merge-base --is-ancestor origin/<branch> origin/<integration>` exits 0. If the PR is not merged, stop: the ticket stays open and nothing is removed.
2. **Switch to the integration branch.** Check the tree is clean (`git status --porcelain` prints nothing); if not, stop and report. Then `git switch <integration>` and `git pull --ff-only`.
3. **Delete the branch.** `git branch -d <branch>` (lowercase `-d`: it refuses an unmerged branch, which is the check you want). Then `git push origin --delete <branch>`, unless GitHub already deleted it on merge.
4. **Mark the ticket done.** In the ticket file, set `**Status:**` to `done`. Leave its criteria and notes as the implementer left them.

**Done when:** the main checkout is on `<integration>` and up to date with `origin/<integration>`, `git branch --list <branch>` and `git ls-remote --heads origin <branch>` print nothing, and the ticket file reads `**Status:** done`. Report each of the three.
