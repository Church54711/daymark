import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.js',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  outputDir: path.join(root, 'artifacts', 'qa', 'run'),
  reporter: 'list',
  use: {
    browserName: 'chromium',
    channel: process.platform === 'win32' ? 'msedge' : 'chromium',
    viewport: { width: 1440, height: 960 },
    locale: 'en-US',
    actionTimeout: 8_000,
    timezoneId: 'America/Chicago',
    colorScheme: 'light',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure'
  }
});
