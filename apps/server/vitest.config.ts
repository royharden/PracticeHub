import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// Same alias rule as apps/web/vite.config.ts, so tests load one copy of each workspace package,
// as the bundle does. Resolving the packages through dist would give two copies of each class.
export default defineConfig({
  envDir: false,
  resolve: {
    alias: [
      {
        find: '@practicehub/platform',
        replacement: fileURLToPath(
          new URL('../../packages/platform/src/index.ts', import.meta.url),
        ),
      },
      {
        find: '@practicehub/contracts',
        replacement: fileURLToPath(
          new URL('../../packages/contracts/src/index.ts', import.meta.url),
        ),
      },
      {
        find: /^@practicehub\/([a-z-]+)$/,
        replacement: fileURLToPath(new URL('../../modules/', import.meta.url)) + '$1/src/index.ts',
      },
    ],
  },
  // Database suites need a prepared database: `test:db` (vitest.db.config.ts) runs them.
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/*.db.test.ts', 'dist/**', 'node_modules/**'],
  },
});
