// Only for tools/ts-crap-fixture.mjs, which regenerates coverage-final.json from this fixture.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  test: { include: ['fixture.spec.ts'] },
});
