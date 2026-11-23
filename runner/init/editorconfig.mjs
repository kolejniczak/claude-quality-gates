// The shared .editorconfig. init writes it when the repo has none. An existing one is the repo's
// own standard, so init keeps it and lists where it differs from the shared one.

import { linesOf, readText } from './text-file.mjs';

const HEAD = [
  "# The shared .editorconfig from /quality-gates:init. Where a rule conflicts with this repo's",
  '# standards, change it here with a comment that says why.',
  'root = true',
  '',
  '[*]',
  'charset = utf-8',
  'indent_style = space',
  'insert_final_newline = true',
  'trim_trailing_whitespace = true',
  '',
  '[*.md]',
  'trim_trailing_whitespace = false',
  '',
  '[*.{json,yml,yaml}]',
  'indent_size = 2',
];

const DOTNET = [
  '',
  '[*.cs]',
  'indent_size = 4',
  '# The .NET build runs the analyzers at latest-recommended with warnings as errors. Disable a rule',
  "# that conflicts with this repo's standards here, with a comment, for example:",
  '# dotnet_diagnostic.CA2007.severity = none  # this repo does not use ConfigureAwait',
];

const TYPESCRIPT = ['', '[*.{ts,tsx,js,jsx,mjs,cjs}]', 'indent_size = 2'];

/**
 * The shared .editorconfig for a repo's stacks.
 * @param {import('./detect.mjs').Stacks} stacks
 */
export function sharedEditorconfig(stacks) {
  const lines = [...HEAD, ...(stacks.dotnet ? DOTNET : []), ...(stacks.typescript ? TYPESCRIPT : [])];
  return lines.map((line) => `${line}\n`).join('');
}

/**
 * The settings of an .editorconfig: section -> key -> value, keys and values lower-cased as
 * EditorConfig compares them. The preamble before any section is the section ''.
 * @param {string} text @returns {Map<string, Map<string, string>>}
 */
function settings(text) {
  /** @type {Map<string, Map<string, string>>} */
  const sections = new Map([['', new Map()]]);
  let current = /** @type {Map<string, string>} */ (sections.get(''));
  for (const raw of linesOf(text)) {
    const line = raw.trim();
    const header = /^\[(.*)\]$/.exec(line);
    if (header) {
      current = sections.get(header[1]) ?? /** @type {Map<string, string>} */ (new Map());
      sections.set(header[1], current);
    }
    const pair = /^([^#;=][^=]*?)\s*=\s*(.*)$/.exec(line);
    if (!header && pair) current.set(pair[1].toLowerCase(), pair[2].toLowerCase());
  }
  return sections;
}

/**
 * Where an existing .editorconfig differs from the shared one, one line per setting.
 * @param {string} existing @param {string} shared
 */
function differences(existing, shared) {
  const theirs = settings(existing);
  /** @type {string[]} */
  const out = [];
  for (const [section, keys] of settings(shared)) {
    for (const [key, value] of keys) {
      const label = section ? `[${section}] ${key}` : key;
      const their = theirs.get(section)?.get(key);
      if (their === undefined) out.push(`${label}: missing (shared: ${value})`);
      else if (their !== value) out.push(`${label}: ${their} (shared: ${value})`);
    }
  }
  return out;
}

/**
 * The .editorconfig init proposes: the shared one when the repo has none; otherwise no change,
 * and a note for each setting where the repo's differs.
 * @param {string} repoRoot @param {import('./detect.mjs').Stacks} stacks
 * @returns {{ change?: import('./text-file.mjs').FileChange, notes: string[] }}
 */
export function editorconfigPlan(repoRoot, stacks) {
  const shared = sharedEditorconfig(stacks);
  const before = readText(repoRoot, '.editorconfig');
  if (before === null) return { change: { path: '.editorconfig', before, after: shared, why: 'the shared .editorconfig' }, notes: [] };
  return { notes: differences(before, shared).map((d) => `.editorconfig is kept; it differs from the shared one at ${d}`) };
}
