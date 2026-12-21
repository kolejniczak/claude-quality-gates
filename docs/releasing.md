# Releasing

How a version of the plugin is released, and the checks to run once its tag is pushed. Each
release records its results here, with the date, under [Release records](#release-records).

## Tag and push

A release is a version in `.claude-plugin/plugin.json` and `package.json`, and a tag `v<version>`
on the commit in `main` that has it. Push the tag with the merge into `main`. This repo's
committed `.claude/settings.json` pins the marketplace to `ref: v<version>`, so until the tag
exists a new checkout has no install the guard accepts, and Claude's commits there are blocked.

The release notes are `CHANGELOG.md`: a user-visible change adds a line under `## Unreleased`,
and the release renames that heading to `## <version>`.

## Release checklist (after the tag is pushed)

Run in a fresh session. Steps 3 and 4 change only untracked or uncommitted state; put each change
back before the next.

1. **Clean install.** In PowerShell, `$env:CLAUDE_CONFIG_DIR = "$env:TEMP\qg-clean-profile"` (a
   new, empty folder), log in, then follow the README's
   [Install](../README.md#install) in a throwaway clone of a gated test repo.
   `claude plugin list --json` there shows `quality-gates@claude-quality-gates` at the new
   version, enabled, and no `readFromFolder`.
2. **Retire a local test install** (back on the real profile), if the machine has one. A folder
   marketplace named `claude-quality-gates` has the same name as the GitHub one and wins over it,
   so remove it: `claude plugin uninstall quality-gates@claude-quality-gates --scope local` in
   the folder that marketplace points to (if it still exists), then
   `claude plugin marketplace remove claude-quality-gates` **from a folder outside any gated
   repo**: run inside one, it also deletes that repo's committed `extraKnownMarketplaces` and
   `enabledPlugins` entries from `.claude/settings.json` (check `git status` after). Add the
   GitHub marketplace and install with `--scope local` in the gated test repo and in this repo's
   main checkout, as in the README's [Install](../README.md#install).
3. **The test repo pins the new tag.** In the gated test repo, run `/quality-gates:init` with no
   `--ref`. The preview moves the pin from the previous ref (a tag, or a commit given with
   `--ref`) to `ref: v<version>` and the guard to `--expect-version <version>`; apply and commit
   it with the maintainer's OK. A new session there is quiet (the guard prints nothing), and a commit
   is gated (it prints its scope and checks).
4. **NOT active, four ways**, in that test repo. Each gives "quality gates NOT active in this
   repo" at session start, and Claude's `git commit` and `git push` are blocked
   (`quality-gates guard blocked this command.`):
   - a wrong `ref`: `.claude/settings.json`'s marketplace `ref` set to `v0.0.9`;
   - a wrong version: both guard entries' `--expect-version` set to `0.0.9`;
   - disabled: `claude plugin disable quality-gates@claude-quality-gates --scope local`;
   - uninstalled: `claude plugin uninstall quality-gates@claude-quality-gates --scope local`.
5. **This repo.** `main` after the merge pins `v<version>` the same way. A session in the main
   checkout is quiet, and a commit there is gated.
6. **Betterleaks.** `gh release list -R betterleaks/betterleaks`: no stable v2 means Gitleaks
   stays (last checked 2026-11-25: newest `v2.0.0-rc.14`, a prerelease; stable `v1.10.1`).

## Release records

None yet for a public release. The first is v0.2.0's, from a clean install on a machine that
isn't the maintainer's.
