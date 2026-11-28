import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.db.test.ts'],
    setupFiles: ['src/voice-prepared.db.setup.ts'],
  },
});
