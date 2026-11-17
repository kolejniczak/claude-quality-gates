// Only for tools/ts-crap-fixture.mjs, which regenerates coverage-final.oxc.json from this fixture.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  // Vite 8 transforms with oxc, which defaults to React's automatic runtime and ignores the
  // fixture's `@jsx h` pragma; the fixture has no React, so ask for classic JSX with `h`.
  oxc: { jsx: { runtime: 'classic', pragma: 'h' } },
  test: { include: ['fixture.spec.ts'] },
});
