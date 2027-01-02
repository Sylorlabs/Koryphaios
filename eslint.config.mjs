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
      'skills-v1/**',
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

  // ─── AGENTS.md mechanical invariants (enforced, not just prose) ───────────
  {
    // Backend: OS checks go through runtime/platform.ts, background timers go
    // through runtime/lanes.ts, and no non-route module may import the route
    // layer (that edge was the one shortcut that closed the 171-file cycle).
    files: ['backend/src/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'platform',
          message: 'Read the OS through backend/src/runtime/platform.ts.',
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'setInterval',
          message:
            'Run periodic work through laneInterval() in backend/src/runtime/lanes.ts (see AGENTS.md fault isolation).',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/routes/**'],
              message:
                'Non-route modules must not import backend/src/routes/**; move shared code into services/ or runtime/.',
            },
          ],
        },
      ],
    },
  },
  {
    // Documented platform exceptions: platform.ts is the one OS module, and
    // eval/ is script-only tooling with standalone fixtures. Individual raw
    // intervals carry `eslint-disable-next-line no-restricted-globals` with a
    // reason next to the call, so a new interval in the same file still fails.
    files: ['backend/src/runtime/platform.ts', 'backend/src/eval/**'],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    files: ['**/*.test.ts', '**/__tests__/**'],
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-globals': 'off',
    },
  },
  {
    // Routes are request paths: synchronous fs calls block the one event loop
    // that also serves WebSockets, SQLite and every agent turn (AGENTS.md
    // event-loop budget). Use node:fs/promises here.
    files: ['backend/src/routes/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:fs',
              message: 'Use node:fs/promises in request paths (AGENTS.md event-loop budget).',
            },
            {
              name: 'fs',
              message: 'Use node:fs/promises in request paths (AGENTS.md event-loop budget).',
            },
          ],
        },
      ],
    },
  },
  {
    // The two composition roots and tests may import routes.
    files: [
      'backend/src/server.ts',
      'backend/src/bootstrap.ts',
      '**/*.test.ts',
      '**/__tests__/**',
    ],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    // Frontend: utils/platform.ts is the only module allowed to sniff the OS.
    files: ['frontend/src/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'navigator', property: 'platform', message: 'Use $lib/utils/platform.ts.' },
        { object: 'navigator', property: 'userAgent', message: 'Use $lib/utils/platform.ts.' },
        {
          object: 'navigator',
          property: 'userAgentData',
          message: 'Use $lib/utils/platform.ts.',
        },
      ],
    },
  },
  {
    files: ['frontend/src/lib/utils/platform.ts', 'frontend/**/*.test.ts', 'frontend/**/*.spec.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
];
