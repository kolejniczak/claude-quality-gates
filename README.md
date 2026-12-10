# claude-quality-gates

The engine of the `quality-gates` Claude Code plugin: a Node runner (ESM, Node 24, zero runtime
dependencies) that runs a repo's quality gates and reports each one as `PASS`, `FAIL`, `ERROR` or
`SKIP`. The design is in tempo's `.scratch/shared-quality-gates/spec.md`.

**Status: phase 3, ready to release as `0.1.0`.** This repo is both the plugin
(`.claude-plugin/plugin.json`) and its marketplace (`.claude-plugin/marketplace.json`). The plugin
gates Claude's `git commit` and `git push` through the runner, ships the `/quality-gates:*`
commands and the principles skill, and `init` installs a guard that blocks Claude's commits
while the plugin is missing. The gates are switched on in tempo (branch `quality-gates/switch-on`)
and in this repo. How to run it on each repo: [docs/running-on-tempo.md](docs/running-on-tempo.md),
[docs/running-on-cebularz2.md](docs/running-on-cebularz2.md).

## Install the plugin (first time, from a terminal)

`/quality-gates:init` exists only once the plugin is installed, so the first install is from a
terminal. The repo is private: git on the machine must be able to clone
`https://github.com/kolejniczak/claude-quality-gates.git` (Git Credential Manager, or
`gh auth setup-git`).

```sh
claude plugin marketplace add kolejniczak/claude-quality-gates
cd <the repo to gate>
claude plugin install quality-gates@claude-quality-gates --scope local
```

Install with `--scope local`, inside the repo to gate. A plugin enabled at user scope gates every
repo, and a repo with no `.claude/quality-gates.json` then blocks every commit Claude makes
(`ERROR config: No config at .claude/quality-gates.json`), since the hook fails closed.

Then start `claude` in that repo and run `/quality-gates:init`. It writes nothing: it prints a
preview with every change as a diff (the config, the `.gitignore` un-ignore lines, the shared
`.editorconfig`, pinned tools, the guard, `.claude/settings.json` and the line in `CLAUDE.md`)
and ends with the line to apply it, `/quality-gates:init --apply <id>`. Read the diffs, apply,
and commit the result. A second `init` says `changes: none`. Then run `/quality-gates:doctor`: it
lists every tool the checks that are on need, with the pinned and found versions and the install
command of each one missing or wrong, all at once.

`.claude/settings.json` pins the marketplace to the plugin's tag (`ref: v0.1.0`, or a commit
with `--ref <sha>`) and enables the plugin for the project, so a teammate who opens the repo is
asked to install it from there. Its guard runs at `SessionStart` and before every Bash and
PowerShell command: while the plugin is missing, disabled, or at another version or ref, the
session shows "quality gates NOT active" and Claude's `git commit` and `git push` are blocked.
The message names each cause and the command or commands that fix it, in order (in a fresh
checkout: the `marketplace add`, then the `install` above).

## The plugin

- **Hooks** (`hooks/hooks.json`). Every Bash command goes to `runner/hook.mjs`. When it makes a
  git commit (also chained, after `cd … &&`, or with `git -C`), the commit checks run on the
  index; for a git push, the push checks run on what is pushed. A line it cannot read but that
  mentions `git` with `commit` or `push` is gated anyway. A PowerShell command that mentions git
  with commit or push is refused: run those through Bash. A crash or a timeout (3600 s) blocks.
- **Commands.** `/quality-gates:check` (the push checks on the manual scope, report-only),
  `/quality-gates:mutate [path | --all]`, `/quality-gates:init`, `/quality-gates:audit`
  (read-only audit of the whole repo), `/quality-gates:doctor` (every tool the checks need,
  report-only). Each is user-invoked only.
- **Skill.** `principles`: Make it Work, Make it Right, Follow Practice.
- **Guard.** `guard/quality-gates-guard.mjs`, built from the runner's parser modules by
  `node tools/build-guard.mjs`. `init` copies it to `.claude/hooks/quality-gates-guard.mjs`; it
  has no dependency on the plugin, so it works when the plugin is gone.

## Release checklist (after `v0.1.0` is tagged and pushed)

Push the tag with the merge into `main`. This repo's committed settings already pin
`ref: v0.1.0`, so until the tag exists a new worktree has no install the guard accepts, and
Claude's commits there are blocked.

Run in a fresh session; record each result here with the date. Steps 3 and 4 change only
untracked or uncommitted state; put each change back before the next.

1. **Clean install.** In PowerShell, `$env:CLAUDE_CONFIG_DIR = "$env:TEMP\qg-clean-profile"` (a
   new, empty folder), log in, then follow "Install the plugin" above in a throwaway clone of
   tempo's `quality-gates/switch-on` branch. `claude plugin list --json` there shows
   `quality-gates@claude-quality-gates` at `0.1.0`, enabled, and no `readFromFolder`.
2. **Retire the local test install** (back on the real profile). The folder marketplace from
   tickets 09 and 10 has the same name as the GitHub one and wins over it, so remove it:
   `claude plugin uninstall quality-gates@claude-quality-gates --scope local` in
   `C:\src\claude-quality-gates-p3-10` (if that worktree still exists), then
   `claude plugin marketplace remove claude-quality-gates` **from a folder outside any gated
   repo**: run inside one, it also deletes that repo's committed `extraKnownMarketplaces` and
   `enabledPlugins` entries from `.claude/settings.json` (seen in ticket 10; check
   `git status` after). Add the GitHub marketplace and
   install with `--scope local` in `C:\src\tempo-p3-09` and in this repo's main checkout, as in
   "Install the plugin".
3. **tempo pins `v0.1.0`.** In `C:\src\tempo-p3-09` (branch `quality-gates/switch-on`), run
   `/quality-gates:init` with no `--ref`. The preview moves the pin from `c99705de…` to
   `ref: v0.1.0` and the guard to `--expect-version 0.1.0`; apply and commit it with the owner's
   OK. A new session there is quiet (the guard prints nothing), and a commit is gated (it prints
   its scope and checks).
4. **NOT active, four ways**, in that tempo worktree. Each gives "quality gates NOT active in
   this repo" at session start, and Claude's `git commit` and `git push` are blocked
   (`quality-gates guard blocked this command.`):
   - a wrong `ref`: `.claude/settings.json`'s marketplace `ref` set to `v0.0.9`;
   - a wrong version: both guard entries' `--expect-version` set to `0.0.9`;
   - disabled: `claude plugin disable quality-gates@claude-quality-gates --scope local`;
   - uninstalled: `claude plugin uninstall quality-gates@claude-quality-gates --scope local`.
5. **This repo.** `main` after the merge pins `v0.1.0` the same way. A session in the main
   checkout is quiet, and a commit there is gated.
6. **Betterleaks.** `gh release list -R betterleaks/betterleaks`: no stable v2 means Gitleaks
   stays (last checked 2026-11-25: newest `v2.0.0-rc.14`, a prerelease; stable `v1.10.1`).

## Run

```sh
node runner/cli.mjs --mode manual --report-only            # from inside the repo to check
node runner/cli.mjs --mode manual --base origin/main --repo C:/src/tempo --report-only
node runner/cli.mjs --mode manual --whole --report-only    # every file in the repo
node runner/cli.mjs --mode commit --only gitleaks
node runner/cli.mjs mutate                                 # critical-path files changed in scope
node runner/cli.mjs mutate connector/src/App.Core/Calc.cs  # one path (file or folder)
node runner/cli.mjs mutate --all                           # every critical path
node runner/cli.mjs doctor                                 # the tools the checks need
```

- `doctor` reads the config and reports Node (against `engines`), git and every tool an enabled
  check needs: pinned version, found version (or `not found`), and the install command of each
  one missing or at another version. It never installs anything. It exits 0 when every tool is
  there at its pin, 1 otherwise, and 1 without a usable config, when it lists what each check
  would need. `/quality-gates:doctor` runs it and exits 0, like the other commands.

- `mutate` runs only `stryker-net` and `stryker-js`, on the manual scope (`--base` works). A
  path that holds no source file of a gated stack is a usage error (exit 2).

- `--mode commit` checks the index. It refuses to run when a gated path has unstaged or untracked
  changes.
- `--mode push` checks `@{u}..HEAD`. Without an upstream it uses the merge-base with
  `baseBranch` (or `origin/HEAD`, then `main`). With no base at all it checks the whole history,
  and if none of these can be computed it blocks.
- A push checks exactly the commits. It refuses to run when a gated path has uncommitted changes.
- `--mode manual` resolves the same base as push, and `--base <ref>` overrides it. It checks the
  working tree, including uncommitted changes anywhere, and its state id gets `+dirty:<hash>`.
- `--mode manual --whole` checks every file in the repo, from the root, instead of a range from a
  base. It can't be combined with `--base` or `mutate`. `/quality-gates:audit` uses it, with every
  check except mutation.
- `--only` takes known check names. An unknown name is a usage error (exit 2), so a typo never
  becomes a run of nothing that passes.
- `--require <check,...>` names checks that must actually run, e.g. `--require codescene`
  when Code Health must actually be measured. A named check that comes back `SKIP`, or that does
  not run because the repo's stacks don't configure it or the mode doesn't run it, blocks. It
  works with `mutate` too. Each name must be a known check that the run selects (inside `--only`,
  or a mutation check for `mutate`); otherwise it is a usage error (exit 2). The run report lists
  the names under `required`.
- With no `osv-scanner.toml`, the runner passes an empty `--config`, so no nested config applies
  without being audited. A `[[PackageOverrides]]` entry that ignores a whole package fails the
  check.
- Every run prints its scope, the Git state it checked (`index:<tree>` or
  `commit:<sha>[+dirty:<hash>]`) and the config hash.
- Exit codes:
  - `0`: no required check failed.
  - `1`: blocked. A required check is `FAIL` or `ERROR`, a `--require` check is `SKIP` or did not
    run, or the config or scope is unusable.
  - `2`: bad arguments.
- `--report-only` always exits `0`.

Reports go to `<outputDir>/<timestamp>-<mode>/`, with one folder per check and a `result.json`,
plus `<outputDir>/last-run.json`. The runner refuses an `outputDir` that git does not ignore.
`outputDir` is a literal repo-relative folder, like a stack path but never `.`: `out`, not `out/` or `./out`.

## Config: `.claude/quality-gates.json`

Validated against [`schema/quality-gates.schema.json`](schema/quality-gates.schema.json). Minimal:

```json
{
  "stacks": {
    "dotnet": { "paths": ["connector"], "solution": "connector/App.slnx" },
    "typescript": { "paths": ["frontend"] },
    "python": { "paths": ["tools"] }
  },
  "criticalPaths": ["connector/src/App.Core/**"]
}
```

- Stack paths, `jscpd` paths and `osv-scanner` paths are literal repo-relative paths, not globs:
  `.` for the repo root, otherwise names joined by single `/`, with no `*` or `?`, no trailing
  `/`, and no `.` or `..` segment. A path covers itself and everything under it. `packages/*` is
  refused: list each package instead.
- Each `typescript` path is a package folder with `package.json` and an npm lock file; each
  `dotnet` path is a folder; a `python` path may be a file or a folder.
- `criticalPaths` are repo-relative globs where mutation testing applies: `**` spans folders, `*`
  stays inside one, and a plain path covers everything under it. The default is `**`.

Each check takes `required` (default `true`), `runOn` (`commit`/`push`/`manual`) and
`timeoutSeconds`, plus its own settings:

| Check | Kind | Runs on | Settings (defaults) |
|---|---|---|---|
| `dotnet-tests` | whole-area | commit, push, manual | `dotnet test <solution> --collect "Code Coverage;Format=cobertura"` |
| `crap` | change-scoped | push, manual | `limit` 10 |
| `tsc` | whole-area | commit, push, manual | `projects` (tsconfig.json, or the projects a solution tsconfig references) |
| `eslint` | whole-area | commit, push, manual | — |
| `prettier` | whole-area | commit, push, manual | — |
| `vitest` | whole-area | commit, push, manual | — |
| `ts-crap` | change-scoped | push, manual | `limit` 10 |
| `jscpd` | change-scoped | push, manual | `paths` (the gated paths), `format`, `ignore` (`**/bin/**,**/obj/**,**/node_modules/**,**/dist/**,**/coverage/**`), `minTokens` |
| `gitleaks` | change-scoped | commit, push, manual | — |
| `codescene` | change-scoped | commit, push, manual | `target` 10, `unscored` (none) |
| `semgrep` | change-scoped | push, manual | `configs` (`p/typescript`, `p/react`, `p/javascript`) |
| `osv-scanner` | whole-area | push, manual | `config` (`osv-scanner.toml`), `paths` (`.`) |
| `stryker-net` | change-scoped | push, manual | — (thresholds are fixed at 100) |
| `stryker-js` | change-scoped | push, manual | `sandbox` (`package`, or `repo`), `vitestConfig` |

The TypeScript checks run in each package that has a change, and are SKIP with the reason when
none has.

Python folders have no recipe, so every run lists them as "not gated (no recipe)".

`codescene.unscored` lists source files CodeScene returns no score for and that a person has
reviewed. An entry says "this exact content was reviewed and may be unscored", not "this file has
nothing to measure":

```json
"codescene": {
  "unscored": [
    { "path": "tools/semgrep-trial.mjs", "blob": "<40 hex characters>", "reason": "top-level CLI script; reviewed 2026-11-18" }
  ]
}
```

`path` is the file, `blob` the git blob id of the reviewed content (from
`git -c core.autocrlf=input hash-object <path>`), and `reason` why it may be unscored. Changing a
listed file makes the check `ERROR`, naming the old and new blob ids: review the new content again,
then update `blob`. This repo waives its two top-level scripts this way. The full rules are under
[CodeScene](#codescene-codescene).

`tools.<name>.command` replaces how a tool is started; the tests use it for fake tools.

## Pinned tools

The runner checks versions and never installs anything. A missing tool, or one at a different
version, is `ERROR`, and the message names the install command. Every pin and install command
is in `runner/pins.mjs`; the checks, `init` and `doctor` read them from there.

| Tool | Version | Notes |
|---|---|---|
| gitleaks | 8.30.1 | Run with `--exit-code 2`, because gitleaks also exits 1 on its own errors. Stays until Betterleaks v2 ships stable (on 2026-11-23 the newest v2 was still rc.9). |
| osv-scanner | 2.7.1 | `scan source -r … --config … --format json --output-file …` |
| jscpd | 5.4.2 | Through `npx --yes jscpd@5.4.2`: `--baseline-from-ref <merge-base> --fail-on-new-clones --fail-on-empty` |
| semgrep | 1.185.0 | `pipx install semgrep==1.185.0`; the runner sets `PYTHONUTF8=1`. |
| cs (CodeScene CLI) | 1.0.58 | Optional: missing is SKIP, not ERROR. |

Repo tools come from the repo, never from the plugin:

- **TypeScript tools** (typescript, eslint, prettier, vitest, @vitest/coverage-istanbul,
  @typescript-eslint/typescript-estree, @stryker-mutator/core and vitest-runner) come from the
  package's `package-lock.json`. The installed copy in `node_modules` must match the lock; if it
  doesn't, the message says `npm ci`. A tool missing from the lock names its
  `npm install --save-dev` command. Only npm lock files are read for now.
- **Stryker.NET** comes from the `dotnet-tools.json` nearest the solution, and is started as
  `dotnet stryker`. The `Version:` banner it prints must match the manifest.

## CRAP (.NET)

`CRAP = c² × (1 − cov)³ + c`:

- `c` is the method's cyclomatic complexity from Microsoft Code Coverage Cobertura.
- `cov` is covered lines divided by lines with sequence points.
- Line hits are merged across reports before scoring.

Naming follows the source, not the compiler:

- An async or iterator `MoveNext` is reported under its method's name.
- A local function keeps its own name.
- A lambda is `Method (lambda n_m)`.

Only methods that overlap changed lines are scored. Generated files and `*.Tests` assemblies are
skipped. If a changed project is missing from the coverage, the check is `ERROR`.

### Limits and `crap-allow`

- **Limit.** The limit is the first failing score: CRAP 10 fails.
- **Ceiling.** `// crap-allow: <score> — <reason>` above a method sets its ceiling, the highest
  score it may have.
- **Unrounded comparison.** Both compare the unrounded score. `RunAsync` at 12.008 (shown as
  12.01) breaks `crap-allow: 12` and passes `crap-allow: 12.01`.
- **Markers.** A marker without a reason fails the check. Every marker is listed in the result.

`tools/crap-parity.mjs <repoRoot> <coberturaDir> <reportGeneratorXmlDir>` compares the runner's
scores with ReportGenerator's.

## TypeScript recipe

| Check | What it runs | Fails on | ERROR on |
|---|---|---|---|
| `tsc` | `tsc --showConfig` and `tsc --noEmit --pretty false -p <project>`, per project | a type error; a project that does not resolve to `strict: true` | a TS5xxx/TS6xxx option or project error; a solution tsconfig with no references |
| `eslint` | `eslint --print-config <a source file>`, then `eslint . --format json --output-file …` | any error **or warning** (like `TreatWarningsAsErrors`); a config without `recommendedTypeChecked` (`@typescript-eslint/no-floating-promises` off) or, in a React package, without `react-hooks` (`rules-of-hooks` off) | exit 2; an unreadable report; no file linted |
| `prettier` | `prettier --check .` (SKIP where the package does not declare Prettier as a dependency, a `prettier` key or a config file) | an unformatted file | exit 2; a declared Prettier missing from the lock |
| `vitest` | `vitest run --coverage.provider=istanbul --coverage.reporter=json --reporter=json …` | a failing test, or any non-zero exit with passing tests (a coverage threshold) | no tests ran; no coverage written; `@vitest/coverage-istanbul` not at vitest's version |

- A `tsconfig.json` with `"files": []` and only `references` is a solution file. `tsc -p` on it
  checks nothing, so the runner checks each referenced project instead.
- Every TypeScript check first confirms that `node_modules` matches the lock file. A stale install
  is one ERROR that says `npm ci`, not a list of misleading type errors.

## TS CRAP (`ts-crap`)

Same formula and limit as .NET. Implemented in `runner/checks/ts-crap.mjs`, a pure function.

- **Complexity.** It is 1 plus each decision point in the function's own code. Nested functions
  are their own units. The decision points are `if`, `?:`, `case`, the loops, `catch`, `&&`,
  `||`, `??`, the logical assignments, default parameters and `?.`. On cebularz2 this equals
  ESLint's `complexity` rule for all 246 functions.
- **Coverage.** Each Istanbul statement is assigned to the innermost function whose range contains
  its **start**. Vitest's source maps keep starts exact, but ends are only roughly right: often
  `null`, or a few columns off. So an end is checked by line only. A statement that spans a whole
  function, such as `const f = () => …`, belongs to the enclosing scope. Coverage is covered
  statements over the function's own statements. A function with no statements is covered if
  Istanbul counted a call.
- **Mapping.** Every source function must match exactly one Istanbul function, by Istanbul's
  declaration position, and every Istanbul function must match a source function. Anything else
  is `ERROR`: a missing or doubled function, stale coverage, or a statement that crosses a function
  boundary. There is one exception. A transform writes a synthetic constructor for class field
  initialisers when the class has none; it is listed, not scored.
- **The parser** is `@typescript-eslint/typescript-estree`, loaded from the target package's own
  `node_modules` at the version its lock file pins. The runner therefore has no runtime
  dependency, and it parses with the TypeScript the repo uses. typescript-estree comes with
  `typescript-eslint`, which the recipe's ESLint config needs anyway.
- **Coverage source.** Coverage comes only from this run's `vitest` check. If vitest did not
  pass, the check is `ERROR`. A changed source file that is missing from the coverage is `ERROR`.
  Tests, configs and `.d.ts` files are not scored.
- **Untested files.** Vitest 4 and later put only the files tests load into coverage; Vitest 3 and
  earlier also listed untested files, at 0%. So with a current Vitest, a changed source file that
  no test imports is `ERROR` ("no Istanbul coverage"), not a high score.
- **Vite's two transforms.** The mapping works with both.
  - **esbuild** (Vite ≤ 7, Vitest ≤ 3) records an arrow function's declaration at the arrow. It
    also moves class fields into a synthetic constructor.
  - **oxc** (Vite 8, Vitest ≥ 4) records an arrow function's declaration at its variable's name,
    and keeps class fields where they are.
  - The ts-crap check handles both: a variable declarator owns the arrow that initialises it.
- **Fixture and PoC tools.**
  - The fixture in `test/fixtures/ts-crap/` has real Vitest/Istanbul output from both transforms.
    `coverage-final.esbuild.json` came from Vitest 3.2.7. `coverage-final.oxc.json` comes from
    this repo's Vitest, regenerated with `node tools/ts-crap-fixture.mjs`. The expected scores in
    `test/ts-crap.test.mjs` are hand-calculated, and are checked on both.
  - `node tools/ts-crap-poc.mjs <packageDir> <coverage-final.json>` scores a whole package.
- **Status.** The proof of concept passed, so `ts-crap` is required by default.

## Mutation (`stryker-net`, `stryker-js`)

- **Which files are mutated** (`runner/mutation/plan.mjs`):
  - **Normal run:** the changed source files under `criticalPaths`.
  - **Widened run:** if a test, dependency or config file of the stack changed, every critical
    source file.
  - **`mutate --all`:** every critical source file.
  - **`mutate <path>`:** the source files under that path.
- **Stryker.NET.** The runner runs `dotnet stryker --solution … -m **/<file> … --break-at 100
  --threshold-high 100 --threshold-low 100 -r json -O …` from the solution folder.
  - Exit 0 means done, and 2 means the score is below break-at. Anything else is `ERROR`.
  - A requested file missing from the report is `ERROR`: the selection was wrong, or the file
    belongs to no project Stryker mutated (a project without tests).
- **StrykerJS.** The runner writes the config itself: the Vitest runner, `thresholds {high: 100,
  low: 100, break: 100}` and a JSON reporter. So the repo cannot weaken the thresholds.
  - `disableTypeChecks: false`. By default StrykerJS adds `// @ts-nocheck` to the sandbox
    copies of test and source files and removes their other `// @ts-…` directives. That moves
    lines, so a test that reads a copied file by position fails the dry run: this repo's ts-crap
    fixture is matched to its recorded coverage by line. The sandbox is still instrumented and
    mutated. With the directives left in place, a test or build step that checks types (Vitest's
    `typecheck` mode, a `tsc` step) can now report a mutant's type error and fail on it.
  - `vitest.pool: 'forks'`, as `vitest run` uses. StrykerJS's own default is worker threads,
    which give each test a case-sensitive copy of the env: on Windows `COMSPEC` stays but
    `comspec` is gone. A test that spawns a `.cmd` through a shell, with a PATH that leaves out
    the system folder, then fails with `spawn cmd.exe ENOENT` and so fails the dry run. The
    pool is set even when the repo's Vitest config names its own; StrykerJS always overrode it.
  - `dryRunTimeoutMinutes`: the check's `timeoutSeconds` in minutes, rounded up (120 by
    default). StrykerJS's own 5 minutes is too short for a large suite under per-test coverage,
    and the check's timeout already bounds the whole run.
  - `concurrency`, only when the policy sets it: how many test runner processes StrykerJS
    starts. Its default is one fewer than the logical CPUs. On a large suite that many runners
    can run the machine out of memory, and a mutant whose tests are only slowed by the others
    ends as a timeout, which counts as detected and so inflates the score.
  - StrykerJS exits 1 both when the break threshold fails and on its own errors. So exit 1
    without a survivor is `ERROR`.
  - With zero mutants, StrykerJS still starts its dry run and stops without a report. Its
    "Instrumented N source file(s) with 0 mutant(s)" line makes that a SKIP.
  - `sandbox: "repo"` handles tests that import files outside the package. See
    [running-on-cebularz2.md](docs/running-on-cebularz2.md#4-the-proof-branch).
- **Results**, per the spec's table:
  - zero evaluated mutants is `SKIP`, with the file count;
  - a survivor or a no-coverage mutant is `FAIL`;
  - a report whose thresholds are not 100/100 is `ERROR`;
  - a file outside the plan with tested mutants is `ERROR`;
  - an exit code that disagrees with the report is `ERROR`.
  Every result counts killed, survived, no-coverage, timeout and ignored mutants.
- **Suppressions** (`runner/mutation/suppressions.mjs`):
  - Stryker.NET: `// Stryker disable once <Mutator> : <reason>`.
  - StrykerJS: `// Stryker disable next-line <Mutator>: <reason>`.
  - A suppression fails without a known mutator name or a reason, and with `all`. Stryker.NET
    silently reads an unknown name as `Statement`.
  - New suppressions (on changed lines) are listed in every result.
- **Parity.** `node tools/mutation-parity.mjs logs <metricsDir>` compares the runner's counts
  with Stryker's own log summaries. `node tools/mutation-parity.mjs runs <old> <new>` compares
  two reports mutant by mutant for files whose source is identical.

## CodeScene (`codescene`)

`cs delta --output-format json --include-metadata <merge-base>` (`--staged` at commit), target
10.0 for every changed .NET or TypeScript source file.

- Changed files that delta does not list, or lists without a `new-score`, are scored with
  `cs review`.
- A null score (an explicit `new-score: null`, or `cs review` printing `"score": null`) means cs
  returned no score, cause unknown. `cs review` output that is not `{ score, review }`, with a
  number or null score, cannot be read.
- Every changed file is scored before the status is decided. It is `ERROR` when any file has no
  score and is not waived, its `cs review` fails or its output cannot be read, naming every such
  file; then `FAIL` when any file is below target; then `PASS`. On `ERROR` the below-target
  findings are kept in the result.
- `codescene.unscored` waives a file cs returns no score for, but only for content a person has
  reviewed: each entry is `{ path, blob, reason }`. `path` is a literal repo-relative path, as
  for stack paths; `blob` is the git blob id of the reviewed content, 40 lowercase hex characters
  (`git -c core.autocrlf=input hash-object <path>`; a SHA-256 repo sees every waiver as changed,
  which fails closed);
  `reason` says why, and must not be blank. It means this content was reviewed and may be
  unscored, not that the file has nothing to measure; cs gives the same null for a file that does
  not parse.
  - A listed file whose blob matches gets a note and is listed in `details.unscored`: neither a
    finding nor a score.
  - When every changed source file in scope is waived, nothing was measured, so the check is
    `SKIP` rather than `PASS`, e.g. "CodeScene returned no scores (2 files, all listed in
    codescene.unscored)", with the notes and `details.unscored` kept. A SKIP never blocks.
  - A listed file in the change scope that now gets a score is scored as any other (`PASS`, or a
    `FAIL` finding below target), with a note that its entry is no longer needed. An entry for a
    file outside the change scope is not judged.
  - A listed file whose blob differs is `ERROR`, naming both ids in full. Any change to a listed
    file therefore needs a new review, then the entry's `blob` updated to the new id. An unlisted
    file stays `ERROR`.
  - The blob id is git's hashing of the working-tree file in every mode, which is the checked
    content because commit mode refuses unstaged changes on gated paths and push mode refuses
    uncommitted ones. The hash normalizes CRLF to LF whatever the repo's `core.autocrlf`, so CRLF
    and LF checkouts of the same content agree; a file the repo's attributes mark `-text` is hashed
    as committed. To compute an entry's blob by hand, use the same normalization:
    `git -c core.autocrlf=input hash-object <path>`.
  - An entry that cannot be used is `ERROR` naming it, before any `cs` call: two entries for the
    same path; a path that is not in the working tree under exactly that spelling (case included);
    a directory, or a symbolic link (the entry itself, or any directory on its path), since git
    hashes a link's text while cs reads its target; or a file the gate never scores: outside every
    .NET and TypeScript stack path, or classed as config, test, dependency or any other
    non-source file (a `*.config.mjs`, say). The file need not be tracked: a new file can be waived before its first commit.
- A `cs review` that cannot run at all (a timeout, or `cs` failing to start) is `ERROR` naming
  the file. No further file is sent to `cs review`, since each would most likely wait out the same
  timeout; those files are named as not scored. Files scored by delta are still read.
- It is SKIP with a one-line notice when:
  - `cs` is missing;
  - `cs auth status --output-format json` is not `signed_in`, and `CS_ACCESS_TOKEN` is unset
    (signed out, cs 1.0.58 exits 1 there and prints nothing);
  - or any cs command prints `License check failed: [<status>] …`. That is how cs reports an
    invalid or expired licence or token.
- The same prefix without a status (`could not reach CodeScene servers`, SSL errors) is a network
  problem, and `ERROR`, like any other cs error.
- None of this cs behaviour is in CodeScene's docs. It comes from CodeScene's own MCP server,
  which wraps cs, and was checked against real cs 1.0.58 on tempo on 2026-11-23
  ([running-on-tempo.md](docs/running-on-tempo.md), section 7).

## Semgrep (`semgrep`)

`semgrep scan --config p/typescript --config p/react --config p/javascript --metrics=off
--disable-version-check --json` runs on the changed TypeScript source files, with
`PYTHONUTF8=1`.

- Findings on changed lines fail. The rest of a touched file is only counted.
- A parse or rule error, a requested file it did not scan, or a non-zero exit is `ERROR`.
- Suppress a reviewed finding in place with `// nosemgrep: <rule-id>`.
- Most of these registry rules are taint rules that need a recognised source, such as an Express
  request. On plain React code they rarely fire.

## OSV-Scanner exceptions

Each `[[IgnoredVulns]]` entry needs all of the following, or the check fails:

- `id`
- `reason`
- `effectiveUntil`, an unquoted TOML date. `ignoreUntil` is deprecated.
- A `# package: <ecosystem>/<name>` comment inside the entry. OSV-Scanner rejects unknown keys,
  so the package cannot be a key.

An expired entry also fails. A `[[PackageOverrides]]` entry that ignores a whole package fails:
each advisory must be listed under `[[IgnoredVulns]]`. Every result lists the active exceptions.

An entry that expires within 14 days is a note in a change-scoped run, which still passes, and
fails a `--whole` run. Fix the dependency or renew the entry with a fresh review before it
expires and starts blocking commits.

## Scheduled OSV audit

The commit and push gates stay change-scoped: osv-scanner runs only when a lockfile changes. An
advisory published against an unchanged lockfile goes unnoticed until someone runs the check on
the whole repo, so a CI workflow does that weekly and on demand:

    node runner/cli.mjs --mode manual --whole --only osv-scanner --require osv-scanner

It fails on any advisory not in `osv-scanner.toml`, on any entry there that expired, and on any
entry that expires within 14 days. A failed scheduled run notifies the user who last changed the
workflow's `schedule`. In a public repo, GitHub pauses scheduled workflows after 60 days with no
repository activity; re-enable it from the Actions tab.
This repo runs it as [`.github/workflows/osv-audit.yml`](.github/workflows/osv-audit.yml).

**Recipe for a target repo.** Copy this to `.github/workflows/osv-audit.yml`. It needs the
repo's committed `.claude/quality-gates.json` (from `init`). Set `QUALITY_GATES_REF` to the
plugin release you installed (v0.2.0 is the first with this audit). Take the osv-scanner version
from that release's `runner/pins.mjs`, and the checksum from that release's `osv-audit.yml`,
which has it from osv-scanner's `osv-scanner_SHA256SUMS` release file. The plugin goes in
`RUNNER_TEMP`, outside the checkout, so osv-scanner doesn't scan the plugin's own lockfile.

```yaml
name: osv-audit

on:
  schedule:
    - cron: '17 6 * * 1'
  workflow_dispatch:

permissions:
  contents: read

env:
  QUALITY_GATES_REF: v0.2.0
  OSV_SCANNER_VERSION: 2.7.1
  OSV_SCANNER_SHA256: fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8

jobs:
  osv-audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install the pinned osv-scanner
        run: |
          bin="$RUNNER_TEMP/bin"
          mkdir -p "$bin"
          curl -fsSL -o "$bin/osv-scanner" "https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_amd64"
          echo "${OSV_SCANNER_SHA256}  $bin/osv-scanner" | sha256sum -c -
          chmod +x "$bin/osv-scanner"
          echo "$bin" >> "$GITHUB_PATH"
      - name: Get the quality-gates runner
        run: git clone --depth 1 --branch "$QUALITY_GATES_REF" https://github.com/kolejniczak/claude-quality-gates "$RUNNER_TEMP/quality-gates"
      - name: Whole-repo OSV audit
        run: node "$RUNNER_TEMP/quality-gates/runner/cli.mjs" --mode manual --whole --only osv-scanner --require osv-scanner
```

## Develop

```sh
npm install
npm run check      # typecheck, lint and tests: run it before every push
npm run lint       # eslint alone (typescript-eslint recommendedTypeChecked)
node runner/cli.mjs --mode manual --base main --report-only   # the gates, on the engine itself
```

- **Pre-push hook.** `.githooks/pre-push` runs `npm run check` before every push. Turn it on
  once per clone with `git config core.hooksPath .githooks`. Bypass it deliberately with
  `git push --no-verify`.
- **Config.** The engine has its own `.claude/quality-gates.json`. Since `init` ran here, git
  also tracks `.claude/settings.json` and the guard copy `.claude/hooks/quality-gates-guard.mjs`
  (re-run `init` after rebuilding the guard). The gates are on here too: Claude's commits and
  pushes in this repo go through them.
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

**The engine on its own gates (2026-11-17):**

- **Pass:** tsc, eslint, vitest, gitleaks, semgrep and osv-scanner. osv-scanner has 30-day
  exceptions for advisories with no fix: picomatch, and since 2026-12-09 minimatch 10.2.6,
  which StrykerJS requires.
- **Still open, planned for phase 3:**
  - TS CRAP: 49 functions at or over 10. The worst are `main` in `cli.mjs` at 55, and the
    schema validator's `check` at 41.
  - TS CRAP also stops with ERROR on `tools/*.mjs`. The tests run those scripts as
    subprocesses, so Vitest never measures them.
  - jscpd flags the two Stryker checks' import lists as a 6-line clone.
