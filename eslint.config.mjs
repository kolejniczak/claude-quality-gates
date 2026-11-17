// The engine's own ESLint config: the quality-gates TypeScript recipe (typescript-eslint
// recommendedTypeChecked) over the JSDoc-typed runner and tools, which jsconfig.json types. The
// tests are not in jsconfig.json, so they get the untyped recommended rules.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules', 'coverage', '.metrics', 'test/fixtures'] },
  {
    files: ['runner/**/*.mjs', 'tools/**/*.mjs'],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      ecmaVersion: 2024,
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    files: ['test/**/*.mjs', '*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: 2024, globals: globals.node },
  },
);
