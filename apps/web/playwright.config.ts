import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests (M1 plan, step 10): the built web app with apps/sync, apps/server and Postgres behind it, in
 * Chromium and WebKit. Needs Postgres at E2E_BASE_DATABASE_URL (default: the development container on :54329).
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  workers: 2,
  // Traces are kept for failed tests only; CI uploads them (.github/workflows/ci.yml).
  use: { baseURL: "http://localhost:4321", trace: "retain-on-failure" },
  // SIGTERM rather than Playwright's default SIGKILL, so the stack stops its PowerSync container on the way out.
  webServer: { command: "pnpm exec vite build && node e2e/stack.ts", url: "http://localhost:4321/pricing", reuseExistingServer: false, timeout: 180_000, gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 } },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    // Linux WebKit, which CI runs, opens PowerSync's SQLite (in IndexedDB) slowly under load: 10 to 30 s, against well
    // under a second in Chromium or WebKit on macOS. Pages wait for their rows, so its steps get the time, and its tests
    // run one at a time beside Chromium's so two WebKit databases don't open at once on a shared runner (decision 0026).
    { name: "webkit", use: { browserName: "webkit" }, workers: 1, timeout: 180_000, expect: { timeout: 30_000 } },
  ],
});
