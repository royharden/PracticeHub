import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/*.db.test.ts', 'dist/**', 'node_modules/**'],
  },
});
