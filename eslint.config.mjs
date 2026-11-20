// The engine's own ESLint config: the quality-gates TypeScript recipe (typescript-eslint
// recommendedTypeChecked) over every JSDoc-typed file jsconfig.json types: the runner, the tools,
// the tests and these root configs.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['node_modules', 'coverage', '.metrics', '.scratch', '.claude', 'test/fixtures'] },
  {
    files: ['**/*.mjs'],
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      ecmaVersion: 2024,
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
);
