import { expect, test } from "@playwright/test";

/**
 * Row sync's route and the page's content security policy (M2 PR 9b; decision 0024). The web app reaches the product's
 * PowerSync at /powersync/ on its own origin, as Caddy serves it, and PowerSync's client compiles SQLite's WebAssembly,
 * which the policy must allow without allowing eval. Needs powersync-app (spikes/row-sync/docker-compose.yml) on :8090.
 */

/** The smallest WebAssembly module: the magic number and version 1. */
const EMPTY_MODULE = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

test.describe("positive", () => {
  test("/powersync/ reaches PowerSync, with the prefix taken off", async ({ request }) => {
    const live = await request.get("/powersync/probes/liveness");
    expect(live.status()).toBe(200);
    expect(live.headers()["content-type"]).toContain("application/json");
  });

  test("the page may compile WebAssembly", async ({ page }) => {
    await page.goto("/pricing");
    const compiled = await page.evaluate(async (bytes) => {
      try {
        await WebAssembly.compile(new Uint8Array(bytes));
        return "compiled";
      } catch (error) {
        return String(error);
      }
    }, EMPTY_MODULE);
    expect(compiled).toBe("compiled");
  });
});

test.describe("negative", () => {
  test("PowerSync refuses a sync stream without a token", async ({ request }) => {
    const stream = await request.post("/powersync/sync/stream", { data: {} });
    expect(stream.status()).toBe(401);
  });

  test("the policy that allows WebAssembly still blocks code made from strings", async ({ page }) => {
    // Code Playwright evaluates is exempt from the page's policy, so the strings go to timers, which run them as the
    // page's own code later; the policy reports each one it blocks.
    await page.goto("/pricing");
    const outcome = await page.evaluate(async () => {
      const w = window as unknown as { ranFromString?: number };
      const blocked: string[] = [];
      document.addEventListener("securitypolicyviolation", (event) => blocked.push(event.violatedDirective));
      const later = setTimeout as unknown as (code: string, ms: number) => number;
      later("window.ranFromString = 1", 0);
      later("window.ranFromString = (window.ranFromString || 0) + 2", 0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ran: w.ranFromString ?? 0, blocked: blocked.filter((d) => d.startsWith("script-src")).length };
    });
    expect(outcome.ran).toBe(0);
    // At least one report per string. WebKit sometimes sends a third (CI, 18 December 2026) for two refusals in the
    // console, so the count is a floor: what proves the policy is that neither string ran.
    expect(outcome.blocked).toBeGreaterThanOrEqual(2);
  });
});

test.describe("edge cases", () => {
  test("a path that only starts like /powersync is the web app's, not PowerSync's", async ({ request }) => {
    const page = await request.get("/powersyncx/probes/liveness");
    expect(page.status()).toBe(200);
    expect(page.headers()["content-type"]).toContain("text/html");
  });

  test("/powersync without the trailing slash isn't proxied either", async ({ request }) => {
    const page = await request.get("/powersync");
    expect(page.headers()["content-type"]).toContain("text/html");
  });

  test("a PowerSync path that doesn't exist answers from PowerSync, not with the web app's page", async ({ request }) => {
    const missing = await request.get("/powersync/no-such-route");
    expect(missing.status()).toBe(404);
    expect(missing.headers()["content-type"] ?? "").not.toContain("text/html");
  });
});
