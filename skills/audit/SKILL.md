---
name: audit
description: Audit this repo against its own standards, read-only. Runs every check but mutation on the whole repo, gathers CodeScene evidence, lists every crap-allow marker, Stryker suppression, mutation exclusion and OSV exception, and reports findings. Implements nothing.
disable-model-invocation: true
allowed-tools: Bash(node:*), Read, Grep, Glob
---

The quality-gates runner has recorded git status, run the checks on the whole repo (report-only) and listed the repo's markers, suppressions, exclusions and exceptions:

!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" audit $ARGUMENTS`

If the output above ends in a `usage:` line, the audit was refused and nothing ran: say so and stop. If it does not start with a `git status before` line, or has no `after the audit:` line, the audit itself failed and cannot prove it changed nothing: show what it printed, say the audit failed, and stop. Do not audit by hand instead.

## The rule: read-only

This audit changes nothing. Do not edit, write, create, move or delete any file, do not stage or commit, and do not run anything that does: no formatters, no `--fix`, no installs, no builds outside the runner. The report is your reply in this conversation, not a file. Subagents you start get the same rule, word for word.

## What to do

1. **Read the repo's own standards**: `CLAUDE.md`, any coding-standards or contributing docs it points to, `.claude/quality-gates.json`, `.editorconfig` and the lint, format and test configs. Judge the code against these, not against your own taste. Where the repo states no standard, say so rather than inventing one.
2. **Delegate the bulk reading.** Split the source tree into a few parts and give each to a read-only subagent (the Explore agent where there is one), with the standards from step 1 and this instruction: report findings with file:line and the evidence, change nothing. Read the hot spots yourself.
3. **CodeScene as evidence.** If the CodeScene tools are available (`code_health_score`, `code_health_review`, `code_health_refactoring_business_case`), score the files the subagents and the runner point at, review the lowest-scoring ones, and get the business case for the worst. If they are not available, list CodeScene under "checks unavailable" with the reason.
4. **Record git status after**, as the last step: run the `after the audit:` command line from the runner output above, exactly as printed. Its output says whether git status is identical to the one before the audit.

## The report

In this order:

1. **Git status**: the `git status before` and `git status after` blocks, copied exactly, and the runner's verdict line (`unchanged: …` or `CHANGED: …`). If it says CHANGED, say so first, in the opening line of your reply, and name what changed.
2. **Summary**: a few lines: the repo's state against its own standards, and the most important finding.
3. **Findings**: at most 10, by severity (critical, high, medium, low). Each has file:line, the evidence (a check result, a CodeScene score or review item, or the code you read), the standard it breaks, and the fix. Mark each **confirmed** (a tool result or code you read shows it) or **suspected** (inferred; say what would confirm it).
4. **Quick wins**: small fixes with a clear payoff.
5. **Roadmap**: the larger work, in the order to do it.
6. **Checks run and checks unavailable**: each check from the runner output with its status; every SKIP and ERROR with its reason (a SKIP is not a pass); the mutation checks the audit did not run; CodeScene, if its tools were missing.
7. **Markers, suppressions, exclusions and exceptions**: the runner's `crap-allow markers`, `Stryker suppressions`, `mutation exclusions` and `OSV exceptions` lines, copied exactly, with a short judgement of any PROBLEM line and of any reason that does not hold up. A mutation exclusion is a `!` entry in `criticalPaths`: it turns mutation testing off for the code it matches, and has no written reason. Judge each one from the excluded code: look at a few of the files it matches, and say whether they still look like plumbing (generated code, DTOs, migrations, wiring) or whether real logic has moved in and should be mutated again. One that matches no tracked file is a typo or a renamed folder: say which, if you can tell.

Implement nothing, even a one-line fix. If the user wants a finding fixed, they will ask after the audit.
