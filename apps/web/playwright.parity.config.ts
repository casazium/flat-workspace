import { defineConfig } from "@playwright/test";

/**
 * The importer's parity test (docs/design/import-check.md, section 2): the browser build gives the same bundle as Node,
 * in Chromium, WebKit and Firefox. Builds the harness first, so a `node:` import in the browser entry fails here.
 */
export default defineConfig({
  testDir: "parity",
  timeout: 120_000,
  use: { baseURL: "http://localhost:4331" },
  webServer: { command: "pnpm exec vite build --config parity/vite.config.ts && pnpm exec vite preview --config parity/vite.config.ts", url: "http://localhost:4331/", reuseExistingServer: false, timeout: 180_000 },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
    { name: "firefox", use: { browserName: "firefox" } },
  ],
});
