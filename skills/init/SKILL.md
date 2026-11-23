---
name: init
description: Set this repo up for the quality gates. Shows every change as a preview and a diff; writes only with --apply and the preview's id.
argument-hint: "[--apply <id>]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

quality-gates init has run on this repo:

!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" init $ARGUMENTS`

Show the output above to the user in a code block, copied exactly: do not retype, shorten, reorder or correct any line.

- If it ends in a `usage:` line, the arguments were refused and nothing ran; say so.
- If it is a preview, nothing was written. Say in a few lines which files it would create or change, each note, each missing tool, and each OSV advisory that needs a decision. Then tell the user that, after reading the diffs, they write the changes by typing the `/quality-gates:init --apply <id>` line the preview ends with. If it starts by saying an `--apply` id does not match, nothing was written; say so.
- If it lists `wrote` lines, say which files were written and what the user still has to run (the commands the changes name, such as `dotnet tool restore` or `npm install`).

Do not run `--apply` yourself, do not write or edit any of these files yourself, and do not install any tool.
