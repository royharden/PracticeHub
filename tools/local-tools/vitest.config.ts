import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.db.test.ts'],
    maxWorkers: 1,
    // A timed-out test leaves its command holding the single observer owner, which
    // then fails later tests. The 5s default is within reach of the recovery probe.
    testTimeout: 30000,
  },
});
