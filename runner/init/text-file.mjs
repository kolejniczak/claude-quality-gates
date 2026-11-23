// Reading the files init changes, and writing their new text in the style of the old: the same
// line ending, and for JSON the same indent and final newline.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A file init plans to create or change: its text before (null: it does not exist) and after.
 * @typedef {{ path: string, before: string | null, after: string, why: string }} FileChange
 * @typedef {{ changes: FileChange[], notes: string[] }} PlanPart what one part of init proposes, and
 *   what it notices but leaves alone
 */

/** The text of a repo file, or null when there is none. @param {string} repoRoot @param {string} path */
export function readText(repoRoot, path) {
  const file = join(repoRoot, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** The line ending a text uses: CRLF when it has one, else LF. @param {string | null} text */
export const eolOf = (text) => (text?.includes('\r\n') ? '\r\n' : '\n');

/** The lines of a text, without their line endings. @param {string} text */
export function linesOf(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Lines joined with `eol`, each ending in it. @param {string[]} lines @param {string} eol */
export const joinLines = (lines, eol) => lines.map((line) => `${line}${eol}`).join('');

/**
 * `value` as JSON written like `before`: its indent (two spaces by default), its line ending, and
 * a final newline when it had one (a new file gets one).
 * @param {string | null} before @param {unknown} value
 */
export function jsonLike(before, value) {
  const indent = /\n([ \t]+)"/.exec(before ?? '')?.[1] ?? '  ';
  const eol = eolOf(before);
  const finalNewline = before === null || /\n$/.test(before);
  const text = JSON.stringify(value, null, indent).replaceAll('\n', eol);
  return finalNewline ? `${text}${eol}` : text;
}
