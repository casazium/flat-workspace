import { describe, expect, it, vi } from "vitest";
import type { ImportHost } from "../importer.ts";
import { PROFILES } from "../limits.ts";
import { nodeHost } from "../node.ts";
import { runCheck } from "./check.ts";
import { journal, type StorageLike } from "./journal.ts";
import { writeZip } from "./zip-writer.ts";

const memory = (): StorageLike => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const zipDrop = (entries: Parameters<typeof writeZip>[0]) => [{ path: "export.zip", file: new Blob([writeZip(entries)]) }];
const reportOf = (bundle: { report: { items: { file: string; construct: string; outcome: string; code?: string }[] } }, file: string) =>
  bundle.report.items.filter((i) => i.file === file && i.construct === "file").map((i) => `${i.outcome} ${i.code}`);
/** A host whose parser takes the tab down on one file: the promise never settles, as a page's script stops. */
const crashingOn = (path: string): ImportHost => ({
  pool: (options) => {
    const real = nodeHost.pool(options);
    return { run: (job) => (job.path === path ? new Promise(() => {}) : real.run(job)), close: () => real.close() };
  },
});

describe("positive", () => {
  it("checks a dropped ZIP under the browser profile, and clears the journal", async () => {
    const storage = memory();
    const { bundle, ignored } = await runCheck(
      nodeHost,
      zipDrop([
        { name: "Export/Home.md", data: "# Home\n\n[Notes](Notes.md)\n" },
        { name: "Export/Notes.md", data: "Some notes." },
        { name: "Export/tasks.csv", data: "Name,Done\nWrite,yes\n" },
        { name: "Export/logo.png", data: "not really a png" },
        { name: "Export/.DS_Store", data: "" },
      ]),
      { profile: PROFILES.browser, journal: journal(storage) },
    );
    expect(bundle.pages.map((p) => p.path)).toEqual(["Home.md", "Notes.md"]);
    expect(bundle.databases.map((d) => d.path)).toEqual(["tasks.csv"]);
    expect(bundle.attachments).toEqual([expect.objectContaining({ path: "logo.png", bytes: 16, contentHash: null })]);
    expect(ignored.map((i) => i.path)).toEqual(["Export/.DS_Store"]);
    expect(journal(storage).interrupted()).toBeNull();
  });
});

describe("positive, progress", () => {
  it("reports each file as it's read and as it's checked, counting done of total", async () => {
    const seen: string[] = [];
    await runCheck(nodeHost, zipDrop([{ name: "b.md", data: "b" }, { name: "a.md", data: "a" }, { name: "t.csv", data: "x\n1\n" }, { name: "p.png", data: "p" }]), {
      profile: PROFILES.browser,
      journal: journal(memory()),
      progress: (p) => seen.push(`${p.phase} ${p.done}/${p.total} ${p.file}`),
    });
    expect(seen).toEqual(["reading 0/4 a.md", "reading 1/4 b.md", "reading 2/4 t.csv", "checking 0/3 a.md", "checking 1/3 b.md", "checking 2/3 t.csv"]);
  });
});

describe("negative", () => {
  it("stops when cancelled, between files, and clears the journal: a cancel is not a crash", async () => {
    const storage = memory();
    const controller = new AbortController();
    const drop = zipDrop([{ name: "a.md", data: "a" }, { name: "b.md", data: "b" }, { name: "c.md", data: "c" }]);
    const started: string[] = [];
    const run = runCheck(nodeHost, drop, {
      profile: PROFILES.browser,
      journal: journal(storage),
      signal: controller.signal,
      progress: (p) => {
        started.push(p.file);
        if (p.phase === "checking" && p.file === "b.md") controller.abort(new Error("cancelled"));
      },
    });
    await expect(run).rejects.toThrow("cancelled");
    expect(started).toEqual(["a.md", "b.md", "c.md", "a.md", "b.md"]);
    expect(journal(storage).interrupted()).toBeNull();
    const early = new AbortController();
    early.abort(new Error("before"));
    await expect(runCheck(nodeHost, drop, { profile: PROFILES.browser, journal: journal(storage), signal: early.signal })).rejects.toThrow("before");
  });

  it("reports refused archive entries with plain reasons beside what was read", async () => {
    const { bundle } = await runCheck(nodeHost, zipDrop([{ name: "a.md", data: "fine" }, { name: "locked.md", data: "x", flags: 1 }, { name: "odd.md", data: "x", method: 14, raw: new Uint8Array([1]) }]), {
      profile: PROFILES.browser,
      journal: journal(memory()),
    });
    expect(reportOf(bundle, "locked.md")).toEqual(["skipped archive-encrypted"]);
    expect(reportOf(bundle, "odd.md")).toEqual(["skipped archive-method"]);
    expect(bundle.pages.map((p) => p.path)).toEqual(["a.md"]);
  });

  it("leaves the file a crash happened on in the journal, then skips it when asked", async () => {
    const storage = memory();
    const drop = zipDrop([{ name: "a.md", data: "a" }, { name: "crash.md", data: "boom" }, { name: "z.md", data: "z" }]);
    // The tab goes down while crash.md parses; nothing after this line of the first check runs.
    void runCheck(crashingOn("crash.md"), drop, { profile: PROFILES.browser, journal: journal(storage) });
    await vi.waitFor(() => expect(journal(storage).interrupted()).toBe("crash.md"), { timeout: 15_000 });
    // Nothing after the crash moves the journal on (z.md never starts).
    await new Promise((resolve) => setTimeout(resolve, 100));
    const reloaded = journal(storage);
    expect(reloaded.interrupted()).toBe("crash.md");
    const { bundle } = await runCheck(nodeHost, drop, { profile: PROFILES.browser, journal: reloaded, skip: reloaded.interrupted() });
    expect(reportOf(bundle, "crash.md")).toEqual(["skipped check-stopped-here"]);
    expect(bundle.pages.map((p) => p.path)).toEqual(["a.md", "z.md"]);
    expect(reloaded.interrupted()).toBeNull();
  });
});

describe("edge cases", () => {
  it("checks loose files and an empty drop", async () => {
    const loose = await runCheck(nodeHost, [{ path: "one.md", file: new Blob(["# One"]) }], { profile: PROFILES.browser, journal: journal(memory()) });
    expect(loose.bundle.pages.map((p) => p.title)).toEqual(["One"]);
    const empty = await runCheck(nodeHost, [], { profile: PROFILES.browser, journal: journal(memory()) });
    expect([empty.bundle.pages.length, empty.bundle.report.items.length]).toEqual([0, 0]);
  });

  it("reports a dropped file that isn't a ZIP after all", async () => {
    const { bundle } = await runCheck(nodeHost, [{ path: "export.zip", file: new Blob(["# not a zip"]) }], { profile: PROFILES.browser, journal: journal(memory()) });
    expect(reportOf(bundle, "export.zip")).toEqual(["skipped archive-not-zip"]);
  });
});
