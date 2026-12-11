import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

// CI runs the repo's one check command on Linux and Windows: the owner develops on Windows, and
// public users also run Linux. macOS is out of the matrix for now: its jobs get no runner.

const WORKFLOW = readFileSync(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8');

test('the check workflow runs npm run check on Linux and Windows, and one failing OS does not cancel the others', () => {
  const body = WORKFLOW.replace(/^(#.*\n)+/, '');
  expect(body.slice(body.indexOf('jobs:\n'))).toBe(
    [
      'jobs:',
      '  check:',
      '    strategy:',
      '      fail-fast: false',
      '      matrix:',
      '        os: [ubuntu-latest, windows-latest]',
      '    runs-on: ${{ matrix.os }}',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: actions/setup-node@v4',
      '        with:',
      '          node-version: 24',
      '          cache: npm',
      '      - run: npm ci',
      '      - run: npm run check',
      '',
    ].join('\n'),
  );
});
