import { defineConfig } from 'vitest/config';

import base from './vitest.config.js';

// Clone the idle seeded database once per suite. Each clone is discarded after the run.
export default defineConfig({
  envDir: false,
  ...(base.resolve ? { resolve: base.resolve } : {}),
  test: {
    include: ['src/**/*-activated.db.test.ts'],
    globalSetup: ['./test-support/staff-journey/throwaway-setup.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
