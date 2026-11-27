import { chromium, webkit, type BrowserType } from "@playwright/test";
import { formatReport, latencyRows, loadRows, type LatencySample, type Sample } from "../report.ts";

// Spike A browser benchmark. Needs `pnpm preview` running on :4317.
// Usage: node src/runner/bin.ts [runs] [blocks] [cpuThrottle]
// cpuThrottle > 1 slows Chromium's CPU through DevTools (4 ≈ a mid-range phone) and skips WebKit, which has no equivalent.
// MODES picks the load modes (default all); LATENCY_MODE the mode keystrokes are timed in (default tiptap).
const runs = Number(process.argv[2] ?? 10);
const blocks = Number(process.argv[3] ?? 5000);
const throttle = Number(process.argv[4] ?? 1);
const base = "http://localhost:4317";
type Bench = { metrics: Omit<Sample, "browser">; latency: number[]; focusAt: (w: string) => number };

const load: Sample[] = [];
const latency: LatencySample[] = [];
const browsers = ([["chromium", chromium], ["webkit", webkit]] as [string, BrowserType][]).filter(
  ([name]) => throttle === 1 || name === "chromium",
);
const newPage = async (browser: Awaited<ReturnType<BrowserType["launch"]>>, name: string) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  if (throttle !== 1 && name === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  }
  return page;
};
for (const [name, type] of browsers) {
  const browser = await type.launch(name === "chromium" ? { args: ["--enable-precise-memory-info"] } : {});
  const modes = (process.env["MODES"] ?? "tiptap,cached,partial,cached-partial").split(",");
  for (const [mode, cv] of modes.flatMap((m) => [[m, 0], [m, 1]] as const)) {
    for (let i = 0; i < runs + 1; i++) {
      const page = await newPage(browser, name);
      await page.goto(`${base}/?mode=${mode}&blocks=${blocks}&cv=${cv}`);
      await page.waitForFunction(() => document.body.dataset["state"] === "ready", undefined, { timeout: 60_000 });
      const m = await page.evaluate(() => (window as unknown as { bench: Bench }).bench.metrics);
      if (i > 0) load.push({ ...m, browser: name }); // first run warms the HTTP and compile caches
      await page.close();
    }
  }
  const page = await newPage(browser, name);
  await page.goto(`${base}/?mode=${process.env["LATENCY_MODE"] ?? "tiptap"}&blocks=${blocks}`);
  await page.waitForFunction(() => document.body.dataset["state"] === "ready", undefined, { timeout: 60_000 });
  for (const position of ["top", "middle", "end"]) {
    await page.evaluate((w) => {
      const b = (window as unknown as { bench: Bench }).bench;
      b.latency.length = 0;
      b.focusAt(w);
    }, position);
    await page.keyboard.type("abcdefghijklmnopqrst", { delay: 60 });
    await page.waitForTimeout(200);
    const ms = await page.evaluate(() => [...(window as unknown as { bench: Bench }).bench.latency]);
    for (const v of ms.slice(2)) latency.push({ browser: name, position, ms: v }); // drop 2 warm-up keys
  }
  await browser.close();
}
console.log(`${runs} runs per row, ${blocks} blocks, CPU throttle ${throttle}x, ${process.platform} ${process.arch}`);
console.log(formatReport(loadRows(load), latencyRows(latency)));
