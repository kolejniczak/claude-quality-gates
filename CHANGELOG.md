# Changelog

## Unreleased

- **`/quality-gates:precheck`: the push checks, without mutation, that Claude may run itself.**
  It is `/quality-gates:check` without `stryker-net` and `stryker-js`, which take hours, and its
  skill lets the model invoke it, so Claude can find what the gates would block while it works
  rather than at the blocked commit. An `--only` that names a mutation check is refused. The
  hooks are unchanged: a commit and a push still run their own checks, and a push still mutates.
  `/quality-gates:check` is unchanged and still user-invoked only.
- **`criticalPaths` take `!` exclusions.** A leading `!` now excludes what the rest of the glob
  matches, as in `.gitignore`: the last entry that matches a file decides, and a list that starts
  with an exclusion is read as if it began with `**`. So `["!**/crud/**"]` mutates everything
  except crud. Before, an entry starting with `!` matched nothing. No migration is needed. Only
  the mutation checks read `criticalPaths`. See
  [the reference](docs/reference.md#config-claudequality-gatesjson).
- **The mutation checks name the changed files they skip.** A push or `mutate` run whose changed
  source files fall outside `criticalPaths` prints
  `note: not mutated (outside criticalPaths): N files` and lists them in `details.notMutated`.
  The note does not change the status or the verdict.
- **`/quality-gates:audit` lists the mutation exclusions.** Next to the crap-allow markers, Stryker
  suppressions and OSV exceptions, a `mutation exclusions` line lists each `!` entry in
  `criticalPaths` with the number of tracked files it excludes, and marks one that matches no
  tracked file. The audit skill judges whether the excluded code is still plumbing.
