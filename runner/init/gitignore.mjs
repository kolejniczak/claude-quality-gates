// The .gitignore change: the reports folder ignored, and the .claude files the repo commits not
// ignored. A repo that ignores all of .claude/ gets `.claude/*` with un-ignore lines instead, since
// git cannot re-include a file inside an ignored folder.

import { git } from '../git.mjs';
import { eolOf, joinLines, linesOf, readText } from './text-file.mjs';

/** The .claude files a repo with the gates commits. */
export const COMMITTED = ['.claude/settings.json', '.claude/quality-gates.json', '.claude/hooks/quality-gates-guard.mjs'];

/** The lines that ignore the rest of .claude/ but not the committed files. */
const UNIGNORE = ['!.claude/settings.json', '!.claude/quality-gates.json', '!.claude/hooks/', '.claude/hooks/*', '!.claude/hooks/quality-gates-guard.mjs'];

/** The rules for all of .claude/ that init knows how to turn into `.claude/*`. */
const WHOLE_FOLDER = ['.claude', '.claude/', '.claude/*', '.claude/**'];

/**
 * A rule that ignores a path: where it is and what it says.
 * @typedef {{ source: string, line: number, pattern: string, path: string }} Rule
 * @typedef {{ change?: import('./text-file.mjs').FileChange, notes: string[] }} GitignorePlan
 */

/**
 * The rules that ignore each of `paths`, by git's own matching (tracked or not). A path that
 * no rule ignores, or that a `!` rule re-includes, has none.
 * @param {string} repoRoot @param {string[]} paths @returns {Rule[]}
 */
function ignoringRules(repoRoot, paths) {
  const input = Buffer.from(paths.map((p) => `${p}\0`).join(''));
  const run = git(repoRoot, ['check-ignore', '--no-index', '-v', '-z', '--stdin'], { allowFail: true, input });
  const fields = run.stdout.split('\0');
  /** @type {Rule[]} */
  const rules = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    rules.push({ source: fields[i], line: Number(fields[i + 1]), pattern: fields[i + 2], path: fields[i + 3] });
  }
  return rules.filter((rule) => rule.source && !rule.pattern.startsWith('!'));
}

/** Whether a root .gitignore rule ignores all of .claude/. @param {Rule} rule */
const wholeFolder = (rule) => rule.source === '.gitignore' && WHOLE_FOLDER.includes(rule.pattern.replace(/^\//, ''));

/**
 * The lines with the committed .claude files un-ignored, or the notes saying why init cannot.
 * @param {string[]} lines @param {Rule[]} rules the rules that ignore a committed file
 * @returns {{ lines: string[], notes: string[] }}
 */
function unignoreClaude(lines, rules) {
  const [first] = rules;
  if (!first) return { lines, notes: [] };
  if (!rules.every((rule) => wholeFolder(rule) && rule.line === first.line)) {
    return { lines, notes: rules.map((r) => `${r.path} is ignored by ${r.source}:${r.line} (${r.pattern}): init cannot un-ignore it; change that rule by hand`) };
  }
  const index = first.line - 1;
  const rule = `${first.pattern.startsWith('/') ? '/' : ''}.claude/*`;
  const missing = UNIGNORE.filter((line) => !lines.includes(line));
  if (!missing.length && lines[index] === rule) {
    return { lines, notes: rules.map((r) => `${r.path} is ignored by ${r.source}:${r.line} (${r.pattern}) although the un-ignore lines are there: put them after it`) };
  }
  return { lines: [...lines.slice(0, index), rule, ...missing, ...lines.slice(index + 1)], notes: [] };
}

/**
 * The lines with the reports folder ignored, when it is not yet.
 * @param {string[]} lines @param {string} repoRoot @param {string} outputDir
 */
function ignoreReports(lines, repoRoot, outputDir) {
  if (git(repoRoot, ['check-ignore', '--no-index', '-q', `${outputDir}/last-run.json`], { allowFail: true }).ok) return lines;
  const rule = outputDir.split('/').includes('.metrics') ? '.metrics/' : `/${outputDir}/`;
  const gap = lines.length && lines.at(-1) !== '' ? [''] : [];
  return [...lines, ...gap, '# quality-gates reports', rule];
}

/**
 * The .gitignore change init proposes, if any, and what it cannot change.
 * @param {string} repoRoot @param {string} outputDir repo-relative, with /
 * @returns {GitignorePlan}
 */
export function gitignorePlan(repoRoot, outputDir) {
  const before = readText(repoRoot, '.gitignore');
  const lines = linesOf(before ?? '');
  const claude = unignoreClaude(lines, ignoringRules(repoRoot, COMMITTED));
  const after = ignoreReports(claude.lines, repoRoot, outputDir);
  const why = [claude.lines !== lines ? 'un-ignore the committed .claude files' : '', after !== claude.lines ? `ignore ${after.at(-1)}` : ''].filter(Boolean);
  if (!why.length) return { notes: claude.notes };
  return { change: { path: '.gitignore', before, after: joinLines(after, eolOf(before)), why: why.join('; ') }, notes: claude.notes };
}
