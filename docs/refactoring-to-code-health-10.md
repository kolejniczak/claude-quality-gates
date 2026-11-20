# Refactoring a module to Code Health 10.0

What the `refactor/file-kinds-code-health` series learned while it brought 13+ modules to CodeScene Code Health 10.0 without changing behaviour (Nov 2026, tickets 01–13, 30, 31, and the earlier `crap-code-health` series). It has two parts: the **process** that kept each refactor safe, and a **catalogue** of each finding, the fix that cleared it, and the trap beside it. Nothing here is specific to this repo except the commands, so you can reuse it in other repos.

## Part 1: the process

One ticket = one module = one PR into an integration branch. Each PR has the same commit shape:

1. `test(<module>): pin …`: characterisation tests only, passing on the **old** code.
2. `refactor(<module>): …`: one or more small refactor commits, each named for the concept it extracts ("name the leak-to-finding mapping", "split parseXml into named phases").
3. Optionally `refactor(<module>): apply the review of …`: the follow-up from the code review.

### 1. Plan before code, and get a second opinion

Grill the plan first (`/grill-me` on the ticket), then give it to a second reviewer (another model) before implementing. In every ticket the second reviewer found 1–3 corrections. Most fell into the recurring classes in Part 1 §6, so check for those yourself first.

### 2. Measure first: the review tool is the source of truth

- Run `code_health_review` on the file **before** you edit it and again at the end. The finding list in the ticket is a snapshot that goes stale.
- 10.0 can also need **Overall Code Complexity** (the mean complexity across the file) to clear, even after every function finding is gone. Small extracted helpers lower that mean.
- Don't predict the final score from a helper count. Extract, re-review, and repeat.

### 3. Characterisation tests, committed first

- **Pin exact output.** Assert the whole message, status and finding object (`toEqual`), not a regex.
- **`toThrow('text')` matches a substring.** Use `toThrow(new Error(msg))` (deep equality) or catch the error and `toBe` its message.
- **Pin bugs as they are, then file a ticket.** A characterisation test that hits a bug pins the buggy output. Fixing it would break the "no behaviour change" contract. Examples: ticket 07 → 29 (`++` lines drop hunks), ticket 12 → 31 (gitleaks empty fields, `-` paths).
- **Tests are scored too.** The gate runs duplication and Code Health checks on test files as well. Use `test.each` tables and shared fake builders, never copied setup.
- **Fixtures must reach the branch they claim to test.** The reviewer caught several fixtures that only *looked* like they reached the code path: a SKIP fixture that returned ERROR, a file "above the stack" that sat beside it, and a `[[1,2]]` parsed as a header instead of a value. Check each new test against the code path it is meant to reach.
- Use a fresh temp directory per test when the module has a process-wide cache.

### 4. Prove parity: before/after, byte for byte

When the tests can't cover the input space, use a **throwaway parity harness**:

- Put it in a session scratch directory, **outside the repo**. A harness left in the repo, even in an ignored folder, broke `eslint .` for later tickets.
- It imports the module, runs it over a fixed **corpus**, and prints one JSON line per input with a stable case id: the result, or the error message.
- Run it after the test commit and again after each refactor commit. `diff` the two outputs. They must be identical.
- **Keep everything deterministic.** Seed random inputs. Sort the corpus. If the module reads Git state, point it at a **fixed fixture repo**, not the working checkout: your own commits change HEAD, the commit counts and the state ids.
- Use **curated, valid bases** for the corpus, plus generated variants (remove a key, swap a type). Test inputs written inline in test bodies can't be lifted as-is.
- Random fuzzing is cheap and catches a lot. Ticket 02 ran 40,000 random inputs with 0 differences.

### 5. Verify honestly

- `npm run check` (typecheck + lint + full suite), then the gate. The gate runs **twice**: against the PR's base **SHA** (this PR alone) and against `main` (the whole series, so it also catches failures inherited from earlier tickets).
- Use the base **SHA**, not the branch name. After the merge, `--base <integration-branch>` is an empty range.
- **SKIP is not PASS.** The gate skips CodeScene when `cs` is missing or not logged in, and on its own that SKIP still exits 0. Run the gate with `--require codescene`, which turns that SKIP into BLOCK. The same goes for tests that skip when a binary is missing: confirm that the real-tool tests ran.
- When the plan departs from the ticket (a different base, an expected FAIL left for the next ticket, a test that can't be reached), **rewrite the acceptance criterion**. A note beside an unticked box isn't enough. Never record a failing gate as passing. Record it as an *expected FAIL*, with its reason.
- Mutation testing is expensive here (15 minutes to over an hour per run, and static mutants run the whole suite). Run it once over the critical paths at the end of the series, not per ticket. A per-ticket run needs the same tests, the same tool version and the same concurrency for both runs. Compare the score **percentage**, not the mutant counts.

### 6. The recurring plan corrections

The second reviewer flagged these classes again and again. Check for them before you hand a plan over:

| Class | Example | Rule |
|---|---|---|
| Wrong base or target | Recipe said `main`, the series used the integration branch | Record the real base SHA and PR target in the ticket |
| Missing "before" measurement | Plan named only the final score | Review, harness and baseline all come before the first refactor commit |
| SKIP counted as PASS | `cs` missing in the reviewer's sandbox | `--require codescene`; assert the check's status, not the exit code |
| Substring assertions | `toThrow('msg')` | Whole-value equality |
| Fixture misses the branch | SKIP case returned ERROR | Trace each fixture to its code path |
| Silent behaviour change | Empty arrays on ERROR "since callers ignore them" | Behaviour = the return value, not today's callers |
| Criterion vs plan conflict | `--base main` must PASS, but an inherited failure exists | Edit the criterion and say why |
| Harness can't be identical | Git state changes between runs | Fixed fixture inputs |
| Ticket text was wrong | "skip reasons" that the function never produces | Trust the code, correct the ticket |

## Part 2: the finding catalogue

| Finding | What it looked like | Fix that cleared it | Trap |
|---|---|---|---|
| **Complex Method / Bumpy Road** | One function doing parse + validate + map (`parseXml`, `evaluateMutation`, `pushScope`, `diffChanges`) | **Split into named phases** that read as a pipeline: `readReport → thresholdProblem → selectionProblem → countMutants → findingsOf → …`. Each `…Problem` returns `string \| undefined`, and the caller returns on the first problem. | Keep the **order of checks** and the error priority exactly the same. Partial results returned alongside an ERROR are behaviour too. |
| **Large switch / if-chain on a kind** | `switch (type)`, markup-prefix branches, decision-point node types | **Lookup table**: a module-level `Map` or array of `[key, handler]` (`TYPES`, `MARKUP`, a decisions set) | Use a `Map`, not a plain object: inherited names like `constructor` become false matches. Keep the table in the old branch order, and keep short-circuiting (`.some`). |
| **Precedence chain** | Nested ifs choosing a name or value | **Resolver chain** with `??`: `own ?? variable ?? assignment ?? …` | `??` keeps `false` and `0`, but `\|\|` doesn't. The order of the chain *is* the precedence. |
| **Excess Function Arguments** | Recursion that threads `root, problems, at, …` | **Context object** for what doesn't change between calls (`{ root, problems }`, `ParseState { stack, root }`). Pass only what varies. | Settle in the plan which ticket owns this finding when the split takes two PRs. |
| **Code Duplication** (in code) | `listOf` / `recordOf` with the same container walk | **One shared helper**, with the difference passed as a parameter | Keep the exact stopping behaviour (for example, a length check at the start of each entry). A global "stop" flag changes the output. |
| **Code Duplication** (in tests) | Copied fake-tool setup per test | **Shared builders** (`gateRepo`, `fakeTool`, …) and `test.each` tables | The gate scores tests, so a clone in a test fails the PR. |
| **Overall Code Complexity** | Every function clears, but the file mean stays high | A few **small named predicates and helpers** (`touchesChange`, `toFinding`, the plural choice) | Add only what the re-review asks for. |
| **Complex Conditional** | Long boolean expressions inline | A **named predicate** with a JSDoc `@param` type | Untyped helpers lose the type check's protection. |
| **Inline mapping** | Raw tool output turned into a finding inside `run` | Extract a **`toFinding`** mapper (gitleaks, semgrep) | Pin every field, including the empty and missing ones (`StartLine: 0`, empty `Description`). |

## Part 3: what slowed the series down

These are process costs, not code issues. Fix them before the next series:

- The recipe changed mid-series (`main` → integration branch, per-ticket mutation → one final run), but the tickets kept the old criteria. Each change cost a review round. When the recipe changes, update every open ticket in one pass.
- The recipe and tickets live in an ignored `.scratch/` folder, so the ticket notes are local-only. Make that choice on purpose.
- The checks were run by hand, every ticket: typecheck, lint, tests, and the gate on two bases. One `npm run check` would have run them all.
- Since fixed: `npm run check` runs typecheck, lint and tests in one command, the pre-push hook (`.githooks/pre-push`) runs it before every push, CI runs it on every push and PR into `main` and the integration branch, and the gate's `--require codescene` blocks on a skipped CodeScene check.
