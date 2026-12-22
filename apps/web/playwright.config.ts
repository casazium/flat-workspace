import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests (M1 plan, step 10): the built web app with apps/sync, apps/server and Postgres behind it, in
 * Chromium and WebKit. Needs Postgres at E2E_BASE_DATABASE_URL (default: the development container on :54329).
 */
/** An iPhone's narrowest width in use: the smallest the layout is made for. */
const PHONE = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true } as const;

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
    // On CI's Linux WebKit, every page load after the first in a context spends about 13 s instantiating SQLite's
    // WebAssembly for PowerSync (0.2-0.4 s the first time; well under a second in WebKit on macOS). Pages wait for their
    // rows, so its steps get time for that, twice over for a sign-out and sign-in followed by a load (decision 0026).
    { name: "webkit", use: { browserName: "webkit" }, timeout: 180_000, expect: { timeout: 45_000 } },
    // The same tests on a phone (M1b plan, "Phones"): 375 px wide, by touch, where the page list is a drawer. CI runs
    // each project as a job of its own; a new one must join that matrix (.github/workflows/ci.yml, decision 0127).
    { name: "chromium-phone", use: { browserName: "chromium", ...PHONE } },
    { name: "webkit-phone", use: { browserName: "webkit", ...PHONE }, timeout: 180_000, expect: { timeout: 45_000 } },
  ],
});
