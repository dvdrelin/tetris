import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.test.ts',
  timeout: 30000,
  use: {
    headless: true,
    screenshot: 'only-on-failure',
    video: 'retry-with-video',
  },
  retries: 0,
  workers: 1,
  // The suite talks to http://localhost:3001 (frontend) and http://localhost:3000 (backend).
  // They are started automatically; an already running dev server is reused.
  webServer: [
    {
      // MP E2E needs a comfortable countdown window (multi-context Playwright steps are slow);
      // the room server reads MP_START_DELAY_MS from the environment (mpConfig). MP_READY_CHECK_TIMEOUT_MS
      // is shortened so the block-E «Старт в любом случае» window opens within the test timeout.
      command: 'set MP_START_DELAY_MS=6000&& set MP_CHAT_COOLDOWN_MS=200&& set MP_READY_CHECK_TIMEOUT_MS=1500&& npm run dev:backend',
      port: 3000,
      reuseExistingServer: true,
      timeout: 120000,
    },
    {
      command: 'npm run dev:frontend',
      port: 3001,
      reuseExistingServer: true,
      timeout: 120000,
    },
  ],
  projects: [
    { name: 'frontend', testMatch: /.*\.test\.ts$/ }
  ],
});
