export default {
  testDir: './tests/e2e',
  timeout: 30_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: process.env.KRUG_BASE_URL || 'http://127.0.0.1:3000',
    trace: 'on-first-retry',
    headless: true,
  },
  webServer: {
    command: 'npx tsx server.ts',
    url: 'http://127.0.0.1:3000/health',
    reuseExistingServer: true,
    timeout: 20_000,
  },
};
