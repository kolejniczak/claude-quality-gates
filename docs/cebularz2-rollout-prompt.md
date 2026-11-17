Prepare cebularz2 for the quality gates: rollout step 2 of the quality-gates plugin, as defined
in C:\src\tempo\.scratch\shared-quality-gates\spec.md ("Rollout", step 2, and the ".NET recipe"
and "TypeScript recipe" sections). Read the spec first; its decisions are settled. Then read
C:\src\claude-quality-gates\docs\running-on-cebularz2.md, which records what the phase-2 engine
found in this repo on 2026-11-17 and how to run it. Where either turns out wrong in practice, say
so in the final report.

## Where things stand

- **The engine is report-only.** It lives in C:\src\claude-quality-gates; run it with
  `node C:\src\claude-quality-gates\runner\cli.mjs`. There are no hooks or plugin commands yet;
  they come in phase 3. Don't change the engine in this session. If it misbehaves, write the
  problem down for the report.
- **The config.** It is `.claude\quality-gates.json`, which is gitignored. Reports go to
  `.claude\metrics\quality-gates\` until `.metrics/` is in `.gitignore`. After that, change
  `outputDir` to `.metrics/quality-gates`.
- **The stacks.**
  - .NET: `backend\` and `backend.Tests\`, through `PriceTracker.slnx`.
  - TypeScript: `frontend\` (Vite, React, Vitest).
  - Python: `tools\`, which has no recipe and is listed as "not gated".
- **The proof branch.** `qg-phase2-proof` in the worktree `C:\src\cebularz2-qg` has one commit,
  `93c0b10`, and is not pushed. It adds:
  - the frontend devDependencies the recipe needs: eslint 9 with typescript-eslint and
    eslint-plugin-react-hooks, @vitest/coverage-istanbul at vitest's version, and
    @stryker-mutator/core and vitest-runner 10;
  - `frontend/eslint.config.js` (recommendedTypeChecked plus react-hooks);
  - `root: import.meta.dirname` in `frontend/vitest.config.ts`;
  - `.metrics/` in `.gitignore`.

  The worktree also holds an untracked `frontend/vitest.stryker-proof.config.ts`. It only
  existed to skip the failing history tests; don't carry it over.

## What the engine found (2026-11-17, against HEAD~40)

| Check | Result | Cause |
|---|---|---|
| dotnet-tests | PASS | |
| crap | FAIL (4) | `GetCategoryPriceComparisonHandler.Handle` 18. `PriceEntryInsightsCalculator.Calculate`, `CreatePriceEntryHandler.Handle` and `UpdateProductHandler.Handle` are at exactly 10: complexity 10, fully covered. |
| tsc | ERROR | `frontend/node_modules` is stale: `react-router` and `set-cookie-parser` are missing. After `npm ci` it is FAIL, because `strict` is off in `tsconfig.app.json` and `tsconfig.node.json`. |
| eslint | ERROR | ESLint is not in the lock file. With the proof branch's config there are 17 errors: 8 `no-misused-promises`, 5 `no-unnecessary-type-assertion` and 4 `no-unsafe-argument`. |
| vitest | ERROR | No coverage package. Separately, 7 tests in `src/history/history.test.tsx` fail on master. |
| ts-crap | ERROR | It follows from vitest. |
| jscpd | FAIL (13) | 1 backend clone (`GetPriceHistoryHandler` vs `GetProductHandler`), 11 in frontend tests, 1 in `wizard.css`. |
| gitleaks | FAIL (8) | 3 JWTs in `tools/paragony/tests/fixtures/receipts/*.json`, and 5 "generic API keys" in `tools/gazetka/tests/fixtures/*.html`. |
| osv-scanner | FAIL (6) | Advisories in frontend dev dependencies: vite 5.4.21, vitest 2.1.9, esbuild, tinypool, source-map-js and @vitest/mocker. The backend has no NuGet lock files, so OSV cannot see its packages. |
| stryker-net | ERROR | Stryker.NET is not in `dotnet-tools.json`. |
| stryker-js | ERROR | Not installed. On the proof branch, `parseDecimal.ts` gives 38 killed and 6 survived. |
| codescene | SKIP | `cs` is not installed. That is fine. |
| prettier | SKIP | The frontend does not use Prettier. |
| semgrep | PASS | |

## Scope: get each gate to an honest PASS, one gate at a time

Work in this order. Each item is its own commit or commits on a new branch,
`chore/quality-gates-rollout`. Before each commit, rerun the affected checks, for example
`node C:\src\claude-quality-gates\runner\cli.mjs --mode manual --base master --only tsc --report-only`.

1. **`npm ci` in `frontend`.** This is local only, with nothing to commit. Then confirm that
   tsc no longer reports missing modules.
2. **Fix the 7 failing tests in `frontend/src/history/history.test.tsx`.**
   - Diagnose first: is the test wrong, or the code? Run `npx vitest run src/history` in
     `frontend`.
   - Explain the cause before changing anything. If the fix changes app behaviour, ask me first.
3. **Bring over the proof branch's changes.** Cherry-pick `93c0b10`, review the diff, and drop
   anything that isn't needed. Run `npm ci` again afterwards.
4. **`CLAUDE.md` that imports `@AGENTS.md`**, as the spec's rollout step 2 asks. Check whether
   one already exists.
5. **`strict: true`** in `tsconfig.app.json` and `tsconfig.node.json`. Fix what it reports in
   the same commit, or a following one if the fixes are large.
6. **Fix the 17 ESLint errors.**
   - For `no-misused-promises` on `onClick`/`onSubmit` handlers, use the codebase's existing
     pattern if it has one. Otherwise propose one before applying it to all 8.
   - Disable no rule without asking me.
7. **.NET prerequisites.**
   - Pin Stryker.NET 5.0.0 in the root `dotnet-tools.json`: `dotnet tool install dotnet-stryker
     --version 5.0.0`.
   - Turn on `RestorePackagesWithLockFile` and commit the NuGet lock files, as tempo did in its
     PR #15.
   - The spec's analyzer settings (`AnalysisLevel` latest-recommended, `AnalysisModeSecurity`
     All, `TreatWarningsAsErrors`) and the shared `.editorconfig` belong to this step too. Fix
     their violations in their own commits. Where a rule conflicts with a standard documented in
     the repo, propose disabling it, with a comment.
8. **Decide with me, don't decide alone:**
   - **The 8 gitleaks hits** in `tools/*/tests/fixtures`. For each, is it a real secret (rotate
     and redact it) or fake data? If it is fake, propose an allowlist entry with a reason, or a
     redacted fixture.
   - **The OSV advisories.** Upgrading vite and vitest is the likely fix. A vitest major upgrade
     must keep @vitest/coverage-istanbul and the StrykerJS Vitest runner compatible. Any
     exception goes in `osv-scanner.toml` in the format the engine's README describes: id,
     reason, unquoted `effectiveUntil` at most 90 days ahead, and a `# package:` comment.
   - **The 4 CRAP methods.** For each: refactor, add tests, or a `// crap-allow: <score> —
     <reason>` marker. A fully covered method at complexity 10 only goes down by refactoring.
   - **The 13 jscpd clones.** The 11 in tests may be acceptable. Propose what to do with each.
9. **Mutation, last.**
   - Run `node C:\src\claude-quality-gates\runner\cli.mjs mutate --report-only`, plus `--all`
     once to see the baseline.
   - StrykerJS needs this in `.claude\quality-gates.json`:
     `"checks": { "stryker-js": { "sandbox": "repo" } }`, because the tests import
     `contracts/` from outside `frontend`.
   - Report the survivors. Kill or suppress them only with my agreement. Suppressions need a
     mutator and a reason.

Python `tools/` is out of scope; it stays "not gated".

## Constraints

- **Branches.** Never commit to master, and don't push. Use `chore/quality-gates-rollout`, or
  one branch per item if the diff grows large; say which.
- **One concern per commit.** A violation fix never shares a commit with the setting that
  revealed it.
- **Ask first:**
  - before any change that alters app behaviour;
  - before disabling a rule;
  - before adding an exception or allowlist entry;
  - before installing anything global. npm devDependencies in `frontend` are fine.
- **Tests.** Run the frontend and backend tests after every change. Run the whole gate set at
  the end: `node C:\src\claude-quality-gates\runner\cli.mjs --mode manual --base master --report-only`.
- **The engine.** Don't change C:\src\claude-quality-gates. Write engine problems down for the
  report instead.
- **The worktree.** Remove `C:\src\cebularz2-qg` and the `qg-phase2-proof` branch only once I
  say its commit is fully carried over.

## Finish with a report

- What changed, commit by commit.
- Every check's result before and after, as a table.
- The decisions still waiting for me: gitleaks, OSV, CRAP, jscpd and mutation survivors.
- Anything the engine got wrong, and anything in the spec or in docs/running-on-cebularz2.md that
  turned out wrong.
- Update `docs/running-on-cebularz2.md` in C:\src\claude-quality-gates? No: list the needed
  changes in the report, and I'll apply them there.
