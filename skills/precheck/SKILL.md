---
name: precheck
description: Run every check the push hook runs except mutation testing, on the current changes, and show each check's status and the verdict. Report-only. Use before a git commit or push in a repo gated by quality-gates, to find and fix what the gates would block.
argument-hint: "[--base <ref>] [--only <check,...>] [--require <check,...>]"
allowed-tools: Bash(node:*)
---

The quality-gates runner has run on this repo, without the mutation checks:

!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" precheck $ARGUMENTS`

Show the runner's output above in a code block, copied exactly: do not retype, shorten, reorder or correct any line. If it ends in a `usage:` line, the arguments were refused and nothing ran; say so. Otherwise say in one line what the verdict is. A SKIP is not a pass: name each skipped check and its reason.

This is a preview, not the gate. The commit and push hooks still run their own checks, and a push still runs mutation testing (`stryker-net`, `stryker-js`), which this command leaves out. A PASS here does not let a commit or push through, and nothing here changes what the gates check.

When you run it yourself while working on a change: fix each FAIL and ERROR at its cause, then run it again, narrowed with `--only <check,...>` to the checks that failed. Do not weaken a check to make it pass: no `crap-allow` marker, suppression, exception, config change or skipped test unless the user asks for one.
