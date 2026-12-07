import tseslint from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['src/**/*.ts'],
  })),
  {
    files: ['src/controller/**/*.ts', 'src/util/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['**/persistence/**', 'typeorm', 'mysql2', 'redis', '@nestjs/typeorm'],
      }],
    },
  },
  {
    files: [
      'src/service/**/*.ts',
      'src/persistence/**/*.ts',
      'src/config/**/*.ts',
      'src/util/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['**/controller/**'],
      }],
    },
  },
  {
    files: ['src/util/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          '**/controller/**', '**/service/**', '**/persistence/**', '**/config/**',
          '@nestjs/*', 'typeorm', 'mysql2', 'redis',
        ],
      }],
    },
  },
];
