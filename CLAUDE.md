# CLAUDE.md

- Running a Code Health ticket (plan, branch, measure, finish): `.scratch/code-health/RECIPE.md`. `.scratch/` is git-ignored and exists only in the main checkout `C:\src\claude-quality-gates`, so from a worktree read it there by absolute path.
- Branch base and PR target for those tickets: the recipe's §0.
- Clearing a CodeScene finding, or checking a plan before the second review: `docs/refactoring-to-code-health-10.md`.
- Before a commit or push: `npm run check`.
- Pushing a ticket's branch and opening its PR, or cleaning up after the merge: `/ticket-finish`, which only the owner invokes; read `.claude/skills/ticket-finish/SKILL.md` for its steps.
