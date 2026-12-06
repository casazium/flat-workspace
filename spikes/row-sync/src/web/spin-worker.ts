import { spin } from "./bench.ts";

/** A dedicated worker that runs the same fixed CPU work as the page, so the runner can see whether a throttle reaches workers. */
type Scope = { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
const scope = globalThis as unknown as Scope;
scope.onmessage = (event) => {
  try {
    scope.postMessage({ ok: true, ...spin(Number(event.data), () => performance.now()) });
  } catch (error) {
    scope.postMessage({ ok: false, error: String(error) });
  }
};
