import { defineConfig } from 'vitest/config';

import base from './vitest.config.js';

// Database suite: needs a prepared (migrated and seeded) loopback database, named by
// PRACTICEHUB_DB_HOST and PRACTICEHUB_DB_PORT. Same aliases as the unit run; the test lists
// are written out here, because merging the two configs would join them. Files that commit a
// capability transition (`*-activated.db.test.ts`) run only on a throwaway database:
// vitest.db-throwaway.config.ts.
export default defineConfig({
  envDir: false,
  ...(base.resolve ? { resolve: base.resolve } : {}),
  test: {
    include: ['src/**/*.db.test.ts'],
    exclude: ['src/**/*-activated.db.test.ts', 'dist/**', 'node_modules/**'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
