import { defineConfig, devices } from '@playwright/test';
import {
  E2E_BACKEND_PORT as backendPort,
  E2E_BACKEND_URL as backendUrl,
  E2E_FRONTEND_ORIGIN,
  E2E_FRONTEND_PORT as frontendPort,
} from './e2e/helpers/urls';

const frontendOrigins = [E2E_FRONTEND_ORIGIN, `http://localhost:${frontendPort}`].join(',');

// Playwright's Desktop Chrome preset hard-codes a Windows user agent. Using it
// makes the app format and handle shortcuts for Windows while the host keyboard
// still sends macOS chords on a macOS runner, so platform shortcut specs can
// never agree with the page. Keep the viewport/device settings but use the
// browser's real host user agent.
const { userAgent: _windowsUserAgent, ...hostPlatformChrome } = devices['Desktop Chrome'];
const dataDirectory = `/tmp/koryphaios-playwright-${process.pid}`;
const testKmsPassphrase = 'koryphaios-e2e-isolated-local-kms-v1';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  // These tests share a single-user backend (workspace selection, archive
  // operations and settings). Parallel browsers are not isolated users.
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: E2E_FRONTEND_ORIGIN,
    trace: 'retain-on-failure',
    ...hostPlatformChrome,
  },
  webServer: [
    {
      // The startup sentinel intentionally calls the backend directly, so the
      // isolated browser origin must be admitted explicitly. The synthetic
      // passphrase protects this run's disposable local KMS without weakening
      // the production fail-closed default.
      // Run the backend without `bun --watch` so test-time DB writes from a
      // side-channel node:sqlite connection never trigger an unrelated
      // restart that would race the page's first HTTP request.
      command: `NODE_ENV=development KORYPHAIOS_PORT=${backendPort} KORYPHAIOS_DATA_DIR=${dataDirectory} CORS_ORIGINS=${frontendOrigins} KORYPHAIOS_KMS_PASSPHRASE=${testKmsPassphrase} KORY_DISABLE_CLI_AUTODETECT=1 bun run --cwd backend src/server.ts`,
      url: `${backendUrl}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `KORYPHAIOS_E2E_DEV=1 KORYPHAIOS_PORT=${backendPort} bun run --cwd frontend dev --host 127.0.0.1 --port ${frontendPort}`,
      url: E2E_FRONTEND_ORIGIN,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
