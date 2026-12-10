import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { PINNED } from '../runner/pins.mjs';

// The scheduled OSV audit (.github/workflows/osv-audit.yml) and the README's recipe for target
// repos install osv-scanner themselves: their pin must not drift from the one the runner checks.

const WORKFLOW = readFileSync(new URL('../.github/workflows/osv-audit.yml', import.meta.url), 'utf8');
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const RUN = 'node runner/cli.mjs --mode manual --whole --only osv-scanner --require osv-scanner';

/** The values of every `<key>: <value>` line in `text`. @param {string} text @param {string} key */
const valuesOf = (text, key) => [...text.matchAll(new RegExp(`^\\s*${key}: (\\S+)$`, 'gm'))].map((m) => m[1]);

describe('the scheduled OSV audit', () => {
  test('the workflow and the README recipe install the osv-scanner version the runner pins, with one checksum', () => {
    expect(valuesOf(WORKFLOW, 'OSV_SCANNER_VERSION')).toEqual([PINNED['osv-scanner'].version]);
    expect(valuesOf(README, 'OSV_SCANNER_VERSION')).toEqual([PINNED['osv-scanner'].version]);
    expect(valuesOf(README, 'OSV_SCANNER_SHA256')).toEqual(valuesOf(WORKFLOW, 'OSV_SCANNER_SHA256'));
  });

  test('the workflow runs the whole-repo check weekly and on demand, and requires it to run', () => {
    expect(WORKFLOW).toContain(`        run: ${RUN}\n`);
    expect(WORKFLOW).toContain("on:\n  schedule:\n    - cron: '17 6 * * 1'\n  workflow_dispatch:\n");
  });
});
