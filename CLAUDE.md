# CLAUDE.md

- Running a Code Health ticket (plan, branch, measure, finish): `.scratch/!archive/code-health/RECIPE.md` (`.scratch/` is git-ignored).
- Implement a ticket or feature on its own branch in the main checkout `C:\src\claude-quality-gates`, not in a separate worktree.
- Branch base and PR target for those tickets: the recipe's §0.
- Clearing a CodeScene finding, or checking a plan before the second review: `docs/refactoring-to-code-health-10.md`.
- Before a commit or push: `npm run check`.
- Pushing a ticket's branch and opening its PR, or cleaning up after the merge: `/ticket-finish`, which only the owner invokes; read `.claude/skills/ticket-finish/SKILL.md` for its steps.
- Quality gates are required here: Claude's git commit and git push go through the quality-gates plugin's checks. Do not work around a blocked commit or push; fix what the checks report. If a session says "quality gates NOT active", fix the plugin install before committing.
