# Running the quality gates on tempo

How to run the phase-1 engine against `C:\src\tempo` by hand. This guide stands on its own, so a
new session can follow it without other context.

- **What phase 1 is.** The engine runs report-only. There are no hooks and no plugin commands
  yet; those come in phase 3.
- **The design.** See `C:\src\tempo\.scratch\shared-quality-gates\spec.md`.
- **Engine reference.** See [README.md](../README.md).

## Rules for a session working on tempo

- **No tracked file in tempo changes.** Compare `git status --porcelain` before and after.
- **No global tools are installed.** gitleaks and osv-scanner report `ERROR` until the user
  installs them at the pinned versions, and that is the expected behaviour.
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
  }
}
```

`TempoConnector.Stdio` has no test project, so it is left out of CRAP through
`excludeAssemblies` (added 2026-11-17). Without that line, every change to Stdio makes the CRAP
check `ERROR` ("changed but missing from coverage"). The cost is that Stdio changes are not
CRAP-checked at all. Adding a Stdio test project and removing the exclusion closes that gap.

## 1. Run

Run these from tempo's root, in PowerShell:

```powershell
cd C:\src\tempo
$qg = 'C:\src\claude-quality-gates\runner\cli.mjs'

# Everything the branch changed against main, plus uncommitted files. Never blocks.
node $qg --mode manual --base origin/main --report-only

# Default manual scope: @{u}..HEAD. Nearly empty when the branch is level with its upstream.
node $qg --mode manual --report-only

# Some checks only: dotnet-tests, crap, jscpd, gitleaks, osv-scanner
node $qg --mode manual --base origin/main --only dotnet-tests,crap --report-only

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

## 4. Gitleaks and OSV-Scanner

The runner checks the version of each tool and prints its install command when it is missing:

| Tool | Pinned | Install |
|---|---|---|
| gitleaks | 8.30.1 | `go install github.com/zricethezav/gitleaks/v8@v8.30.1`, or the release binary |
| osv-scanner | 2.7.1 | `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1`, or the release binary |

**Installed on 2026-11-17.** Both are release binaries, checked against each release's SHA-256
checksum file and copied into `C:\Users\kolej\bin`. Git Bash puts that folder on PATH by
itself; for PowerShell and every other Windows program it was added to the user PATH. Open a new
terminal after changing PATH. Go is not installed here,
so the `go install` hints don't apply. On tempo, gitleaks passes the branch's commits, and
osv-scanner reports "no packages" (exit 128): with central package management, no `.csproj` or
`Directory.*.props` file shows resolved versions.

With gitleaks installed:

- **The real planted-secret test.** `npm test` in `C:\src\claude-quality-gates` runs it instead of
  skipping it.
- **A manual check in the worktree.** Stage a file containing `AKIALALEMEL33243OLIB` and run
  `node $qg --mode commit --only gitleaks`. It should FAIL. Do not commit that file.

OSV-Scanner reports "no packages" (`ERROR`) until tempo commits NuGet lock files
(`RestorePackagesWithLockFile`).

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

## 6. Prove nothing tracked changed

```powershell
cd C:\src\tempo
git status --porcelain > $env:TEMP\qg-before.txt
# … run the gates …
git status --porcelain | Compare-Object (Get-Content $env:TEMP\qg-before.txt)   # no output = unchanged
```

## Not covered yet

- **CodeScene Code Health.** It comes in phase 2 as `cs delta`. Until then, follow the "Code
  Health (CodeScene MCP)" section of tempo's `CLAUDE.md`.
- **Semgrep, mutation testing and the TypeScript recipe.** These come in phase 2.
- **Hooks and `/quality-gates:*` commands.** These come in phase 3.
