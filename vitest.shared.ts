import { defineConfig } from "vitest/config";

/**
 * Shared test settings. Each package's vitest.config.ts re-exports this.
 * Thresholds are a floor: never lower them or widen `exclude` to make a build pass (CLAUDE.md).
 */
export default defineConfig({
  test: {
    // .tsx too, so React components and their tests are run and counted (apps/web).
    include: ["src/**/*.test.{ts,tsx}"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      // bin.ts files are two-line process entry points: they call a tested run() and set the exit code.
      exclude: ["src/**/*.test.{ts,tsx}", "src/**/bin.ts"],
      reporter: ["text-summary", "lcov"],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 85 },
    },
  },
});
