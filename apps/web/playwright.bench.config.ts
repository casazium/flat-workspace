import { defineConfig } from "@playwright/test";
import config from "./playwright.config.ts";

/**
 * The 10,000-row timings on the real stack (M2 PR 14d): the same stack as the end-to-end tests, one run at a time, so
 * runs don't compete for the machine. Not run in CI. `pnpm --filter @workspace/web bench:rows`; BENCH_RUNS sets the
 * runs per configuration (default 6, the first not counted).
 */
export default defineConfig({
  ...config,
  testDir: "bench",
  testMatch: "*.bench.ts",
  workers: 1,
  timeout: 30 * 60_000,
  // A button that has moved fails in a minute, rather than waiting out the whole run.
  use: { ...config.use, trace: "off", actionTimeout: 60_000 },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "chromium-4x", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
