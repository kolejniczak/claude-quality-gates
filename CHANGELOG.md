# Changelog

## Unreleased

- **`criticalPaths` take `!` exclusions.** A leading `!` now excludes what the rest of the glob
  matches, as in `.gitignore`: the last entry that matches a file decides, and a list that starts
  with an exclusion is read as if it began with `**`. So `["!**/crud/**"]` mutates everything
  except crud. Before, an entry starting with `!` matched nothing. No migration is needed. Only
  the mutation checks read `criticalPaths`. See
  [the reference](docs/reference.md#config-claudequality-gatesjson).
