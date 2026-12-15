import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 180000,
  expect: { timeout: 30000 },
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4173/lab/', headless: true, trace: 'retain-on-failure' },
  webServer: {
    command: 'python3 -m http.server 4173 --bind 127.0.0.1 --directory ../build/site',
    url: 'http://127.0.0.1:4173/lab/',
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
