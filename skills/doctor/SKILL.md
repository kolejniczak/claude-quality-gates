---
name: doctor
description: Report every tool this repo's enabled checks need, plus Node and git: pinned and found versions, and the install command of each one missing or wrong. Installs nothing.
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

quality-gates doctor has run on this repo:

!`node "${CLAUDE_PLUGIN_ROOT}/runner/commands.mjs" doctor $ARGUMENTS`

Show the output above to the user in a code block, copied exactly: do not retype, shorten, reorder or correct any line. If it ends in a `usage:` line, the arguments were refused and nothing ran; say so. Otherwise say in one line what the last line says, and list each tool that is MISSING, WRONG or ERROR with the line under it (its install command, or what went wrong). If there is no usable config, say that no check is on and that `/quality-gates:init` sets one up.

Do not install anything, do not run the install commands yourself, and do not edit any file unless the user asks.
