# CLAUDE.md

- Before a commit or push: `npm run check`.
- Quality gates are required here: Claude's git commit and git push go through the quality-gates plugin's checks. Do not work around a blocked commit or push; fix what the checks report.
- If a session says "quality gates NOT active", install the plugin before committing. From a terminal in this repo: `claude plugin marketplace add kolejniczak/claude-quality-gates`, then `claude plugin install quality-gates@claude-quality-gates --scope local`, then start a new session. The README's "Install the plugin" section has the details.
- Clearing a CodeScene finding, or checking a plan before the second review: `docs/refactoring-to-code-health-10.md`.
