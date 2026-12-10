import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.test.mjs'], setupFiles: ['test/support/isolate-git-env.mjs', 'test/support/real-tmpdir.mjs'], testTimeout: 30000 },
});
