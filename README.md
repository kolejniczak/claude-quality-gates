# claude-quality-gates

A Claude Code plugin that gates Claude's `git commit` and `git push` on your repo's quality
checks. Before Claude commits, the checks run on what is staged; before it pushes, on the
commits it pushes. A check that fails, or can't run, blocks the commit or push, and the report
says why. It never installs anything, and fails closed: a crash or a timeout blocks too.

The checks, for TypeScript and .NET repos:

- **TypeScript:** `tsc` (strict), `eslint` (type-checked rules, warnings fail), `prettier`,
  `vitest`, a CRAP score per changed function, and StrykerJS mutation testing.
- **.NET:** `dotnet test` with coverage, a CRAP score per changed method, and Stryker.NET.
- **Both:** gitleaks (secrets), jscpd (new duplication), semgrep, osv-scanner (dependency
  advisories) and, optionally, CodeScene Code Health.

The plugin also ships the `/quality-gates:*` commands and a short coding principles skill.

## Requirements

- Claude Code, git, and **Node 24** or later.
- A TypeScript package (`package.json` with a `package-lock.json`) or a .NET solution (`.sln`
  or `.slnx`). In a repo with neither, `init` writes no config, and the gates block every commit.
- The tools of the checks you want, at their pinned versions. You don't need all of them:
  `init` turns on only the checks whose tools it finds, and `doctor` lists the rest with the
  command to install each.
- Tested on Windows and Linux: the test suite passes on both in CI, on Node 24; macOS is not in
  CI yet. CI fakes the external tools, so a real run of each tool has so far been on Windows.

## Install

`/quality-gates:init` exists only once the plugin is installed, so the first install is from a
terminal, inside the repo to gate:

```sh
claude plugin marketplace add kolejniczak/claude-quality-gates
cd <the repo to gate>
claude plugin install quality-gates@claude-quality-gates --scope local
```

Install with `--scope local`. A plugin enabled at user scope gates every repo, and a repo with no
`.claude/quality-gates.json` then blocks every commit Claude makes
(`ERROR config: No config at .claude/quality-gates.json`), since the hook fails closed.

Then start `claude` in that repo and run:

1. **`/quality-gates:init`**. It writes nothing: it prints a preview with every change as a diff
   (the config, the `.gitignore` un-ignore lines, the shared `.editorconfig`, pinned tools: jscpd
   in each package's `package.json`, Stryker.NET in `.config/dotnet-tools.json`, the guard,
   `.claude/settings.json` and a line in `CLAUDE.md`), which checks it turns on and off, and
   ends with the line that applies it, `/quality-gates:init --apply <id>`. Read the diffs, then
   type that line, and run what it says to (`npm install`, `dotnet tool restore`). A second
   `init` then says `changes: none`.
2. **`/quality-gates:doctor`**. It lists every tool the checks that are on need, with the pinned
   and found versions and the install command of each one missing or wrong, all at once.
   Install what it names; to turn on a check that `init` left off, run `init` again.

`.claude/settings.json` pins the marketplace to the plugin's release tag (or a commit, with
`init --ref <sha>`) and enables the plugin for the project, so a teammate who opens the repo is
asked to install it from there.

## First run

Ask Claude to commit `init`'s changes. The commit is gated: you see the scope, one line per
check, a verdict, and where the report is:

```
scope   commit: staged changes (index), 9 files, tree <tree>
…
PASS  gitleaks [4.7s, gitleaks 8.30.1]
PASS  1 PASS, 0 FAIL, 0 ERROR, 0 SKIP
report  .metrics/quality-gates/<timestamp>-commit/result.json
```

`PASS` lets the commit through. `FAIL` (a finding) or `ERROR` (the check couldn't run, such as a
tool gone missing) makes the verdict `BLOCK`; fix what the report names and ask again. `SKIP` (nothing in scope
for that check) never blocks. Each run's reports go to `.metrics/quality-gates/`, which `init`
adds to `.gitignore`.

To run the checks yourself without committing: `/quality-gates:check` (what a push would check,
report-only), or `/quality-gates:audit` (the whole repo).

## "quality gates NOT active"

`init` also installs a guard that doesn't need the plugin. It runs at session start and before
every Bash and PowerShell command. While the plugin is missing, disabled, or at another version
or ref than the repo pins, the session starts with a message that names each cause and the
commands that fix it, in order, and Claude's `git commit` and `git push` are blocked. In a fresh
clone:

```
quality gates NOT active in this repo:
- quality-gates@claude-quality-gates is not installed, and the marketplace claude-quality-gates is not added. Run `claude plugin marketplace add kolejniczak/claude-quality-gates`, then `claude plugin install quality-gates@claude-quality-gates --scope local`.
Until this is fixed, Claude's git commit and git push are blocked here.
```

Run the commands it names, in its order, from a terminal in the repo, then start a new session.
A cause that names no command, such as a ref other than the pinned one, means the installed
plugin and the repo's pin disagree: update the plugin, or run `/quality-gates:init` again to pin
the one you have.

## Commands

| Command | Does |
|---|---|
| `/quality-gates:init` | Sets the repo up: preview first, writes only with `--apply <id>`. |
| `/quality-gates:doctor` | Every tool the checks need: pinned, found, how to install. |
| `/quality-gates:check` | The push checks on your current changes, report-only. `/quality-gates:precheck` is the same without mutation testing, and Claude may run it itself. |
| `/quality-gates:audit` | Every check except mutation, on the whole repo, report-only. |
| `/quality-gates:mutate [path \| --all]` | Mutation testing on the critical paths. |

## More

- [docs/reference.md](docs/reference.md): the config, the pinned tools, each check in detail,
  OSV exceptions and a scheduled OSV audit for CI.
- [docs/proven-on.md](docs/proven-on.md): what the engine was proven on before release.
- [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md),
  [docs/releasing.md](docs/releasing.md).

MIT licensed: [LICENSE](LICENSE).
