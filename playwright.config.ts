import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// require('dotenv').config();

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './test/integration',
  /* Boots the Firebase emulator container the whole suite runs against. */
  globalSetup: './test/emulator/globalSetup.ts',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: 'html',
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    // baseURL: 'http://127.0.0.1:3000',

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },

    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },

    // {
    //   name: 'webkit',
    //   use: { ...devices['Desktop Safari'] },
    // },

    /* Test against mobile viewports. */
    // {
    //   name: 'Mobile Chrome',
    //   use: { ...devices['Pixel 5'] },
    // },
    // {
    //   name: 'Mobile Safari',
    //   use: { ...devices['iPhone 12'] },
    // },

    /* Test against branded browsers. */
    // {
    //   name: 'Microsoft Edge',
    //   use: { ...devices['Desktop Edge'], channel: 'msedge' },
    // },
    // {
    //   name: 'Google Chrome',
    //   use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    // },
  ],

  /* Dev server for the whole suite, pointed at the emulator booted by
   * globalSetup: the tests exercise the real Firebase adapters without
   * touching the real project (and without any Firebase secrets). Process
   * env beats `.env` in Vite, so a local `.env` cannot leak into the run.
   * Sync stays OFF: no scheduler, no spontaneous cycles — sync tests force
   * every cycle through `window.getSyncService().syncNow()`. */
  webServer: {
    command: 'npm run dev:host',
    env: {
      VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:16099',
      VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:16080',
      VITE_FIREBASE_PROJECT_ID: 'demo-raxa',
      VITE_FIREBASE_API_KEY: 'emulator-not-a-key',
      VITE_FIREBASE_AUTH_DOMAIN: '127.0.0.1:16099',
      VITE_FIREBASE_STORAGE_BUCKET: 'demo-raxa.appspot.com',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '000000000000',
      VITE_FIREBASE_APP_ID: '1:000000000000:web:emulator',
    },
    url: 'http://127.0.0.1:5173',
    /* Must be OUR server (it carries the emulator env): never reuse a
     * stray one, and it must own the port (start with :5173 free). */
    reuseExistingServer: false,
  },
});
