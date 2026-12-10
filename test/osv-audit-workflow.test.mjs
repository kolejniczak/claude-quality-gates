import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { PINNED } from '../runner/pins.mjs';

// The scheduled OSV audit (.github/workflows/osv-audit.yml) and the reference's recipe for target
// repos install osv-scanner themselves: their pin must not drift from the one the runner checks,
// and the recipe must not drift from the workflow this repo runs.

const WORKFLOW = readFileSync(new URL('../.github/workflows/osv-audit.yml', import.meta.url), 'utf8');
const REFERENCE = readFileSync(new URL('../docs/reference.md', import.meta.url), 'utf8');
const RUN = 'node runner/cli.mjs --mode manual --whole --only osv-scanner --require osv-scanner';

/** The values of every `<key>: <value>` line in `text`. @param {string} text @param {string} key */
const valuesOf = (text, key) => [...text.matchAll(new RegExp(`^\\s*${key}: (\\S+)$`, 'gm'))].map((m) => m[1]);

/** The reference's recipe: its one yaml block. */
const recipe = () => {
  const blocks = [...REFERENCE.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
  expect(blocks).toHaveLength(1);
  return blocks[0];
};

/** The workflow without its header comment. */
const workflowBody = () => WORKFLOW.replace(/^(#.*\n)+/, '');

describe('the scheduled OSV audit', () => {
  test('installs the osv-scanner version the runner pins, with one checksum, in the workflow and in the recipe', () => {
    expect(valuesOf(WORKFLOW, 'OSV_SCANNER_VERSION')).toEqual([PINNED['osv-scanner'].version]);
    expect(valuesOf(recipe(), 'OSV_SCANNER_VERSION')).toEqual([PINNED['osv-scanner'].version]);
    expect(valuesOf(recipe(), 'OSV_SCANNER_SHA256')).toEqual(valuesOf(WORKFLOW, 'OSV_SCANNER_SHA256'));
  });

  test('the workflow runs the whole-repo check weekly and on demand, and requires it to run', () => {
    const lines = workflowBody().split('\n');
    expect(lines.slice(0, 6)).toEqual(['name: osv-audit', '', 'on:', '  schedule:', "    - cron: '17 6 * * 1'", '  workflow_dispatch:']);
    expect(lines.slice(-3)).toEqual(['      - name: Whole-repo OSV audit', `        run: ${RUN}`, '']);
  });

  test('the recipe is the workflow, but for the plugin release it clones and runs from outside the checkout', () => {
    const fromRelease = workflowBody()
      .replace('env:\n', 'env:\n  QUALITY_GATES_REF: v0.2.0\n')
      .replace(
        `        run: ${RUN}\n`,
        `        run: ${RUN.replace('node runner/cli.mjs', 'node "$RUNNER_TEMP/quality-gates/runner/cli.mjs"')}\n`,
      )
      .replace(
        '      - name: Whole-repo OSV audit\n',
        '      - name: Get the quality-gates runner\n' +
          '        run: git clone --depth 1 --branch "$QUALITY_GATES_REF" https://github.com/kolejniczak/claude-quality-gates "$RUNNER_TEMP/quality-gates"\n' +
          '      - name: Whole-repo OSV audit\n',
      );
    expect(recipe()).toBe(fromRelease);
  });
});
