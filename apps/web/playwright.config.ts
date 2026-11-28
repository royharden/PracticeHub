import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  // One mapping for every imported file: workspace packages resolve to source, as in vite.config.ts.
  tsconfig: './e2e/tsconfig.json',
  timeout: 120_000,
  testMatch: ['**/*.spec.ts', '**/*.test.ts', '**/*.test.mjs'],
  fullyParallel: false,
  forbidOnly: Boolean(process.env['CI']),
  retries: process.env['CI'] ? 1 : 0,
  workers: 1,
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  outputDir: 'test-results',
  use: {
    baseURL: 'https://wp035.invalid',
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
