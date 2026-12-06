import { describe, expect, it } from "vitest";
import type { ReopenResult, SyncResult } from "../../web/bench.ts";
import { formatReport, label, type Config, type Samples } from "./report.ts";

const sync = (initialSyncMs: number): SyncResult => ({
  openMs: 50,
  initialSyncMs,
  rows: 10_000,
  query: { first: 9, samples: [6, 7], resultRows: 2_464, fingerprint: "2464:00000000" },
  localWriteMs: 3,
  uploadMs: 20,
});
const reopen: ReopenResult = { openMs: 40, firstQueryMs: 60, rows: 10_000, fingerprint: "2464:00000000" };
const config: Config = { browser: "chromium", vfs: "IDBBatchAtomicVFS", worker: true, throttle: 1 };

describe("positive", () => {
  it("writes one table per configuration, with medians across runs", () => {
    const text = formatReport([{ config, sync: [sync(300), sync(400), sync(350)], reopen: [reopen, reopen, reopen] }], [], 10_000);
    expect(text).toContain("**chromium, IDBBatchAtomicVFS** (3 runs)");
    expect(text).toContain("| Initial sync, 10000 rows | 350 | 400 |");
    expect(text).toContain("| Filter + sort view, first run (2464 rows) | 9 | 9 |");
    expect(text).toContain("| Filter + sort view, warm (6 runs) | 6.5 | 7 |");
    expect(text).toContain("| Reopen: view on screen from the local copy | 60 | 60 |");
  });

  it("adds the throttle check when there is one", () => {
    const text = formatReport([], [{ browser: "chromium", throttle: 4, pageMs: 601.84, workerMs: 148.9 }], 10_000);
    expect(text).toContain("| chromium | 4× | 601.8 | 148.9 |");
  });
});

describe("negative", () => {
  it("refuses a configuration with no runs, rather than printing an empty table", () => {
    const empty: Samples = { config, sync: [], reopen: [] };
    expect(() => formatReport([empty], [], 10_000)).toThrow("no runs for chromium, IDBBatchAtomicVFS");
  });

  it("refuses runs whose view was never timed", () => {
    const blank = { ...sync(1), query: { ...sync(1).query, samples: [] } };
    expect(() => formatReport([{ config, sync: [blank], reopen: [reopen] }], [], 10_000)).toThrow("no samples for Filter + sort view, warm");
  });
});

describe("edge cases", () => {
  it("labels throttled and worker-less configurations", () => {
    expect(label({ ...config, throttle: 4, worker: false })).toBe("chromium at 4× CPU throttle, IDBBatchAtomicVFS without a worker");
    expect(label({ ...config, browser: "webkit", vfs: "OPFSCoopSyncVFS" })).toBe("webkit, OPFSCoopSyncVFS");
  });

  it("prints nothing for no configurations and no throttle check", () => {
    expect(formatReport([], [], 0)).toBe("");
  });

  it("handles a single run", () => {
    expect(formatReport([{ config, sync: [sync(123)], reopen: [reopen] }], [], 1)).toContain("| Initial sync, 1 rows | 123 | 123 |");
  });
});
