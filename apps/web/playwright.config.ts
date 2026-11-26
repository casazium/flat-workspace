import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  use: { baseURL: "http://localhost:4321" },
  webServer: { command: "pnpm exec vite build && pnpm exec vite preview", url: "http://localhost:4321/pricing", reuseExistingServer: false, timeout: 120_000 },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
