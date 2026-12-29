import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { ESLINT_FORBIDDEN_WEB_PATTERNS } from './scripts/lib/forbidden-imports.ts';

const restrictedWebImportRule = [
  'error',
  {
    patterns: [...ESLINT_FORBIDDEN_WEB_PATTERNS],
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '.scratch/**',
      'data/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'no-restricted-imports': restrictedWebImportRule,
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.type="Identifier"][callee.name=/^set(?!Timeout$|Interval$|Immediate$)[A-Z]/] > :matches(ArrowFunctionExpression, FunctionExpression).arguments CallExpression[callee.type="Identifier"][callee.name=/^set(?!Timeout$|Interval$|Immediate$)[A-Z]/]',
          message:
            'Do not call another React setState inside a state updater callback; updaters must be pure.',
        },
      ],
    },
  },
  {
    files: ['packages/shared/src/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedWebImportRule,
    },
  },
  {
    files: ['apps/server/src/http/*-router.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'TSAsExpression > TSAsExpression[typeAnnotation.type="TSUnknownKeyword"]',
          message:
            'Validate HTTP payloads explicitly instead of double-casting with "as unknown as".',
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
    },
  },
);
