# Contributing

Issues and pull requests are welcome. For a security problem, don't open an issue: see
[SECURITY.md](SECURITY.md).

## Set up

You need Node 24 and git. The gates of this repo also use gitleaks, semgrep and osv-scanner at
their pinned versions; `node runner/cli.mjs doctor` lists what is missing and how to install it.

```sh
npm install
npm run check      # typecheck, lint and tests: run it before every commit and push
npm run lint       # eslint alone (typescript-eslint recommendedTypeChecked)
node runner/cli.mjs --mode manual --base main --report-only   # the gates, on the engine itself
```

## Working with Claude in this repo

This repo is gated by its own plugin: `init` has run here, so the committed
`.claude/settings.json` enables the plugin and installs the guard. In a fresh clone the guard
says "quality gates NOT active in this repo" and blocks Claude's `git commit` and `git push`
until the plugin is installed. From a terminal in the clone:

```sh
claude plugin marketplace add kolejniczak/claude-quality-gates
claude plugin install quality-gates@claude-quality-gates --scope local
```

Then start a new session. Don't work around a blocked commit or push: fix what the checks
report. `CLAUDE.md` says the same to Claude.

## Develop

- **Pre-push hook.** `.githooks/pre-push` runs `npm run check` before every push. Turn it on
  once per clone with `git config core.hooksPath .githooks`. Bypass it deliberately with
  `git push --no-verify`.
- **Config.** The engine has its own `.claude/quality-gates.json`. Since `init` ran here, git
  also tracks `.claude/settings.json` and the guard copy `.claude/hooks/quality-gates-guard.mjs`
  (re-run `init` after rebuilding the guard with `node tools/build-guard.mjs`). The gates are on
  here too: Claude's commits and pushes in this repo go through them.
- **Mutation scope.** Its `criticalPaths` are the pure modules. The push gate here runs no
  mutation (`stryker-js` has `runOn: ["manual"]`): every critical file scores below 100%, and
  the stack path `.` widens any test change to all of them, hours past the hook's timeout.
  `/quality-gates:mutate` still uses the list. Its `timeoutSeconds` is 21600 (6 h): the
  widened run over all of them (2,700 mutants) outlasts the default 2 h. Its `concurrency` is
  4: with StrykerJS's default 23 runners here, memory ran out and timeouts inflated the
  scores. StrykerJS core and its Vitest runner are dev dependencies, both pinned at the same
  exact version, as the check requires. StrykerJS brings
  `typed-rest-client`, which pins `qs` 6.15.1 (OSV advisories); the `overrides` entry in
  `package.json` lifts it to 6.17.1. Remove it once a StrykerJS release no longer needs it.
- **External data.** Tool reports, configs and syntax trees enter as `unknown`
  (`runner/json.mjs`). Each one is checked once where it is read, and is typed after that. A
  report that fails the check is the check's `ERROR`.
- **Code Health.** The `codescene` check holds changed source files at Code Health 10.0 (it is
  SKIP without the `cs` CLI and a login or token). Clearing a finding:
  [docs/refactoring-to-code-health-10.md](docs/refactoring-to-code-health-10.md).
- **Reference.** How each check works, and the config: [docs/reference.md](docs/reference.md).
  Cutting a release: [docs/releasing.md](docs/releasing.md).

## The engine on its own gates (2026-11-17)

A snapshot from that date, kept as a record:

- **Pass:** tsc, eslint, vitest, gitleaks, semgrep and osv-scanner. osv-scanner has 30-day
  exceptions for advisories with no fix: picomatch, and since 2026-12-09 minimatch 10.2.6,
  which StrykerJS requires.
- **Still open then:**
  - TS CRAP: 49 functions at or over 10. The worst are `main` in `cli.mjs` at 55, and the
    schema validator's `check` at 41.
  - TS CRAP also stops with ERROR on `tools/*.mjs`. The tests run those scripts as
    subprocesses, so Vitest never measures them.
  - jscpd flags the two Stryker checks' import lists as a 6-line clone.
