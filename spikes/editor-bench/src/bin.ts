import { mountCollab, parseCollab } from "./collab.ts";
import { focusAt, parseParams, prepareFixture, probeLatency, run, type Position } from "./bench.ts";

// Page entry point: wires the tested functions in bench.ts and collab.ts to the page and exposes them to Playwright.
const status = document.getElementById("status") as HTMLElement;
const root = document.getElementById("root") as HTMLElement;
try {
  const query = new URLSearchParams(location.search);
  if (query.get("mode") === "collab") {
    const { editor } = await mountCollab(root, parseCollab(query));
    Object.assign(window, { bench: { focusAt: (w: Position) => focusAt(editor, w) } });
  } else {
    const params = parseParams(location.search);
    const fixture = prepareFixture(params.blocks); // what a returning user has cached; not timed
    const result = await run(root, params, fixture);
    const probe = probeLatency(result.editor);
    const { editor, ...metrics } = result;
    Object.assign(window, { bench: { metrics, latency: probe.samples, focusAt: (w: Position) => focusAt(editor, w) } });
  }
  document.body.dataset["state"] = "ready";
} catch (error) {
  status.textContent = `Error: ${(error as Error).message}`;
  document.body.dataset["state"] = "error";
}
