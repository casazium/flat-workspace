import { focusAt, parseParams, prepareFixture, probeLatency, run, type Position } from "./bench.ts";

// Page entry point: wires the tested functions in bench.ts to the page and exposes them to Playwright.
const status = document.getElementById("status") as HTMLElement;
try {
  const params = parseParams(location.search);
  const fixture = prepareFixture(params.blocks); // what a returning user has cached; not timed
  const result = await run(document.getElementById("root") as HTMLElement, params, fixture);
  const probe = probeLatency(result.editor);
  const { editor, ...metrics } = result;
  Object.assign(window, { bench: { metrics, latency: probe.samples, focusAt: (w: Position) => focusAt(editor, w) } });
  document.body.dataset["state"] = "ready";
} catch (error) {
  status.textContent = `Error: ${(error as Error).message}`;
  document.body.dataset["state"] = "error";
}
