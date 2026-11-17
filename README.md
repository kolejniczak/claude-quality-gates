# claude-quality-gates

The engine of the `quality-gates` Claude Code plugin: a Node runner (ESM, Node 24, zero runtime
dependencies) that runs a repo's quality gates and reports each one as `PASS`, `FAIL`, `ERROR` or
`SKIP`. The design is in tempo's `.scratch/shared-quality-gates/spec.md`.

**Status: phase 1, engine, report-only.** There are no hooks, plugin manifest or commands yet;
they come in phase 3.

## Run

```sh
node runner/cli.mjs --mode manual --report-only            # from inside the repo to check
node runner/cli.mjs --mode manual --base origin/main --repo C:/src/tempo --report-only
node runner/cli.mjs --mode commit --only gitleaks
```

- `--mode commit` checks the index. It refuses to run when a gated path has unstaged or untracked
  changes.
- `--mode push` checks `@{u}..HEAD`. Without an upstream it uses the merge-base with
  `baseBranch` (or `origin/HEAD`, then `main`). With no base at all it checks the whole history,
  and if none of these can be computed it blocks.
- A push checks exactly the commits. It refuses to run when a gated path has uncommitted changes.
- `--mode manual` resolves the same base as push, and `--base <ref>` overrides it. It checks the
  working tree, including uncommitted changes anywhere, and its state id gets `+dirty:<hash>`.
- `--only` takes known check names. An unknown name is a usage error (exit 2), so a typo never
  becomes a run of nothing that passes.
- With no `osv-scanner.toml`, the runner passes an empty `--config`, so no nested config applies
  without being audited. A `[[PackageOverrides]]` entry that ignores a whole package fails the
  check.
- Every run prints its scope, the Git state it checked (`index:<tree>` or
  `commit:<sha>[+dirty:<hash>]`) and the config hash.
- Exit codes:
  - `0`: no required check failed.
  - `1`: blocked. A required check is `FAIL` or `ERROR`, or the config or scope is unusable.
  - `2`: bad arguments.
- `--report-only` always exits `0`.

Reports go to `<outputDir>/<timestamp>-<mode>/`, with one folder per check and a `result.json`,
plus `<outputDir>/last-run.json`. The runner refuses an `outputDir` that git does not ignore.

## Config: `.claude/quality-gates.json`

Validated against [`schema/quality-gates.schema.json`](schema/quality-gates.schema.json). Minimal:

```json
{
  "stacks": {
    "dotnet": { "paths": ["connector"], "solution": "connector/App.slnx" },
    "python": { "paths": ["tools"] }
  }
}
```

Each check takes `required` (default `true`), `runOn` (`commit`/`push`/`manual`) and
`timeoutSeconds`, plus its own settings:

| Check | Kind | Runs on | Settings (defaults) |
|---|---|---|---|
| `dotnet-tests` | whole-area | commit, push, manual | `dotnet test <solution> --collect "Code Coverage;Format=cobertura"` |
| `crap` | change-scoped | push, manual | `limit` 10 |
| `jscpd` | change-scoped | push, manual | `paths` (the .NET paths), `format`, `ignore` (`**/bin/**,**/obj/**`), `minTokens` |
| `gitleaks` | change-scoped | commit, push, manual | — |
| `osv-scanner` | whole-area | push, manual | `config` (`osv-scanner.toml`), `paths` (`.`) |

Python folders have no recipe, so every run lists them as "not gated (no recipe)".

`tools.<name>.command` replaces how a tool is started; the tests use it for fake tools.

## Pinned tools

The runner checks versions and never installs anything. A missing tool, or one at a different
version, is `ERROR`, and the message names the install command.

| Tool | Version | Notes |
|---|---|---|
| gitleaks | 8.30.1 | Run with `--exit-code 2`, because gitleaks also exits 1 on its own errors. |
| osv-scanner | 2.7.1 | `scan source -r … --config … --format json --output-file …` |
| jscpd | 5.4.2 | Through `npx --yes jscpd@5.4.2`: `--baseline-from-ref <merge-base> --fail-on-new-clones --fail-on-empty` |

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

## OSV-Scanner exceptions

Each `[[IgnoredVulns]]` entry needs all of the following, or the check fails:

- `id`
- `reason`
- `effectiveUntil`, an unquoted TOML date. `ignoreUntil` is deprecated.
- A `# package: <ecosystem>/<name>` comment inside the entry. OSV-Scanner rejects unknown keys,
  so the package cannot be a key.

An expired entry also fails. A `[[PackageOverrides]]` entry that ignores a whole package fails:
each advisory must be listed under `[[IgnoredVulns]]`. Every result lists the active exceptions.

## Develop

```sh
npm install
npm test           # vitest
npm run typecheck  # tsc --checkJs over runner/ and tools/
```
