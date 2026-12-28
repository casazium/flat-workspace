import { defineConfig } from "@playwright/test";

/**
 * The public site in real browsers, at a desktop's and a phone's size (decisions 0141 and 0150): built as it ships and
 * served by Caddy with the settings it's deployed with, so its redirects and headers are tested too. Needs Docker. With SITE_URL set (an origin), the
 * same tests run against that server instead.
 */
const external = process.env["SITE_URL"];
/** The Caddy the deployment files are checked with in CI (.github/workflows/ci.yml). */
const CADDY = "caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0";
const SERVE = `docker run --rm -p 127.0.0.1:4335:80 -e SITE_ADDRESS=:80 -e SITE_HOST=localhost -v "$PWD/dist-site:/srv:ro" -v "$PWD/../../deploy/site/Caddyfile:/etc/caddy/Caddyfile:ro" ${CADDY}`;
const PHONE = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true } as const;
export default defineConfig({
  testDir: "site/e2e",
  use: { baseURL: external ?? "http://localhost:4335", trace: "retain-on-failure" },
  ...(external === undefined ? { globalSetup: "./site/e2e/still.setup.ts" } : {}),
  webServer: external !== undefined ? [] : { command: `pnpm run build:site && exec ${SERVE}`, url: "http://localhost:4335/", reuseExistingServer: false, timeout: 180_000, gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 } },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
    { name: "chromium-phone", use: { browserName: "chromium", ...PHONE } },
    { name: "webkit-phone", use: { browserName: "webkit", ...PHONE } },
    // The import check's own tests, against the copy the site serves.
    { name: "check-chromium", testDir: "check/e2e", timeout: 60_000, use: { browserName: "chromium" } },
    { name: "check-webkit", testDir: "check/e2e", timeout: 60_000, use: { browserName: "webkit" } },
  ],
});
