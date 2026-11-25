# Running the quality gates on tempo

How the quality gates run on `C:\src\tempo`: by hand with the runner (sections 1 to 10), and as
the plugin, whose hooks gate Claude's commits and pushes (section 11). This guide stands on its
own, so a new session can follow it without other context.

- **Where things stand.** Phase 3 switched the gates on in a tempo worktree,
  `C:\src\tempo-p3-09` on branch `quality-gates/switch-on`, which is not pushed. tempo's main
  checkout and `main` are unchanged. ub-mode stays in use until the rollout.
- **The design.** See `C:\src\tempo\.scratch\shared-quality-gates\spec.md`.
- **Engine reference.** See [README.md](../README.md). The same guide for cebularz2 is
  [running-on-cebularz2.md](running-on-cebularz2.md).

## Rules for a session working on tempo

- **No tracked file in tempo changes.** Compare `git status --porcelain` before and after.
- **Never install a global tool without the user's OK.** The installed tools are listed in
  section 4.
- **All output goes under `connector\.metrics\`.** It is gitignored through `connector/.gitignore`.

## Setup (already done)

The config is `C:\src\tempo\.claude\quality-gates.json`. tempo gitignores all of `.claude\`, so
the file is not committed; recreate it if it is missing:

```json
{
  "$schema": "file:///C:/src/claude-quality-gates/schema/quality-gates.schema.json",
  "outputDir": "connector/.metrics/quality-gates",
  "stacks": {
    "dotnet": {
      "paths": ["connector"],
      "solution": "connector/TempoConnector.slnx",
      "excludeAssemblies": ["*.Tests", "TempoConnector.Stdio"]
    },
    "python": { "paths": ["main.py", "tempo"] }
  },
  "checks": {
    "jscpd": { "paths": ["connector/src"], "format": "csharp" },
    "osv-scanner": { "paths": ["connector"], "config": "connector/osv-scanner.toml" }
  },
  "criticalPaths": ["connector/src/TempoConnector.Core/**", "connector/src/TempoConnector.Http/**"]
}
```

`TempoConnector.Stdio` has no test project, so it is left out of CRAP through
`excludeAssemblies` (added 2026-11-17). Without that line, every change to Stdio makes the CRAP
check `ERROR` ("changed but missing from coverage"). The cost is that Stdio changes are not
CRAP-checked at all. Adding a Stdio test project and removing the exclusion closes that gap.

`criticalPaths` (added 2026-11-17) limits mutation to Core and Http, the projects with tests.
With the default (`**`), `mutate --all` also asks Stryker for files in Stdio and
`tools/OracleCheck`. Stryker never mutates those, so the check is `ERROR`
("not in the report: … belongs to nothing Stryker.NET mutated").

## 1. Run

Run these from tempo's root, in PowerShell:

```powershell
cd C:\src\tempo
$qg = 'C:\src\claude-quality-gates\runner\cli.mjs'

# Everything the branch changed against main, plus uncommitted files. Never blocks.
node $qg --mode manual --base origin/main --report-only

# Default manual scope: @{u}..HEAD. Nearly empty when the branch is level with its upstream.
node $qg --mode manual --report-only

# Some checks only (tempo has no TypeScript stack, so tsc, eslint, prettier, vitest, ts-crap,
# semgrep and stryker-js do not apply): dotnet-tests, crap, jscpd, gitleaks, codescene,
# osv-scanner, stryker-net
node $qg --mode manual --base origin/main --only dotnet-tests,crap --report-only

# Mutation (Stryker.NET): changed critical-path files, one path, or all of Core and Http
node $qg mutate --report-only
node $qg mutate connector/src/TempoConnector.Core/Tools/WorklogTools.cs --report-only
node $qg mutate --all --report-only

# What a push hook would do. It refuses while gated paths (connector\) have uncommitted or untracked files.
node $qg --mode push --report-only

# What a commit hook would do: checks only what is staged
node $qg --mode commit --report-only
```

Without `--report-only`, the exit code means something:

| Code | Meaning |
|---|---|
| 0 | No required check failed |
| 1 | Blocked |
| 2 | Bad arguments, including an unknown `--only` name |

Check it with `$LASTEXITCODE`.

## 2. Read the results

Each run writes `connector\.metrics\quality-gates\<timestamp>-<mode>\`, with one folder per check
plus `result.json`. The latest run is also saved as `last-run.json`. Each check's folder has a
`command.log` with the exact command, the exit code and the output.

```powershell
$r = Get-Content connector\.metrics\quality-gates\last-run.json | ConvertFrom-Json
$r.scope; $r.stateId; $r.verdict
$r.results | Format-Table check, status, toolVersion, skipReason, error

# CRAP: every changed method with its score, plus every crap-allow marker
$crap = Get-Content ($r.results | Where-Object check -eq crap).reportPath | ConvertFrom-Json
$crap.methods | Sort-Object crap -Descending | Format-Table method, crap, complexity, coverage, file, startLine
$crap.markers
```

What each status means:

| Status | Meaning |
|---|---|
| `PASS` | The check passed. |
| `FAIL` | The check found a problem. |
| `ERROR` | A missing tool, a timeout, an unreadable report or a scope that cannot be computed. It blocks. |
| `SKIP` | Nothing to check, with the reason. It never counts as a pass. |

## 3. Try the gates without touching the working branch

Use a throwaway worktree. It needs its own copy of the config, because `.claude\` is gitignored:

```powershell
cd C:\src\tempo
git worktree add ..\tempo-qg -b qg-try origin/main
mkdir ..\tempo-qg\.claude; copy .claude\quality-gates.json ..\tempo-qg\.claude\
cd ..\tempo-qg
$qg = 'C:\src\claude-quality-gates\runner\cli.mjs'
```

Then try these in the worktree:

- **CRAP fails.** Add a few untested `if` branches to a method in `TempoConnector.Core`, commit,
  and run `node $qg --mode manual --only dotnet-tests,crap --report-only`. The result should be a
  FAIL that names the method.
- **The `crap-allow` rounding.** The score is compared unrounded:
  1. Change a line inside `AuditedToolCall.RunAsync`.
  2. Put `// crap-allow: 12 — compiler-generated branches` above the method, and commit.
  3. Run the check. It FAILs, because the score is 12.008, shown as 12.01.
  4. Change the marker to `12.01`. It PASSes.
- **A marker without a reason fails.** For example, `// crap-allow: 12`.
- **The commit refusal.** Stage a change, edit the same file again without staging it, then run
  `--mode commit`. The scope is refused.
- **A project without tests.** Edit `src\TempoConnector.Stdio\Program.cs`. The CRAP check is
  `ERROR`.

Clean up afterwards:

```powershell
cd C:\src\tempo
git worktree remove ..\tempo-qg --force
git branch -D qg-try
```

## 4. Global tools

The runner checks the version of each tool and prints its install command when it is missing:

| Tool | Pinned | Install | On this machine |
|---|---|---|---|
| gitleaks | 8.30.1 | `go install github.com/zricethezav/gitleaks/v8@v8.30.1`, or the release binary | `C:\Users\kolej\bin` |
| osv-scanner | 2.7.1 | `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1`, or the release binary | `C:\Users\kolej\bin` |
| semgrep | 1.185.0 | `pipx install semgrep==1.185.0`, plus the user env var `PYTHONUTF8=1` | pipx venv; shim in `C:\Users\kolej\.local\bin` |
| cs (CodeScene) | 1.0.58 | `install-cs-tool.ps1 1.0.58` | `C:\Users\kolej\AppData\Local\Programs\CodeScene`; logs in through `CS_ACCESS_TOKEN` |

**gitleaks and osv-scanner, installed on 2026-11-17.**

- Both are release binaries. Each was checked against its release's SHA-256 checksum file and
  copied into `C:\Users\kolej\bin`.
- Git Bash puts that folder on PATH by itself. For PowerShell and every other Windows program it
  was added to the user PATH. Open a new terminal after changing PATH.
- Go is not installed here, so the `go install` hints don't apply.

**semgrep, installed on 2026-11-17.**

- pipx 1.18.18 came first, with `py -m pip install --user` from its wheel. Its SHA-256 matched
  PyPI.
- Then `py -m pipx install <wheel>`, with the semgrep 1.185.0 `win_amd64` wheel. Its SHA-256
  matched PyPI too: `91812ac0856cfe5b6135a4dffde3052a04c36a46e4e82e78793e3a07e51d7894`.
- pipx fetched semgrep's own dependencies from PyPI over TLS, without pinned hashes.
- The venv is in `C:\Users\kolej\AppData\Local\pipx\pipx\venvs\semgrep`. The shim is in
  `C:\Users\kolej\.local\bin`, which was already on the user PATH, so PATH did not change.
- The user environment variable `PYTHONUTF8=1` is new, as the Semgrep docs ask on Windows. The
  runner also sets it for its own semgrep runs.

On tempo, gitleaks passes the branch's commits. osv-scanner passes now that NuGet lock files are
committed (PR #15). Before that it reported "no packages", because with central package
management no `.csproj` or `Directory.*.props` file shows resolved versions.

With gitleaks installed:

- **The real planted-secret test.** `npm test` in `C:\src\claude-quality-gates` runs it instead of
  skipping it.
- **A manual check in the worktree.** Stage a file containing `AKIALALEMEL33243OLIB` and run
  `node $qg --mode commit --only gitleaks`. It should FAIL. Do not commit that file.

OSV exceptions go in `connector\osv-scanner.toml`. Each `[[IgnoredVulns]]` entry needs:

- `id`
- `reason`
- an unquoted `effectiveUntil` date
- a `# package: NuGet/<name>` comment inside the entry

An expired entry, or a package-wide `[[PackageOverrides]]` ignore, fails the check.

## 5. Check CRAP against ReportGenerator

ReportGenerator 5.5.11 is pinned in tempo's local tool manifest (`dotnet tool restore`; this is
not a global install). To compare it with the runner on the latest run's coverage:

```powershell
cd C:\src\tempo\connector
dotnet tool restore
$cov = (Get-ChildItem .metrics\quality-gates\*-manual -Directory | Select-Object -Last 1).FullName + '\dotnet-tests\coverage'
dotnet reportgenerator "-reports:$cov\**\*.cobertura.xml" "-targetdir:.metrics\quality-gates\rg" "-reporttypes:Xml" "-assemblyfilters:-*.Tests" "-filefilters:-*.g.cs"
node C:\src\claude-quality-gates\tools\crap-parity.mjs C:\src\tempo $cov .metrics\quality-gates\rg
```

The comparison is good when every ReportGenerator method is "identical" and "0" have different
numbers. ReportGenerator leaves out synchronous lambdas, so the runner lists them as extra.

Results on 2026-11-17:

| Data | Methods matching |
|---|---|
| Earlier ub-mode reports (`.metrics\coverage` with `.metrics\crap`, from 2026-11-03) | 860 of 860 |
| Fresh coverage | 938 of 938 |

## 6. Mutation testing (Stryker.NET) and parity with ub-mode

Stryker.NET 5.0.0 comes from `connector\dotnet-tools.json`. The runner starts it as
`dotnet stryker` from `connector\`, with:

- `--solution TempoConnector.slnx`;
- one `-m **/<file>` per planned file;
- `--break-at 100 --threshold-high 100 --threshold-low 100`;
- the JSON, HTML and cleartext reporters, written into the run's `stryker-net\stryker\` folder.

ub-mode ran `--since:main --break-at 100` and kept the default thresholds (80/60).

**Results on 2026-11-17.**

- **Manual run against `ceccdd7`.** It widened to all 85 Core and Http files, because
  `connector/Directory.Build.props` changed. Counts: 918 killed, 4 timeout, 5 survived,
  1 no coverage, 216 ignored and 195 compile errors. That's a FAIL, at a score of 99.35%.
- **`mutate --all`.** The same six mutants, and the same verdict.
- **The six.** These are the survivors and the no-coverage mutant ub-mode's last runs left
  (`mutation-followups-final-core`, `mutation-followups-base-http`):

| File | Line | Status | Mutator |
|---|---|---|---|
| `Core/Tempo/TempoHttpClient.cs` | 285 | Survived | String |
| `Core/Tools/AuditedToolCall.cs` | 122 | NoCoverage | String |
| `Core/Tools/ToolEffects.cs` | 86 | Survived | String |
| `Core/Tools/WorklogTools.cs` | 325, 326 | Survived | Equality |
| `Http/Authorization/ConnectEndpoints.cs` | 110 (113 in ub-mode's run, before later edits) | Survived | Statement |

- **Zero mutants** (`mutate connector/src/TempoConnector.Core/Auditing/IAuditLog.cs`): SKIP,
  "1 file in scope, but Stryker.NET produced no mutant to test".

**Parity proof.** Run from `C:\src\claude-quality-gates`:

```powershell
# 1. The runner's counts against Stryker's own log summary, for every earlier ub-mode run
node tools\mutation-parity.mjs logs C:\src\tempo\connector\.metrics

# 2. A fresh runner run against an earlier ub-mode report, mutant by mutant, for files whose
#    source is byte-identical in both (each report embeds its sources)
$new = (Get-ChildItem C:\src\tempo\connector\.metrics\quality-gates\*\stryker-net\stryker\reports\mutation-report.json | Select-Object -Last 1).FullName
node tools\mutation-parity.mjs runs C:\src\tempo\connector\.metrics\mutation-followups-final-core\reports\mutation-report.json $new
```

| Comparison | Result |
|---|---|
| Runner counts vs Stryker's log, 21 finished ub-mode runs | 21 agree: tested, no coverage and score. In 16 runs, ignored and compile errors too. |
| Fresh run vs `mutation-followups-final-core` (Core) | 51 identical files, 586 mutants, 0 different |
| Fresh run vs `mutation-followups-base-http` (Http) | 26 identical files, 337 mutants, 0 different |

Two things showed up along the way:

- **`--mutate` runs.** In the 5 ub-mode runs made with `--mutate`, Stryker's log counts ignored
  and compile-error mutants over every file. The JSON report leaves out the ones the mutate
  filter removed. So for those runs only the counts that decide the gate are compared.
- **Timeout vs killed.** One mutant flips between Killed and Timeout from run to run (in
  `OutboundCallResilience.cs`). Both count as detected, so the verdict does not change.

## 7. CodeScene

cs 1.0.58 is installed and logs in through the user environment variable `CS_ACCESS_TOKEN`
(also used by the CodeScene MCP). The check:

- runs `cs delta` against the merge-base (`--staged` at commit), then `cs review` for every
  changed source file delta gave no score, and wants 10.0 for each;
- is SKIP when cs has no login, or prints `License check failed: [401|403] …` (an invalid or
  expired licence or token);
- is ERROR for any other cs error, and for a changed file cs gives no score, unless
  `codescene.unscored` lists that file at its current blob.

**Checked against real cs on 2026-11-23**, in a throwaway tempo worktree (`git worktree add
..\tempo-qg08 -b qg08-try origin/main`, the config copied in, one commit appending a comment line
to `Core/Tools/TimesheetTools.cs` and `Core/Tools/WorklogTools.cs`), with
`node $qg --mode manual --base origin/main --only codescene --require codescene --report-only`:

| Login | What cs printed | Check |
|---|---|---|
| Valid `CS_ACCESS_TOKEN` | delta: `{"metadata":{"status":"no-issues-found",…},"results":[]}`; review: `{"score":10.0,"review":[],"path":"./…"}` and `{"score":9.68,"review":[…]}` | FAIL: `WorklogTools.cs  Code Health 9.68 < 10`; `TimesheetTools.cs` scored 10 |
| `CS_ACCESS_TOKEN=not-a-real-token`, in that one shell | exit 1, stderr `License check failed: [401] The user must reauthorize.` and a hint to run `cs auth login` | SKIP: `cs has no valid licence (License check failed: [401] The user must reauthorize.); Code Health not checked` |
| No token, no `cs auth login` | `cs auth status --output-format json`: exit 1, nothing printed | SKIP: `cs is not logged in (cs auth login, or CS_ACCESS_TOKEN); Code Health not checked` |

`--mode commit` with one staged file ran `cs delta --staged` and PASSed (`ToolEffects.cs`, 10).

What real cs showed that the fake tools had wrong:

- **Signed out.** The fakes had `cs auth status` print `{"status":"signed_out"}`. cs 1.0.58
  exits 1 and prints nothing, which the check made ERROR. Fixed: that answer now counts as not
  logged in, and is SKIP.
- **An invalid token still shows as `signed_in`** in `cs auth status`
  (`{"source":"env-token","env-var":"CS_ACCESS_TOKEN",…,"status":"signed_in"}`). The check
  never asks when the token is set, and the licence failure comes at `cs delta`.
- **`cs version` needs no login**, so a bad licence never shows there.
- **`cs review` also prints `"path"`.** The check ignores it; the fake prints it now.
- **`cs delta` lists only files whose score or findings changed.** A comment-only change gave
  `results: []`, so `cs review` scored every file.

**Files cs gives no score.** `cs review` prints `{"score":null,"review":[]}` (as text: `No
scorable code in file`) for 18 of tempo's 60 gated source files (42 score), and the check is
ERROR when a change touches one. Some hold only constants or records (`TempoServer.cs`,
`LogTimeResult.cs`), but some have logic: `Tools/DateRange.cs` (a `readonly record struct` whose
constructor validates) and the `Program.cs` files (top-level statements). Each one a change
touches needs a `codescene.unscored` entry (path, blob, reason) in tempo's config; that is for
ticket 09. The 18, all under `connector/src/TempoConnector.`:

`Core/TempoServer.cs`, `Core/Tools/DateRange.cs`, `Core/Tools/LogTimeResult.cs`,
`Core/Tools/PlannedChange.cs`, `Core/Tools/TimesheetStatus.cs`,
`Core/Tools/ToolRefusedException.cs`, `Core/Tools/ToolUnanswerableException.cs`,
`Core/Tools/WorklogRequest.cs`, `Http/Authorization/AuthorizationServerOptions.cs`,
`Http/Authorization/SignInPaths.cs`, `Http/Identity/AccountClaimTypes.cs`,
`Http/Identity/HttpCallerAccessor.cs`, `Http/Program.cs`,
`Http/ProtectedResourceMetadata/ProtectedResourceMetadataDocument.cs`, `Http/RateLimitOptions.cs`,
`Stdio/CallerOptions.cs`, `Stdio/ConfiguredCallerAccessor.cs`, `Stdio/Program.cs`.

## 8. Semgrep C# trial (`p/csharp`)

The scan ran on `connector\src`, `tests` and `tools` with Semgrep 1.185.0. Semgrep's default
`.semgrepignore` skipped the 133 files under `tests`.

- 89 C# files scanned, 79 parsed without errors (88.8%; ~98.7% of lines).
- The 10 partial parses are C# 12 primary constructors (`class PeriodGate(ITempoClient tempo)`)
  and `public partial class Program;`.
- 0 findings, so nothing beyond the Roslyn analyzers.

Together with cebularz2 (1 false positive, 95.3% parsed):

- **Verdict:** `p/csharp` does not earn its place. It found nothing new, and it only partly
  analyses modern C#.
- **Decision:** the Semgrep check stays TypeScript-only.

```powershell
cd C:\src\tempo\connector
$env:PYTHONUTF8 = '1'
semgrep scan --config p/csharp --metrics=off --json --output $env:TEMP\semgrep-cs.json src tests tools
node C:\src\claude-quality-gates\tools\semgrep-trial.mjs $env:TEMP\semgrep-cs.json
```

## 9. Gitleaks or Betterleaks

Keep Gitleaks 8.30.1. The spec moves to Betterleaks only once v2 is stable.

| Checked | Newest v2 | Latest stable |
|---|---|---|
| 2026-11-17 | `v2.0.0-rc.8` (2026-11-13), a prerelease | `v1.10.1` |
| 2026-11-23 (`gh release list -R betterleaks/betterleaks`) | `v2.0.0-rc.9` (2026-11-17), a prerelease | `v1.10.1` |
| 2026-11-25 (before the `0.1.0` release) | `v2.0.0-rc.14` (2026-11-24), a prerelease | `v1.10.1` |

The release checklist (README) looks again after the tag.

## 10. Prove nothing tracked changed

```powershell
cd C:\src\tempo
git status --porcelain > $env:TEMP\qg-before.txt
# … run the gates …
git status --porcelain | Compare-Object (Get-Content $env:TEMP\qg-before.txt)   # no output = unchanged
```

## Results on 2026-11-17 (`--mode manual --base ceccdd7`, 10 commits, 47 files)

| Check | Result |
|---|---|
| dotnet-tests | PASS |
| crap | PASS (7 changed methods; worst `Program.Main` 6) |
| jscpd | PASS |
| gitleaks | PASS |
| codescene | SKIP (`cs` was not installed yet; real cs: section 7) |
| osv-scanner | PASS |
| stryker-net | FAIL (the six mutants in section 6) |
| TypeScript checks and semgrep | not run: tempo has no TypeScript stack |

## 11. The plugin on tempo: init, the hooks and the guard

Done in phase-3 ticket 09 (2026-11-24), in the worktree `C:\src\tempo-p3-09` on
`quality-gates/switch-on`, from tempo `main` `eb36dc6`. Each tempo commit's diff was approved
before it was written. The full record, with transcripts, is in the ticket's notes
(`C:\src\claude-quality-gates\.scratch\phase-3\issues\09-switch-on-tempo.md`).

### init

`/quality-gates:init` (or `node <plugin>/runner/commands.mjs init` from tempo's root) prints a
preview and writes nothing; `--apply <id>` writes that exact preview. On tempo it:

- un-ignores the committed `.claude` files. tempo ignored all of `.claude/`; the preview turns
  that into `.claude/*` with `!` lines for `settings.json`, `quality-gates.json` and
  `hooks/quality-gates-guard.mjs`, so `settings.local.json` and ub-mode stay local;
- commits `.claude/quality-gates.json` (the config in "Setup" above, now tracked);
- adds the shared `.editorconfig`;
- copies the guard to `.claude/hooks/quality-gates-guard.mjs`;
- writes `.claude/settings.json`: the `claude-quality-gates` marketplace pinned with `ref` (a
  commit until `v0.1.0` exists), the plugin enabled, and the guard at `SessionStart` and before
  `Bash|PowerShell`, with `--expect-version`;
- adds the required-gates line to `CLAUDE.md`.

A second run says `changes: none`. `init` does not propose `codescene.unscored`: tempo's 18
files that cs cannot score (section 7) were added by hand.

### The hooks

Every Bash command Claude runs goes to the plugin's `runner/hook.mjs`. A `git commit` runs the
commit checks on the index, and refuses while a gated path has unstaged or untracked changes. A
`git push` runs the push checks on the pushed range. On tempo:

| Case | Scope printed | Result |
|---|---|---|
| Commit that passes | `commit: staged changes (index), 1 file` | dotnet-tests, gitleaks, codescene PASS |
| Commit that blocks | `commit: staged changes (index), 1 file` | dotnet-tests FAIL → BLOCK |
| Unstaged change in a gated path | — | `ERROR scope: Gated paths differ from the index…` → BLOCK |
| Push that passes | `push: merge-base with origin/HEAD, eb36dc6035f9..a36972c05849, 6 commits, 12 files` | 7 PASS |
| Push that blocks | `push: merge-base with origin/HEAD, eb36dc6035f9..c180e914b44e, 7 commits, 13 files` | crap FAIL (`For: CRAP 20.00`), stryker-net FAIL → BLOCK |

- **Duration.** A push whose change widens mutation to all of Core and Http (any config or
  dependency change does) took 386 to 590 s, most of it Stryker.NET. The hook's limit is 3600 s.
- **`criticalPaths` is Core and Http.** Stryker.NET mutates only projects that a test project
  references, and nothing tests `TempoConnector.Stdio`. A Stdio test project would let it back in.
- **PowerShell.** A PowerShell command that mentions git with commit or push is refused, with a
  message saying to use Bash: the runner does not read PowerShell.

### The guard

`.claude/hooks/quality-gates-guard.mjs` is standalone. It runs `claude plugin list --json` and
checks three things: `quality-gates@claude-quality-gates` is installed at the expected version,
it is enabled for the repo, and `.claude/settings.json` pins the expected ref. While all three
hold, it is silent. Otherwise every session starts with "quality gates NOT active in this repo:"
and the reasons, and Claude's `git commit` and `git push` are blocked (`quality-gates guard
blocked this command.`). Seen on tempo with the plugin disabled.

### How the plugin is enabled there today

`--plugin-dir` does not satisfy the guard (the plugin lists as `quality-gates@inline`), so ticket
09 used a local folder marketplace with a `--scope local` install. Ticket 10 moved that
marketplace to the folder `C:\src\claude-quality-gates-p3-10` (version `0.1.0`). tempo's worktree
still expects `0.0.0`, so it is NOT active until the release checklist (README) re-runs `init`
there at `v0.1.0` and installs the plugin from GitHub.

## Not covered yet

- **The `v0.1.0` pin.** tempo pins a commit until the tag is pushed; the README's release
  checklist moves it.
- **`TempoConnector.Stdio` tests**, so that Stdio can go back into `criticalPaths` and CRAP.
- **`init` proposing `codescene.unscored`** entries for files cs cannot score.
