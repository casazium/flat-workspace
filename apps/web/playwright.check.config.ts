import { defineConfig } from "@playwright/test";

/**
 * The import check page in real browsers (docs/design/import-check.md, sections 5 and 6): built as it ships and served
 * by `vite preview` with the policy Caddy sends. Needs no other service: the page talks to none. With CHECK_URL set
 * (an origin, such as the staging site's), the same tests run against that server instead; they send nothing to it.
 */
const external = process.env["CHECK_URL"];
export default defineConfig({
  testDir: "check/e2e",
  timeout: 60_000,
  use: { baseURL: external ?? "http://localhost:4333", trace: "retain-on-failure" },
  webServer: external !== undefined ? [] : { command: "pnpm exec vite build --config check/vite.config.ts && pnpm exec vite preview --config check/vite.config.ts", url: "http://localhost:4333/check/", reuseExistingServer: false, timeout: 180_000 },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
