import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: "http://localhost:4317" },
  webServer: [
    { command: "pnpm build && pnpm preview", url: "http://localhost:4317", reuseExistingServer: true, timeout: 120_000 },
    { command: "node src/server/bin.ts 4318 200", port: 4318, reuseExistingServer: true, timeout: 30_000 },
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
