// ESLint flat config for Koryphaios.
//
// Migrated from the legacy .eslintrc.js: ESLint 10 removed the eslintrc
// config system, so this flat config is the only one actually loaded.
// Rule intent is carried over from the legacy file, restricted to the
// rules that map to the AGENTS.md engineering contract:
//
//   - No `any` type escapes in product code: fix the type instead of
//     widening it.
//   - No empty blocks (`catch {}`). A catch must log, rethrow, or say in a
//     comment why it cannot fail; silent swallowing hides real failures.
//   - No `@ts-ignore`; use `@ts-expect-error` with a description of why the
//     type system cannot express the constraint.
//
// Everything else in the legacy file (ecmaVersion, sourceType, etc.) is
// parser configuration and is preserved below.

import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      'node_modules/**',
      '**/node_modules/**',
      '**/build/**',
      '**/dist/**',
      '**/.svelte-kit/**',
      '**/.kory-tmp/**',
      '**/__agent__/**',
      'outputs/**',
      'artifacts/**',
      'coverage/**',
      'skills-v5/**',
      // Local agent state and skill eval fixtures contain vendored
      // third-party trees (including their own eslint.config.js files).
      '.koryphaios/**',
      '**/.koryphaios/**',
      '.trees/**',
      '.tools/**',
      '.omnirush/**',
      '.opencode/**',
      '.claude/**',
      '.freebuff/**',
      '.perch/**',
      '.tmp-*/**',
      '**/*.d.ts',
      // Generated root daemon bundles (gitignored build output, see .gitignore).
      'daemon-*.js',
      // Rust build tree, including any JS it stages.
      '**/src-tauri/target/**',
      // This config contains the rule names as strings, which the rules
      // themselves would otherwise flag.
      'eslint.config.mjs',
      // The retired legacy config has `@ts-ignore` in a comment and is
      // superseded by this file; it is kept as reference only.
      '.eslintrc.js',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.mjs', '**/*.cjs'],
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tseslint.parser,
    },
    rules: {
      // No silent error swallowing.
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-useless-catch': 'error',

      // No type safety escapes.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-expect-error': 'allow-with-description',
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 10,
        },
      ],
    },
  },
  {
    // Test files: fixtures often need `any`; keep the other rules strict.
    files: ['**/*.test.ts', '**/*.spec.ts', '**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
