import { defineConfig, devices } from '@playwright/test';

/**
 * Sync convergence suite: real browsers against the Firestore/Auth emulator
 * booted by `test/emulator/globalSetup.ts`. The dev server runs with sync ON
 * and pointed at the emulator (process env beats `.env` in Vite, so a local
 * `.env` with the real project cannot leak in), and one worker keeps the
 * shared emulator tidy. Ports match the fixed host ports in globalSetup.
 */
export default defineConfig({
  testDir: './test/emulator',
  testMatch: '**/*.emulator.test.ts',
  globalSetup: './test/emulator/globalSetup.ts',
  fullyParallel: false,
  workers: 1,
  webServer: {
    command: 'npm run dev:host',
    env: {
      // Sync stays OFF: no scheduler, no spontaneous cycles — every cycle in
      // these tests is forced through `window.getSyncService().syncNow()`.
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
    // Must be OUR server (it carries the emulator env): never reuse a stray one.
    reuseExistingServer: false,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
