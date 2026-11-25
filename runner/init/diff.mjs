// A unified diff of two texts, for init's preview. Lines compare by their text: a CRLF line equals
// the same LF line. A last line without a newline is marked as git marks it.

const CONTEXT = 3;
const NO_NEWLINE = '\\ No newline at end of file';

/**
 * One line of a text: its text, and whether a newline ends it.
 * @typedef {{ text: string, ended: boolean }} Line
 * @typedef {{ op: ' ' | '-' | '+', line: Line, oldNo: number, newNo: number }} Edit
 *   oldNo, newNo: how many old and new lines come before this one
 */

/** @param {string} text @returns {Line[]} */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.pop() ?? '';
  const lines = parts.map((part) => ({ text: part.replace(/\r$/, ''), ended: true }));
  if (last !== '') lines.push({ text: last.replace(/\r$/, ''), ended: false });
  return lines;
}

/** @param {Line} a @param {Line} b */
const same = (a, b) => a.text === b.text && a.ended === b.ended;

/**
 * The longest-common-subsequence lengths of every pair of suffixes.
 * @param {Line[]} a @param {Line[]} b
 */
function lcsTable(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = same(a[i], b[j]) ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

/**
 * The edits that turn `a` into `b`: kept, removed and added lines in order.
 * @param {Line[]} a @param {Line[]} b @returns {Edit[]}
 */
function edits(a, b) {
  const lines = { a, b, table: lcsTable(a, b) };
  /** @type {Edit[]} */
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const op = nextOp(lines, i, j);
    out.push({ op, line: op === '+' ? b[j] : a[i], oldNo: i, newNo: j });
    if (op !== '+') i++;
    if (op !== '-') j++;
  }
  return out;
}

/**
 * The edit at old line i and new line j: keep a line both have, else remove before adding when
 * either keeps the longest common subsequence.
 * @param {{ a: Line[], b: Line[], table: number[][] }} lines @param {number} i @param {number} j
 * @returns {Edit['op']}
 */
function nextOp({ a, b, table }, i, j) {
  if (i >= a.length) return '+';
  if (j >= b.length) return '-';
  if (same(a[i], b[j])) return ' ';
  return table[i + 1][j] >= table[i][j + 1] ? '-' : '+';
}

/**
 * The runs of edits a hunk shows: each change with up to CONTEXT kept lines around it, runs that
 * touch or overlap joined.
 * @param {Edit[]} all @returns {Edit[][]}
 */
function hunks(all) {
  /** @type {{ from: number, to: number }[]} */
  const ranges = [];
  all.forEach((edit, index) => {
    if (edit.op === ' ') return;
    const from = Math.max(0, index - CONTEXT);
    const to = Math.min(all.length, index + CONTEXT + 1);
    const last = ranges.at(-1);
    if (last && from <= last.to) last.to = to;
    else ranges.push({ from, to });
  });
  return ranges.map(({ from, to }) => all.slice(from, to));
}

/** @param {Edit[]} hunk */
function hunkHeader(hunk) {
  const oldCount = hunk.filter((e) => e.op !== '+').length;
  const newCount = hunk.filter((e) => e.op !== '-').length;
  const oldStart = oldCount ? hunk[0].oldNo + 1 : hunk[0].oldNo;
  const newStart = newCount ? hunk[0].newNo + 1 : hunk[0].newNo;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

/** @param {Edit} edit */
const editLines = (edit) => [`${edit.op}${edit.line.text}`, ...(edit.line.ended ? [] : [NO_NEWLINE])];

/**
 * The unified diff from `before` (null: the file does not exist) to `after`; no lines when the
 * texts are the same.
 * @param {string} path repo-relative, with /
 * @param {string | null} before
 * @param {string} after
 * @returns {string[]}
 */
export function unifiedDiff(path, before, after) {
  if (before === after) return [];
  const all = edits(splitLines(before ?? ''), splitLines(after));
  const header = [before === null ? '--- /dev/null' : `--- a/${path}`, `+++ b/${path}`];
  return [...header, ...hunks(all).flatMap((hunk) => [hunkHeader(hunk), ...hunk.flatMap(editLines)])];
}
