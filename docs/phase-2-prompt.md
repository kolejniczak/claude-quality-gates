/mattpocock-skills:implement Build phase 2 of the quality-gates plugin, "Recipes proven on tempo",
as defined in C:\src\tempo\.scratch\shared-quality-gates\spec.md. Read the whole spec first. It is
the source of truth and its decisions are settled, so don't reopen them; where one turns out wrong
in practice, say so in the final report.

## Where things stand

Phase 1 is done in C:\src\claude-quality-gates (see README.md, docs/running-on-tempo.md and
`git log`):

- A Node 24 ESM runner with zero runtime dependencies, tested with Vitest.
- The result contract, the config schema and the scope module (commit, push, manual).
- Checks: dotnet-tests, .NET CRAP (matches ReportGenerator on tempo), jscpd, gitleaks 8.30.1 and
  osv-scanner 2.7.1.
- New checks plug into `runner/run.mjs` (CHECKS) and follow the pattern of
  `runner/checks/*.mjs`.

## Facts about this machine

- **Installed tools.** gitleaks and osv-scanner live in C:\Users\kolej\bin, which is on the user
  PATH. `cs` (CodeScene), semgrep and pipx are not installed. Go is not installed, and `python`
  is only the Windows Store stub.
- **tempo.** Its config is .claude\quality-gates.json, which is gitignored. Output goes to
  connector\.metrics\quality-gates\. TempoConnector.Stdio is left out of CRAP. NuGet lock files
  are committed on main.
- **tempo's earlier ub-mode results.** These are under connector\.metrics\: mutation-*,
  stryker-*.log and crap*. Stryker.NET 5.0.0 is pinned in connector\dotnet-tools.json.
- **cebularz2.** C:\src\cebularz2 has a .NET backend (PriceTracker.slnx, dotnet-tools.json), a
  frontend\ using Vite, Vitest and TypeScript, and a Python tools\ folder.
- **kierasy.** C:\src\kierasy has no Vitest yet; adding it is rollout step 3. So prove the
  TypeScript parts on cebularz2's frontend\ only.

## Scope: phase 2 only

1. **TypeScript recipe as checks:**
   - `tsc --noEmit`, ESLint, Prettier `--check` where the repo uses Prettier, and Vitest with
     Istanbul coverage.
   - Tool versions come from the repo's lock file; the runner never installs them.
2. **TypeScript CRAP proof of concept, to the spec:**
   - Complexity per function from `@typescript-eslint/typescript-estree`, not counting nested
     functions.
   - Coverage from Istanbul, with each statement assigned to its innermost enclosing function.
   - A missing or ambiguous mapping is ERROR, never a score.
   - Hand-calculated fixtures: TSX components, class methods, arrow functions, nested functions,
     and several statements on one line.
   - Settle how the runner loads typescript-estree without a runtime dependency (for example from
     the target repo's node_modules), and explain the choice in the report.
   - The check doesn't block until the proof of concept passes.
3. **Mutation testing:**
   - Configs:
     - Stryker.NET: `--break-at 100`, with `threshold-high` and `threshold-low` both at 100.
     - StrykerJS: Vitest runner, with `thresholds {high:100, low:100, break:100}`.
     - Test each config separately.
   - The runner builds each tool's `--mutate` list from critical-path files changed in the push
     scope. A change to a test, dependency or config file widens it to all critical paths of that
     stack.
   - Suppression rules: a suppression without both a mutator and a reason fails, and so does a
     blanket `all`. List new suppressions in every result.
   - Report killed, survived, no-coverage, timeout and ignored counts.
   - Results follow the spec's table. Zero mutants is SKIP, never PASS. Any survivor or
     no-coverage mutant is FAIL. A config, glob or test-discovery error is ERROR.
   - Prove parity with tempo's earlier ub-mode mutation results.
   - Add the `mutate` entry point to the CLI: no argument, a path, or `--all`.
4. **CodeScene check (`cs delta`):**
   - First find out how `cs` reports an expired licence.
   - SKIP with a one-line notice when `cs` is missing or `cs auth status` shows no valid login or
     licence. Valid login: scored, with target 10.0 for changed files. Any other `cs` error:
     ERROR.
   - `cs` is not installed here, so prove the behaviour with fake tools. On the real repos, SKIP
     is the expected result.
5. **Semgrep CE:**
   - The TypeScript/React check: `p/typescript`, `p/react` and `p/javascript`, with
     `--metrics=off`.
   - The C# trial (`p/csharp`) on tempo and cebularz2. Measure the share of files parsed without
     errors, findings beyond the Roslyn analyzers, and false positives. Record the results either
     way.
6. **Gitleaks → Betterleaks:**
   - Check github.com/betterleaks/betterleaks. If v2 has shipped stable, swap the adapter as the
     spec's Gitleaks note describes, and always pass `--validate=false --analyze=false`.
   - If v2 is not stable, keep Gitleaks and say so.

## Constraints

- **Report-only.** No hooks, no plugin manifest and no slash commands; those belong to phase 3.
  ub-mode stays.
- **Every new check follows the phase-1 contract:**
  - It resolves its tool before deciding to skip.
  - A missing tool, timeout or unreadable report is ERROR.
  - A SKIP always gives its reason and is never shown as a pass.
  - Tests use fake tools, so none of them needs a real cs, semgrep or Stryker.
- **The runner keeps zero runtime dependencies.**
- **No tracked file in tempo, cebularz2 or kierasy changes without my OK.** Check
  `git status --porcelain` before and after. If a repo needs a change (for example StrykerJS in
  frontend's package.json, or a stryker-config), propose it. Do it only on a separate branch in a
  worktree, and don't push.
- **Installs.** Ask before installing anything (semgrep, pipx, cs). If I agree, install at user
  scope, verify each release checksum, and tell me what changed, including any PATH change for
  Windows, not only Git Bash.
- **Commits.** Commit in small steps in C:\src\claude-quality-gates. Run the typecheck and single
  test files as you go, and the full suite at the end. Finish with the code-review skill.

## Finish with a report

- What was built.
- Test results.
- Every check's result on tempo and on cebularz2 (backend and frontend).
- TS CRAP fixtures and the PoC verdict.
- Mutation parity with the ub-mode results.
- The Semgrep C# trial numbers.
- The Betterleaks decision.
- Anything in the spec that turned out wrong.

Also update docs/running-on-tempo.md, and add docs/running-on-cebularz2.md in the same style.
