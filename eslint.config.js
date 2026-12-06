// ESLint flat config (ESLint 10).
//
// Migrated from .eslintrc.json when the npm-deps group bumped ESLint 8 -> 10,
// which removed eslintrc support, the `--rulesdir` flag and the `--ext` flag.
// Behaviour is preserved 1:1:
//   - `eslint:recommended`                     -> js.configs.recommended
//   - `plugin:@typescript-eslint/recommended`  -> tseslint flat/recommended
//     (this entry also wires up @typescript-eslint/parser and registers the
//      @typescript-eslint plugin, so no separate parser block is needed)
//   - the local `eslint-rules/` rule, previously loaded via --rulesdir, is now
//     registered as the `local` plugin below
//   - lint scope stays `src` TypeScript only (the old script was
//     `eslint src --ext ts`); tests and generated output are ignored
//   - the src/types.ts carve-out from the old `overrides` block is preserved

'use strict';

const js = require('@eslint/js');
const tseslint = require('@typescript-eslint/eslint-plugin');
const noShadowCanonicalTypes = require('./eslint-rules/no-shadow-canonical-types.js');

/** Local rules formerly loaded with `--rulesdir eslint-rules`. */
const localPlugin = {
  rules: {
    'no-shadow-canonical-types': noShadowCanonicalTypes,
  },
};

module.exports = [
  // Global ignores (replaces the old `ignorePatterns`). A config object with
  // only `ignores` applies the patterns globally.
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'site/**',
      'python/**',
      'test/**',
      'out/**',
      '**/*.test.ts',
    ],
  },

  // Only src/ TypeScript is linted, matching `eslint src --ext ts`.
  {
    files: ['src/**/*.ts'],
    plugins: {
      local: localPlugin,
    },
  },

  // eslint:recommended, scoped to the linted files.
  {
    files: ['src/**/*.ts'],
    ...js.configs.recommended,
  },

  // plugin:@typescript-eslint/recommended (parser + plugin + rules), scoped.
  ...tseslint.configs['flat/recommended'].map((config) => ({
    files: ['src/**/*.ts'],
    ...config,
  })),

  // Project rules (from .eslintrc.json `rules`).
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/^\\.runforge(\\/|$)/]',
          message:
            "Literal '.runforge/...' duplicates a canonical path. RunForge writes under '.ml/' (use WORKSPACE_PATHS.ML_ROOT from src/types.ts). CONTRACTS.md Rule 2 — root cause of F-COORD-008.",
        },
        {
          selector: 'Literal[value=/^\\.ml\\/outputs\\/index/]',
          message:
            "Literal '.ml/outputs/index...' duplicates WORKSPACE_PATHS.INDEX_FILE in src/types.ts. Import the constant. CONTRACTS.md Rule 2.",
        },
        {
          selector: 'TemplateElement[value.cooked=/^\\.runforge(\\/|$)/]',
          message:
            "Template literal starting with '.runforge/' duplicates a canonical path. Use WORKSPACE_PATHS.ML_ROOT from src/types.ts. CONTRACTS.md Rule 2 — root cause of F-COORD-008.",
        },
      ],
      'local/no-shadow-canonical-types': 'error',
    },
  },

  // src/types.ts is the canonical module: it is allowed to declare the
  // canonical types and the duplicate-path literals (from `overrides`).
  {
    files: ['src/types.ts'],
    rules: {
      'no-restricted-syntax': 'off',
      'local/no-shadow-canonical-types': 'off',
    },
  },
];
