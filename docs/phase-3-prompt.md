Plan phase 3 of the quality-gates plugin, "Claude integration and distribution", as defined in
C:\src\tempo\.scratch\shared-quality-gates\spec.md. Read the whole spec first. It is the source of
truth and its decisions are settled, so don't reopen them; where one turns out wrong in practice,
say so in the tickets and in the final report.

This session **plans only**. It slices phase 3 into tickets, writes a recipe for them, and stops
for my approval. Each ticket then runs in its own session ("run ticket NN per
`.scratch/phase-3/RECIPE.md`").

## Where things stand

Phases 1 and 2 are done in C:\src\claude-quality-gates (see README.md, docs/running-on-tempo.md,
docs/running-on-cebularz2.md, docs/phase-2-prompt.md and `git log`):

- A Node 24 ESM runner with zero runtime dependencies, tested with Vitest; `node runner/cli.mjs`
  with `--mode commit|push|manual`, `--only`, `--require`, `--report-only`, and `mutate`.
- The result contract, the config schema (`schema/quality-gates.schema.json`) and the scope module.
- Checks: dotnet-tests, crap, tsc, eslint, prettier, vitest, ts-crap, jscpd, gitleaks, codescene,
  semgrep (TypeScript only; the C# trial said no), osv-scanner, stryker-net, stryker-js.
- Proven on tempo (CRAP matches ReportGenerator, mutation matches ub-mode mutant by mutant) and on
  cebularz2's frontend (TS CRAP PoC: 246 functions, 0 mapping errors).
- The deepening series (PR #55: decode, the tool step, the process tree, the mutation verdict) is
  merged into `main`. Start from `main`.
- There is **no** plugin manifest, marketplace, hook, slash command, guard script, `init`, `audit`
  or principles skill yet. That is phase 3.

## Facts about this machine (re-check each before relying on it)

- **Claude Code** 2.1.330. `claude plugin list --json` is what the guard will call; confirm its
  fields (`id`, `version`, `enabled`, `installPath`, `projectEnabled`, errors) on this version.
- **Hook limits.** Find Claude Code's timeout for command hooks and whether a hook can raise it.
  A push gate with mutation runs for minutes on tempo. Per the spec, a timeout is ERROR and
  blocks; if the limit makes the push hook unusable, say so in the plan, don't work around it.
- **The repo.** `kolejniczak/claude-quality-gates` on GitHub, private, default branch `main`.
  `gh.exe` is in `C:\Program Files\GitHub CLI\`, not on Git Bash's PATH; call it from PowerShell.
  The spec's "gh is not installed" open item is out of date.
- **Installed tools.** gitleaks 8.30.1 and osv-scanner 2.7.1 in C:\Users\kolej\bin; semgrep
  1.185.0 through pipx; **cs 1.0.58 is now installed** and authenticates through
  `CS_ACCESS_TOKEN`. So the codescene check can run for real; phase 2 proved it with fake tools
  only.
- **Betterleaks.** On 2026-11-22 the newest v2 was `v2.0.0-rc.9` (prerelease); the latest stable
  release was `v1.10.1`. Look again (`gh release list -R betterleaks/betterleaks`). Swap the
  adapter as the spec's Gitleaks note describes only if v2 is stable; otherwise keep Gitleaks and
  say so.
- **tempo.**
  - It gitignores all of `.claude/` (`.gitignore` line 5), so a committed `.claude/settings.json`,
    `.claude/quality-gates.json` or guard script is impossible today.
  - `.claude\` holds `quality-gates.json` (the runner's config, see docs/running-on-tempo.md),
    `settings.local.json` and `skills\ub-mode\SKILL.md`.
  - Output goes to `connector\.metrics\quality-gates\`.

## Scope: phase 3 only

1. **Plugin and marketplace.** `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`
   in this repo, which is both the marketplace and the plugin. Every entry point calls the runner
   through `${CLAUDE_PLUGIN_ROOT}`. No npm package, no `npx`, no native git hooks.
2. **Hooks.**
   - They match every Bash command. The runner decides whether it is a commit or a push,
     handling chained commands, `cd … &&` and `git -C`. A command that cannot be parsed reliably
     but contains `git` and `commit`/`push` runs the gate anyway.
   - Commit hook and push hook run the checks the spec lists for each.
   - The parser gets its own table of test cases, including the ones that must *not* trigger.
3. **Commands.** `/quality-gates:check`, `/quality-gates:mutate [path|--all]`,
   `/quality-gates:init` and `/quality-gates:audit` (`disable-model-invocation: true`), as the
   spec's "When the checks run" section describes them.
4. **`init`.** Everything the spec lists, plus: when the repo ignores `.claude/`, the preview
   proposes `.claude/*` with un-ignore lines for `settings.json`, `quality-gates.json` and
   `hooks/quality-gates-guard.mjs`. Prove it on tempo.
5. **The guard script.** `.claude/hooks/quality-gates-guard.mjs`, standalone (it must work when
   the plugin is missing), registered by `init` as `SessionStart` and `PreToolUse` on Bash, as
   the spec's install-verification section describes.
6. **The principles skill.** ub-mode without its commands (Make it Work / Make it Right /
   Practice, TDD, keep a log), ported from tempo's `.claude\skills\ub-mode\SKILL.md`. tempo keeps
   its own copy until rollout.
7. **CodeScene for real.** On tempo, show a valid login giving a score with target 10.0, and
   record how an expired or invalid licence looks if you can see one.
8. **Betterleaks.** See the facts above.
9. **README bootstrap.** A first install from a terminal (`claude plugin marketplace add …`,
   `claude plugin install …`), because `/quality-gates:init` does not exist until the plugin is
   installed.
10. **Switch-on, last.**
    - On tempo: run `init`, enable the plugin and its blocking hooks, on a branch in a tempo
        worktree. Don't push it without my OK. ub-mode stays.
    - Then, as the very last ticket, the same in this repo (dogfooding: the plugin passes its own
        gates). Last, so a broken hook can't block the repo that would fix it.

## What this session writes

1. **`.scratch/phase-3/RECIPE.md`**, the recipe every phase-3 ticket follows. `.scratch/` is
   git-ignored and exists only in the main checkout, so tickets read it by absolute path.
   - Reuse `.scratch/code-health/RECIPE.md` §0 and §1 by reference, with these changes:
     - The integration branch is `feat/phase-3`, branched from `main`. Every ticket branches from
       it in its own worktree and opens its PR into it.
     - Record the branch-point SHA in the ticket notes; the CodeScene gate runs against it.
     - Every changed file reaches Code Health 10.0, test files included
       (`--only codescene,jscpd --require codescene`, against the SHA and against `main`).
   - Replace §2 and §3 (characterisation tests, before/after harness) with test-first TDD: a
     failing test first, whole-value assertions, fake tools and fake repos (`gateRepo`,
     `fakeTool`), and no real Claude Code needed in any test.
   - Keep the "before you hand the plan over" table, and add rows for what phase 3 risks most:
     a hook that silently passes, a guard that fails open, and a parser case that skips a gate.
2. **`.scratch/phase-3/issues/NN-<slug>.md`**, one ticket per vertical slice. Each says what it
   builds, its acceptance criteria (tied to the spec's Definition of Done items where they apply),
   its test cases, and what blocks it.
   - **Ticket 01 is a tracer bullet:** the manifest, the marketplace and `/quality-gates:check`
     calling the runner, loaded with `claude --plugin-dir` in a throwaway repo. Everything else is
     blocked by it.
   - The switch-on on tempo comes after everything else, and dogfooding in this repo is the last
     ticket.
   - The last ticket also writes the final report (below).
3. **`.scratch/phase-3/README.md`**, in the style of `.scratch/deepening/README.md`: the series,
   the recipe link, and a frontier table (`# | Ticket | Blocked by`).

Then **stop** and give me the ticket list, the frontier, and anything in the spec that already
looks wrong. Don't start a ticket.

## Constraints (for every ticket)

- **Report-only until the switch-on.** Hooks are built and tested against fake repos. No repo
  enables them before the switch-on tickets.
- **Every new code path follows the result contract:**
  - A missing tool, timeout or unreadable report is ERROR, and ERROR blocks.
  - A SKIP always gives its reason and is never shown as a pass.
  - Fail closed: a hook or guard that cannot decide blocks; it never lets a commit through.
- **The runner and the guard keep zero runtime dependencies.**
- **No tracked file in tempo, cebularz2 or kierasy changes without my OK.** Check
  `git status --porcelain` before and after. Changes tempo needs go on a separate branch in a
  worktree, and are not pushed. cebularz2 and kierasy are phase 4; don't touch them.
- **Installs.** Ask before installing anything. If I agree, install at user scope, verify each
  release checksum, and tell me what changed, including any PATH change for Windows, not only
  Git Bash.
- **Commits.** Small steps. Run the typecheck and single test files as you go, and
  `npm run check` before every commit. Finish each ticket with the code-review skill.
- **Pushing and PRs are mine.** I finish each ticket with `/ticket-finish`. Don't push, tag or
  open PRs.

## Release (after the last ticket)

The series ends at "ready to release": `plugin.json` at `0.1.0`, the marketplace entry, the README
bootstrap, and a tested `--plugin-dir` install. I merge `feat/phase-3` into `main` and push the
`v0.1.0` tag. Then a fresh session runs this checklist and records the results in the README:

- Install from the private repo with the README bootstrap, on a clean Claude profile.
- tempo pins `v0.1.0` with `ref` in `extraKnownMarketplaces`; the guard is quiet.
- A wrong `ref` or version, a disabled plugin, and an uninstalled plugin each give the "quality
  gates NOT active" message, and Claude's `git commit` and `git push` are blocked.

## Final report (the last ticket writes it)

- What was built.
- Test results.
- Every Definition of Done item with its evidence; items 1, 2, 3, 7 and 9 especially.
- The hooks' results on tempo: a commit and a push that pass, one that blocks, and the scope each
  printed.
- CodeScene's real result on tempo.
- The Betterleaks decision.
- The release checklist, ready to run.
- Anything in the spec that turned out wrong.

Also update README.md (status: phase 3; the bootstrap section) and docs/running-on-tempo.md (how
the plugin runs there, the hooks, the guard and `init`).
