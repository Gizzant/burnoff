import js from '@eslint/js';

const NODE_GLOBALS = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  atob: 'readonly',
  Blob: 'readonly',
  btoa: 'readonly',
  Buffer: 'readonly',
  clearImmediate: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  fetch: 'readonly',
  File: 'readonly',
  FormData: 'readonly',
  globalThis: 'readonly',
  Headers: 'readonly',
  Intl: 'readonly',
  MessageChannel: 'readonly',
  MessagePort: 'readonly',
  performance: 'readonly',
  process: 'readonly',
  queueMicrotask: 'readonly',
  ReadableStream: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  TransformStream: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  WritableStream: 'readonly'
};

export default [
  {
    ignores: ['node_modules/**', 'packages/burnoff-ide/**', 'archive/**', 'test/fixtures/**']
  },
  {
    files: [
      'src/**/*.mjs',
      'bin/**/*.mjs',
      'hooks/**/*.mjs',
      'scripts/**/*.mjs',
      'test/**/*.mjs',
      'packages/burnoff-usage-fetch/**/*.mjs'
    ],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: NODE_GLOBALS
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'max-lines-per-function': ['warn', { max: 100, skipBlankLines: true, skipComments: true }],
      'max-lines': ['warn', { max: 800, skipBlankLines: true, skipComments: true }],
      complexity: ['warn', 25]
    }
  },
  {
    files: [
      'src/**/*.mjs',
      'bin/**/*.mjs',
      'hooks/**/*.mjs',
      'scripts/**/*.mjs',
      'packages/burnoff-usage-fetch/src/**/*.mjs',
      'packages/burnoff-usage-fetch/bin/**/*.mjs'
    ],
    rules: {
      'max-lines-per-function': ['error', { max: 150, skipBlankLines: true, skipComments: true }]
    }
  },
  {
    files: ['src/config/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/storage/**',
                '../storage/*',
                '../../storage/*',
                '**/guards/**',
                '../guards/*',
                '../../guards/*',
                '**/ipc/**',
                '../ipc/*',
                '../../ipc/*',
                '**/cli/**',
                '../cli/*',
                '../../cli/*',
                '**/ci/**',
                '../ci/*',
                '../../ci/*',
                '**/hooks/**',
                '../hooks/*',
                '../../hooks/*',
                '**/bin/**',
                '../bin/*',
                '../../bin/*'
              ],
              message:
                'Layer violation: src/config may only import within src/config, src/types.mjs, or Node built-ins.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/storage/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/guards/**',
                '../guards/*',
                '../../guards/*',
                '**/ipc/**',
                '../ipc/*',
                '../../ipc/*',
                '**/cli/**',
                '../cli/*',
                '../../cli/*',
                '**/ci/**',
                '../ci/*',
                '../../ci/*',
                '**/hooks/**',
                '../hooks/*',
                '../../hooks/*',
                '**/bin/**',
                '../bin/*',
                '../../bin/*'
              ],
              message:
                'Layer violation: src/storage may only import within src/storage, src/config, src/types.mjs, or Node built-ins.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/guards/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/cli/**',
                '../cli/*',
                '../../cli/*',
                '**/ci/**',
                '../ci/*',
                '../../ci/*',
                '**/ipc/**',
                '../ipc/*',
                '../../ipc/*',
                '**/hooks/**',
                '../hooks/*',
                '../../hooks/*',
                '../../../hooks/*',
                '**/bin/**',
                '../bin/*',
                '../../bin/*'
              ],
              message: 'Layer violation: src/guards cannot import from cli, ci, ipc, hooks, or bin.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/clients/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/storage/**',
                '../storage/*',
                '../../storage/*',
                '**/guards/**',
                '../guards/*',
                '../../guards/*',
                '**/ipc/**',
                '../ipc/*',
                '../../ipc/*',
                '**/cli/**',
                '../cli/*',
                '../../cli/*',
                '**/ci/**',
                '../ci/*',
                '../../ci/*',
                '**/hooks/**',
                '../hooks/*',
                '../../hooks/*',
                '**/bin/**',
                '../bin/*',
                '../../bin/*'
              ],
              message:
                'Layer violation: src/clients may only import within src/clients, src/config, src/types.mjs, or Node built-ins.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/cli/**/*.mjs', 'src/ci/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/bin/**', '../bin/*', '../../bin/*', '../../../bin/*'],
              message: 'Layer violation: src/cli and src/ci cannot import from bin/.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/ipc/**/*.mjs'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/bin/**',
                '../bin/*',
                '../../bin/*',
                '**/ci/**',
                '../ci/*',
                '../../ci/*',
                '**/cli/**',
                '../cli/*',
                '../../cli/*'
              ],
              message: 'Layer violation: src/ipc cannot import from bin/, src/ci/, or src/cli/.'
            }
          ]
        }
      ]
    }
  }
];
