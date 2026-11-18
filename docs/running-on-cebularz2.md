# Running the quality gates on cebularz2

How to run the phase-2 engine against `C:\src\cebularz2` by hand. This guide stands on its own,
so a new session can follow it without other context.

- **What phase 2 is.** The engine runs report-only. There are no hooks and no plugin commands
  yet; those come in phase 3.
- **The design.** See `C:\src\tempo\.scratch\shared-quality-gates\spec.md`.
- **Engine reference.** See [README.md](../README.md).
- **cebularz2's stacks.**
  - .NET: `backend\` and `backend.Tests\`, through `PriceTracker.slnx`.
  - TypeScript: `frontend\` (Vite, React, Vitest).
  - Python: `tools\`, which has no recipe and is listed as "not gated".

## Rules for a session working on cebularz2

- **No tracked file in cebularz2 changes without the user's OK.** Compare
  `git status --porcelain` before and after.
- **Proposed repo changes go on the `qg-phase2-proof` branch** in the worktree
  `C:\src\cebularz2-qg`. That branch is never pushed. See section 4.
- **Reports.** In the main checkout, output goes to `.claude\metrics\quality-gates\`, because
  cebularz2 ignores `.claude\` but not yet `.metrics\`. The proof branch adds `.metrics/` to
  `.gitignore`; once that is merged, move `outputDir` to `.metrics/quality-gates`.

## Setup (already done)

The config is `C:\src\cebularz2\.claude\quality-gates.json`. It is gitignored, so recreate it if
it is missing:

```json
{
  "$schema": "file:///C:/src/claude-quality-gates/schema/quality-gates.schema.json",
  "outputDir": ".claude/metrics/quality-gates",
  "stacks": {
    "dotnet": { "paths": ["backend", "backend.Tests"], "solution": "PriceTracker.slnx" },
    "typescript": { "paths": ["frontend"] },
    "python": { "paths": ["tools"] }
  },
  "checks": {
    "jscpd": { "paths": ["backend", "frontend/src"] },
    "osv-scanner": { "paths": ["backend", "backend.Tests", "frontend"] }
  }
}
```

The worktree `C:\src\cebularz2-qg` has its own copy. That copy uses `.metrics/quality-gates`
and adds:

```json
"checks": { "stryker-js": { "sandbox": "repo", "vitestConfig": "vitest.stryker-proof.config.ts" } }
```

## 1. Run

Run these from the repo root, in PowerShell:

```powershell
cd C:\src\cebularz2
$qg = 'C:\src\claude-quality-gates\runner\cli.mjs'

# Everything the last 40 commits changed (backend, frontend and contracts). Never blocks.
node $qg --mode manual --base HEAD~40 --report-only

# Only the TypeScript recipe
node $qg --mode manual --base HEAD~40 --only tsc,eslint,prettier,vitest,ts-crap --report-only

# Mutation: changed critical-path files, one path, or everything
node $qg mutate --report-only
node $qg mutate frontend/src/wizard/parseDecimal.ts --report-only
node $qg mutate --all --report-only
```

The exit codes, the reports and how to read them are the same as on tempo; see
[running-on-tempo.md](running-on-tempo.md#2-read-the-results).

## 2. Results on 2026-11-17

Each repo was checked against `HEAD~40` (`04da764`, 40 commits, 174 files). The main checkout
was at `master` (`dceb06b`). The proof branch is `master` plus the changes in section 4.

| Check | Main checkout | Proof branch | What it means |
|---|---|---|---|
| dotnet-tests | PASS | — | The backend tests pass. |
| crap | FAIL (4) | — | `GetCategoryPriceComparisonHandler.Handle` 18, and three methods at exactly 10 (complexity 10, fully covered). |
| tsc | ERROR | FAIL (2) | Main checkout: `node_modules` lacks `react-router` and `set-cookie-parser`, which the lock file pins, so run `npm ci` in `frontend`. Proof branch: `tsconfig.app.json` and `tsconfig.node.json` do not set `strict: true`. |
| eslint | ERROR | FAIL (17) | ESLint is not in the lock file. With the proposed config: 8 `no-misused-promises`, 5 `no-unnecessary-type-assertion` and 4 `no-unsafe-argument`. |
| prettier | SKIP | SKIP | The frontend does not use Prettier. |
| vitest | ERROR | FAIL (7) | `@vitest/coverage-istanbul` is not in the lock file. The 7 tests in `src/history/history.test.tsx` fail on `master` too. |
| ts-crap | ERROR | ERROR | Main: no parser in the lock file. Proof branch: the vitest run FAILed, so its coverage is not trusted. The PoC below scores the frontend without that file. |
| jscpd | FAIL (13) | — | 13 new clones since the base: 1 in the backend handlers, 11 in frontend tests, 1 in `wizard.css`. |
| gitleaks | FAIL (8) | — | Python test fixtures in `tools\`: 3 JWTs in `paragony` receipts and 5 "generic API keys" in `gazetka` HTML pages. Review them, then allowlist the fixtures or redact them. |
| codescene | SKIP | SKIP | `cs` is not installed. |
| semgrep | PASS | — | 18 changed TypeScript files, no finding. |
| osv-scanner | FAIL (6) | — | Advisories in frontend dev dependencies (vite 5.4.21, vitest 2.1.9, esbuild, tinypool and others). The backend has no NuGet lock files, so OSV cannot see its packages. |
| stryker-net | ERROR | ERROR | Stryker.NET is not in `dotnet-tools.json`. |
| stryker-js | ERROR | FAIL / SKIP | Main: not in the lock file. Proof branch (`parseDecimal.ts`): FAIL with 38 killed and 6 survived, the same as Stryker run by hand. On `api/types.ts`: SKIP, with 0 mutants. |

## 3. What the frontend needs before its gates can pass

From the spec's rollout step 2, plus what phase 2 found:

1. `npm ci` in `frontend` (local only; nothing to commit).
2. Fix the 7 failing tests in `src/history/history.test.tsx`.
3. Set `strict: true` in `tsconfig.app.json` and `tsconfig.node.json`, then fix what it finds.
4. Add ESLint with `recommendedTypeChecked` and `react-hooks`, then fix the 17 errors.
5. Add `@vitest/coverage-istanbul` (at vitest's version), StrykerJS and its Vitest runner.
6. Pin Stryker.NET 5.0.0 in `dotnet-tools.json`, and commit NuGet lock files
   (`RestorePackagesWithLockFile`) so OSV-Scanner sees the backend.
7. Decide the gitleaks fixture findings and the OSV advisories.

## 4. The proof branch

`qg-phase2-proof` in `C:\src\cebularz2-qg` holds one commit with steps 4 and 5, plus:

- `vitest.config.ts` sets `root: import.meta.dirname`.
- `.gitignore` ignores `.metrics/`.

It is not pushed.

**Why StrykerJS needs `sandbox: "repo"` here.** The tests import
`../../../contracts/*.json`, which is outside `frontend`. By default StrykerJS copies only the
package into its sandbox, so the initial test run fails with "Failed to resolve import". With
`sandbox: "repo"`, the runner:

- starts StrykerJS from the repo root;
- leaves the other stacks (`backend`, `backend.Tests`, `tools`) and `outputDir` out of the copy,
  only at their own place in the repo (a `frontend/src/tools` folder stays);
- loads the package's Vitest runner by path;
- points Vitest at `frontend/vitest.config.ts`.

That config must set `root`, so `setupFiles` still resolve.

**Excluding the failing tests in the worktree.** The untracked
`frontend\vitest.stryker-proof.config.ts` leaves `history.test.tsx` out. StrykerJS's initial run
runs every test, and those 7 fail on `master`. Delete that file and the `vitestConfig` setting
once the tests are fixed.

Remove the worktree when done:

```powershell
cd C:\src\cebularz2
git worktree remove ..\cebularz2-qg --force
git branch -D qg-phase2-proof
```

## 5. TS CRAP proof of concept on the frontend

The tool below scores every function in every covered file, as if every line had changed, and
reports each mapping error:

```powershell
cd C:\src\cebularz2-qg\frontend
npx vitest run --exclude src/history/history.test.tsx --coverage.enabled=true --coverage.provider=istanbul --coverage.reporter=json --coverage.reportsDirectory=..\.metrics\poc
node C:\src\claude-quality-gates\tools\ts-crap-poc.mjs . ..\.metrics\poc\coverage-final.json
```

Results on 2026-11-17:

- 35 files, 246 functions, **0 mapping errors**.
- **All 246 complexities equal ESLint's `complexity` rule.**
- A hand check of `handleSave (in RenameCategoryForm)` agrees: 17 own statements, 8 covered,
  complexity 7, CRAP 14.27.
- 10 functions reach the limit of 10. The worst are `ProductForm` at 49 (complexity 49, fully
  covered) and `wizardReducer` at 27.78.

## 6. Semgrep C# trial (`p/csharp`)

The scan ran on `backend` and `backend.Tests` with Semgrep 1.185.0:

- 106 C# files, 101 parsed without errors (95.3%; ~99.5% of lines).
- The 5 partial parses are C# 12 primary constructors (`PriceTrackerDbContext(...) : DbContext(options)`)
  and raw interpolated strings (`$$"""`) in the contract tests.
- 1 finding, a false positive: `unsafe-path-combine` in `ContractFixtures.Load`, whose file
  names are test constants.
- 0 useful findings beyond the Roslyn analyzers.

To repeat it:

```powershell
cd C:\src\cebularz2
$env:PYTHONUTF8 = '1'
semgrep scan --config p/csharp --metrics=off --json --output $env:TEMP\semgrep-cs.json backend backend.Tests
node C:\src\claude-quality-gates\tools\semgrep-trial.mjs $env:TEMP\semgrep-cs.json
```

## 7. Prove nothing tracked changed

```powershell
cd C:\src\cebularz2
git status --porcelain > $env:TEMP\qg-before.txt
# … run the gates …
git status --porcelain | Compare-Object (Get-Content $env:TEMP\qg-before.txt)   # no output = unchanged
```
