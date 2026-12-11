# What the engine was proven on

Before the plugin's first release, the runner was run by hand against two real private repos,
and then as the plugin against the first of them. This page records what those runs proved. The repos aren't named; their
shape is what matters.

- **Repo A: a .NET service with a Python side.** Two tested C# projects (about 85 source files)
  and a third with no test project, 60 gated source files in all; NuGet with central package
  management; Stryker.NET and ReportGenerator in a local tool manifest. An earlier, hand-run
  mutation and CRAP setup had left its reports in the repo, which gave the runner something to
  match.
- **Repo B: a .NET API with a React frontend.** A .NET backend and its tests through one
  `.slnx`, a Vite + React + Vitest frontend whose tests import JSON from outside the package, and
  Python tools with no recipe.

## CRAP (.NET) matches ReportGenerator

Repo A's coverage was fed to both the runner and ReportGenerator 5.5.11:

| Data | Methods matching |
|---|---|
| The earlier setup's coverage and CRAP reports | 860 of 860 |
| Fresh coverage from the runner | 938 of 938 |

ReportGenerator leaves out synchronous lambdas, which the runner scores as their own methods;
those are the only extras.

The `crap-allow` marker compares unrounded: a method scoring 12.008 fails `crap-allow: 12` and
passes `crap-allow: 12.01`. A marker without a reason fails. A changed method in a project
without tests is `ERROR` ("changed but missing from coverage"), so such projects are left out
with `excludeAssemblies` on purpose, not by accident.

## Mutation (Stryker.NET) matches Stryker's own numbers

- **Counts.** The runner's mutation counts matched Stryker.NET's own log summaries on all 21
  earlier runs of repo A: tested, no coverage and score in all 21, ignored and compile errors too
  in 16. The other 5 were `--mutate` runs, where Stryker's log counts ignored and compile-error
  mutants over every file but the JSON report leaves out what the filter removed; only the
  counts that decide the gate are comparable there.
- **Mutant by mutant.** A fresh run matched an earlier report on every file whose source was
  byte-identical in both: 923 mutants across 77 files, 0 different.
- **The verdict.** A run that widened to every critical-path file (a shared build file changed)
  found the same five survivors and one no-coverage mutant the earlier hand-run setup had left, and
  failed on them. `mutate --all` gave the same six.
- **Zero mutants** (an interface file) is `SKIP`, never a pass.
- **Flaky status.** One mutant flips between Killed and Timeout from run to run; both count as
  detected, so the verdict doesn't change.
- `criticalPaths` has to name only projects a test project references: Stryker.NET mutates
  nothing else, and a planned file it never mutates is `ERROR`.

## TypeScript CRAP matches ESLint

A proof of concept scored every function in every covered file of repo B's frontend: 35 files,
246 functions, 0 mapping errors, and all 246 complexities equal to ESLint's `complexity` rule. A
hand check of one function agreed on statements, coverage, complexity and score.

## StrykerJS

- Repo B's tests import files outside the frontend package, so StrykerJS's default sandbox
  (the package only) fails its initial test run. `sandbox: "repo"` exists for this: StrykerJS
  starts from the repo root, the other stacks and `outputDir` stay out of the copy, and Vitest
  is pointed at the package's own config, which must set `root`.
- On one file the runner's result matched StrykerJS run by hand: 38 killed, 6 survived, `FAIL`.
  A types-only file gave 0 mutants and `SKIP`.

## CodeScene against the real `cs`

cs 1.0.58 was run on repo A under three logins:

| Login | Check |
|---|---|
| Valid token | `FAIL` on the one changed file below 10 (9.68), the other scored 10 |
| Invalid token | `SKIP`: `License check failed: [401] …` |
| No token and no `cs auth login` | `SKIP`: not logged in |

What the real tool showed that the test suite's fake `cs` had wrong, all fixed:

- Signed out, `cs auth status` exits 1 and prints nothing (the fake printed a status). That now
  counts as not logged in.
- An invalid token still shows as `signed_in`; the licence failure only comes at `cs delta`.
- `cs version` needs no login, so a bad licence never shows there.
- `cs delta` lists only files whose score or findings changed, so `cs review` scores every
  changed file.

18 of repo A's 60 gated source files get no score from cs (`No scorable code in file`), some of
them with logic in them (a validating record struct, top-level-statement `Program.cs` files).
That is why `codescene.unscored` exists.

## Semgrep on C# isn't worth it

`p/csharp` parsed 88.8% of repo A's C# files and 95.3% of repo B's; the partial parses are C# 12
primary constructors and raw interpolated strings. It found nothing on repo A and one false
positive on repo B, nothing the Roslyn analyzers missed. The Semgrep check stays TypeScript-only.

## The gates find real gaps

Against 40 commits of repo B, the checks surfaced what a newcomer would want to know, and none
of it passed by accident:

- Dependencies missing from `node_modules` or from the lock file (ESLint, the coverage provider,
  StrykerJS, Stryker.NET) are `ERROR`, not a skipped pass.
- `strict` off in two tsconfigs, 17 type-checked lint errors, 7 failing tests on the default
  branch, 4 CRAP failures, 13 new clones.
- Secrets-like test fixtures for gitleaks to review, and OSV advisories in dev dependencies.
- OSV-Scanner sees no .NET packages until NuGet lock files are committed: with central package
  management no project file shows resolved versions. Repo A passed once they were.

## The plugin: init, hooks and guard

On repo A, on a branch:

- `init` printed a preview, wrote nothing until `--apply <id>`, and a second run said
  `changes: none`. It turned an ignore-all `.claude/` into `.claude/*` with `!` lines, so local
  settings stay local.
- The commit hook ran on the index, refused while a gated path had unstaged or untracked
  changes, and passed or blocked as the checks said. The push hook did the same on the pushed
  range.
- A push that widens mutation to every critical-path file (any config or dependency change does)
  took 386 to 590 seconds, mostly Stryker.NET; the hook's limit is 3600.
- A PowerShell command mentioning git commit or push is refused, with a message to use Bash.
- With the plugin disabled, every session started with "quality gates NOT active in this repo"
  and Claude's commit and push were blocked. `--plugin-dir` doesn't satisfy the guard: the plugin
  lists as `quality-gates@inline`.
