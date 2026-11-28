import { fileURLToPath } from 'node:url';

import { defineConfig } from '@playwright/test';

const output = fileURLToPath(
  new URL('../../../agentops/build/runs/PH-R07/work/D131/PKG16-validation/', import.meta.url),
);

// No dotenv, webServer, baseURL, external transport, or shared output directories.
export default defineConfig({
  testDir: '.',
  testMatch: 'activation-console-preparation-joined.test.ts',
  outputDir: `${output}browser-results`,
  reporter: [['list']],
  workers: 1,
  retries: 0,
  timeout: 30_000,
  use: {
    browserName: 'chromium',
    serviceWorkers: 'block',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
