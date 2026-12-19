import { defineConfig } from "@playwright/test";

/**
 * Electron E2E: launch the packaged-style app from the built out/ tree.
 * No webServer — each spec launches Electron via _electron.launch.
 */

/** The specs that send a real prompt. A model has to answer it, so they run only where the
 *  agent home holds credentials for one, and skip themselves, saying why, where it has none. */
const LIVE_SPECS = /[\\/](prompt|tool-call|fork)\.spec\.ts$/;

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/setup.ts",
  timeout: 120_000,
  workers: 1,
  retries: 0,
  // The second reporter prints a skipped test's reason, which the list reporter leaves out.
  reporter: [["list"], ["./tests/e2e/skip-reasons-reporter.ts"]],
  // One spec file belongs to exactly one project, so a plain `playwright test` runs each once.
  // Each project can also be run on its own (`--project=e2e`, `--project=e2e-live`).
  projects: [
    // Needs no credentials: a fresh clone and CI can run it.
    { name: "e2e", testIgnore: LIVE_SPECS },
    { name: "e2e-live", testMatch: LIVE_SPECS },
  ],
  use: {
    // consumed by the launcher helper
    baseURL: "http://127.0.0.1:0",
  },
  outputDir: "./tests/.artifacts",
});
