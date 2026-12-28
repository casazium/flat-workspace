import { networkInterfaces } from "node:os";
import { setTimeout as wait } from "node:timers/promises";

/** Longer than Linux takes to finish giving a new interface its address. */
const STILL_MS = 3_000;
const MOST_MS = 30_000;

/**
 * Runs once the server is up, before the first test. Starting its container adds a network interface, and Chromium
 * drops the requests it has open when one changes (net::ERR_NETWORK_CHANGED): so the first page waits until none has
 * changed for a while. After the longest wait the tests run anyway, and say what goes wrong.
 */
export default async function still(): Promise<void> {
  const now = () => JSON.stringify(networkInterfaces());
  const from = Date.now();
  let [seen, since] = [now(), from];
  while (Date.now() - since < STILL_MS && Date.now() - from < MOST_MS) {
    await wait(100);
    const next = now();
    if (next !== seen) [seen, since] = [next, Date.now()];
  }
}
