---
name: mutate
description: Run the mutation checks. No argument = critical paths changed in the push scope; a path = the source files under it; --all = every critical path. Report-only.
argument-hint: "[path | --all]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

The quality-gates runner has run mutation testing on this repo:

!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" mutate $ARGUMENTS`

Show the runner's output above to the user verbatim, in a code block. If it starts with a usage error, say the arguments were refused and show the usage; nothing ran. Otherwise say in one line what the verdict is. A SKIP is not a pass: name each skipped check and its reason. Do not rerun the checks and do not fix anything unless the user asks.
