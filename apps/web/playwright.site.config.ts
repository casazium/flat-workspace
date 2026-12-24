import { defineConfig } from "@playwright/test";

/**
 * The public site in real browsers, at a desktop's and a phone's size (decision 0141): built as it ships and served by
 * `vite preview` with its policy. Needs no other service: the page talks to none. With SITE_URL set (an origin), the
 * same tests run against that server instead.
 */
const external = process.env["SITE_URL"];
const PHONE = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true } as const;
export default defineConfig({
  testDir: "site/e2e",
  use: { baseURL: external ?? "http://localhost:4335", trace: "retain-on-failure" },
  webServer: external !== undefined ? [] : { command: "pnpm run build:site && pnpm exec vite preview --config site/vite.config.ts", url: "http://localhost:4335/", reuseExistingServer: false, timeout: 120_000 },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
    { name: "chromium-phone", use: { browserName: "chromium", ...PHONE } },
    { name: "webkit-phone", use: { browserName: "webkit", ...PHONE } },
  ],
});
