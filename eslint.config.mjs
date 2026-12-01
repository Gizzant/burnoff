export default [
  {
    ignores: [
      'node_modules/**',
      'packages/burnoff-ide/node_modules/**',
      'packages/burnoff-ide/dist/**',
      'burnoff_eval/**'
    ]
  },
  {
    files: ['src/**/*.mjs', 'bin/**/*.mjs', 'hooks/**/*.mjs', 'scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module'
    },
    rules: {
      'no-empty': 'warn',
      'max-lines-per-function': ['warn', { max: 100, skipBlankLines: true, skipComments: true }]
    }
  }
];
