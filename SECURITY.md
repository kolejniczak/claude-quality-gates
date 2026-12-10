# Security

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub's private vulnerability reporting:
[open a draft security advisory](https://github.com/kolejniczak/claude-quality-gates/security/advisories/new)
(the repo's **Security** tab, then **Report a vulnerability**). Don't open a public issue for it.

Include what you found, the version or commit, and how to reproduce it. You'll get an answer in
the advisory; a fix is released as a new version, and the advisory is published with it.

## What counts

The plugin runs on every git commit and push Claude makes in a gated repo, and fails closed. Of
most interest:

- a way for a commit or push to get past the gates without the checks running, or with a failed
  check not blocking it;
- a way for repo content (config, tool output, file names) to make the runner or the guard run
  a command it shouldn't;
- the guard reporting the plugin as active when it isn't.

## Supported versions

Only the latest release gets fixes.
