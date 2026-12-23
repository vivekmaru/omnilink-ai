import tseslint from 'typescript-eslint';

// Only the mistakes TypeScript misses here. A forgotten `await` on a storage
// call loses errors, and in `if (!token)` it would let everyone in, because a
// pending promise counts as true.
export default tseslint.config({
  files: ['server.ts', 'server/**/*.ts', 'scripts/**/*.ts'],
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
  },
  plugins: { '@typescript-eslint': tseslint.plugin },
  rules: {
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
  },
});
