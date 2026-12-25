// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { importWith, journal, PROFILES, runCheck, type StorageLike } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import type { CheckResult, Progress } from "@workspace/import/browser";
import { writeZip } from "@workspace/import/testing/zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckPage, type CheckServices } from "./CheckPage.tsx";

afterEach(cleanup);

function memory(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

/** Services that run the real check, parsing in this thread, and record what the page saves. */
function services(over: Partial<CheckServices> = {}) {
  const storage = memory();
  const saved: { name: string; text: string }[] = [];
  const calls: { skip: string | null | undefined; paths: string[] }[] = [];
  const s: CheckServices = {
    check: (dropped, options) => {
      calls.push({ skip: options.skip, paths: dropped.map((d) => d.path) });
      return runCheck(inlineHost, dropped, { profile: PROFILES.browser, ...options });
    },
    journal: journal(storage),
    contactEmail: "team@example.com",
    now: () => new Date(2026, 11, 10, 12),
    save: (name, text) => void saved.push({ name, text }),
    ...over,
  };
  return { s, storage, saved, calls };
}

const EXPORT = writeZip([
  { name: "Export/Home.md", data: "# Home\n\nHello <iframe src=x></iframe>\n" },
  { name: "Export/Plans/Q1.md", data: "Plans ![chart](chart.png)\n" },
  { name: "Export/Tasks.csv", data: "Name,Due\nWrite,2026-01-02\n" },
  { name: "Export/.DS_Store", data: "" },
]);
const zipFile = () => new File([EXPORT as Uint8Array<ArrayBuffer>], "export.zip", { type: "application/zip" });
const pick = (files: File[], testId = "pick-files") => fireEvent.change(screen.getByTestId(testId), { target: { files } });
const report = () => screen.findByTestId("report", undefined, { timeout: 15_000 });

/** A check the test finishes by hand, reporting progress on the way. */
function held() {
  let finish: (r: CheckResult) => void = () => {};
  let fail: (e: unknown) => void = () => {};
  let progress: ((p: Progress) => void) | undefined;
  let signal: AbortSignal | undefined;
  const check: CheckServices["check"] = (_dropped, options) => {
    progress = options.progress;
    signal = options.signal;
    return new Promise<CheckResult>((resolve, reject) => {
      finish = resolve;
      fail = reject;
      options.signal?.addEventListener("abort", () => reject(options.signal!.reason));
    });
  };
  return { check, finish: (r: CheckResult) => finish(r), fail: (e: unknown) => fail(e), progress: (p: Progress) => progress!(p), signal: () => signal! };
}

describe("positive", () => {
  it("checks a picked ZIP and shows the headline, the three groups, and our scores beside the export's", async () => {
    const { s, calls } = services();
    render(<CheckPage services={s} />);
    pick([zipFile()]);
    const shown = await report();
    expect(calls).toEqual([{ skip: null, paths: ["export.zip"] }]);
    expect(screen.getByTestId("headline-found").textContent).toBe("Found 2 pages, 1 table and 0 other files.");
    expect(screen.getByTestId("headline-exact").textContent).toMatch(/^\d{1,2}% carries over exactly$/);
    expect([...shown.querySelectorAll("[data-group]")].map((g) => g.getAttribute("data-group"))).toEqual(["lost", "approximate", "exact"]);
    expect(screen.getByTestId("ignored").textContent).toBe("Not checked: 1 system file.");
    const scores = within(screen.getByTestId("scores"));
    expect(scores.getAllByRole("row").slice(1).map((r) => r.getAttribute("data-format"))).toEqual(["markdown", "csv"]);
    expect(scores.getByText("Markdown").closest("tr")!.textContent).toMatch(/^Markdown\d+%\d+% \(\d+ exports\)$/);
    // The files a change occurs in are listed under it, inside the export's own folder; an empty group says so.
    const changed = within(shown.querySelector('[data-group="approximate"]')!);
    expect(changed.getByText("Home.md").closest("details")!.querySelector("summary")!.textContent).toBe("In 1 file");
    expect(changed.getByText("Plans/Q1.md")).toBeTruthy();
    expect(shown.querySelector('[data-group="lost"]')!.textContent).toBe("Not carried over (0)Nothing.");
  });

  it("saves the report with names, and without them, named by date", async () => {
    const { s, saved } = services();
    render(<CheckPage services={s} />);
    pick([zipFile()]);
    await report();
    fireEvent.click(screen.getByRole("button", { name: "Download the report" }));
    fireEvent.click(screen.getByRole("button", { name: "Download it without names" }));
    expect(saved.map((f) => f.name)).toEqual(["import-check-2026-12-10.md", "import-check-2026-12-10-without-names.md"]);
    expect(saved[0]!.text).toContain("Checked 2026-12-10");
    expect(saved[0]!.text).toContain("Home\\.md");
    expect(saved[1]!.text).not.toContain("Home");
    expect(saved[1]!.text).toContain("Download the report with names to include them.");
  });

  it("offers the contact link after the report, and checks another export from the start", async () => {
    const { s } = services();
    render(<CheckPage services={s} />);
    pick([zipFile()]);
    await report();
    expect(screen.getByTestId("contact").getAttribute("href")).toMatch(/^mailto:team@example\.com\?subject=Import%20check%20report%2C%202026-12-10&body=/);
    fireEvent.click(screen.getByRole("button", { name: "Check another export" }));
    expect(screen.queryByTestId("report")).toBeNull();
    expect(screen.getByTestId("drop-zone")).toBeTruthy();
  });

  it("walks a dropped folder through its entries", async () => {
    const { s, calls } = services();
    render(<CheckPage services={s} />);
    const file = (name: string, text: string) => ({ name, isFile: true, isDirectory: false, file: (ok: (f: File) => void) => ok(new File([text], name)) });
    const folder = {
      name: "Export",
      isFile: false,
      isDirectory: true,
      createReader: () => {
        let given = false;
        return { readEntries: (ok: (e: unknown[]) => void) => ok(given ? [] : ((given = true), [file("b.md", "b"), file("a.md", "a")])) };
      },
    };
    fireEvent.drop(screen.getByTestId("drop-zone"), { dataTransfer: { items: [{ webkitGetAsEntry: () => folder }], files: [] } });
    await report();
    expect(calls[0]!.paths).toEqual(["Export/a.md", "Export/b.md"]);
    expect(screen.getByTestId("headline-found").textContent).toBe("Found 2 pages, 0 tables and 0 other files.");
  });

  it("shows progress as the check goes, with the current file", async () => {
    const h = held();
    render(<CheckPage services={services({ check: h.check }).s} />);
    pick([new File(["a"], "a.md")]);
    expect(await screen.findByText("Opening what you dropped…")).toBeTruthy();
    act(() => h.progress({ phase: "checking", file: "Export/Notes.md", done: 2, total: 5 }));
    expect(screen.getByText("Checking file 3 of 5")).toBeTruthy();
    expect(screen.getByText("Export/Notes.md")).toBeTruthy();
    const bar = document.querySelector("progress")!;
    expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["2", "5"]);
    expect(screen.queryByTestId("drop-zone")).toBeNull();
  });
});

describe("positive", () => {
  it("says first how many links between pages work, and names those that don't", async () => {
    const { s } = services();
    render(<CheckPage services={s} />);
    pick([new File(["# Home\n\nSee [[Plan]], [[Nowhere]] and [[Plan|words]]."], "Home.md"), new File(["# Plan"], "Plan.md")]);
    const shown = await report();
    const line = screen.getByTestId("headline-links");
    expect(line.textContent).toBe("2 of 3 links between pages work. 1 doesn't: what it points to isn't here, or isn't clear.");
    expect(line.compareDocumentPosition(screen.getByTestId("headline-exact")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(shown.querySelector('[data-group="approximate"]')!.textContent).toContain("For example: [[Nowhere]]");
  });
});

describe("negative", () => {
  it("cancels a running check, keeps nothing, and is ready for the next", async () => {
    const h = held();
    render(<CheckPage services={services({ check: h.check }).s} />);
    pick([new File(["a"], "a.md")]);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(h.signal().aborted).toBe(true);
    expect(await screen.findByText("Check cancelled. Nothing was kept.")).toBeTruthy();
    expect(screen.queryByTestId("report")).toBeNull();
    expect(screen.getByTestId("drop-zone")).toBeTruthy();
  });

  it("says why a check couldn't finish", async () => {
    const h = held();
    render(<CheckPage services={services({ check: h.check }).s} />);
    pick([new File(["a"], "a.md")]);
    await screen.findByRole("button", { name: "Cancel" });
    await act(async () => h.fail(new Error("disk on fire")));
    expect(screen.getByRole("alert").textContent).toBe("The check couldn't finish: disk on fire");
    // A failure that isn't an Error is still shown, as text.
    pick([new File(["a"], "a.md")]);
    await screen.findByRole("button", { name: "Cancel" });
    await act(async () => h.fail("plain words"));
    expect(screen.getByRole("alert").textContent).toBe("The check couldn't finish: plain words");
  });

  it("says so when nothing checkable was picked or dropped, without starting a check", async () => {
    const { s, calls } = services();
    render(<CheckPage services={s} />);
    pick([new File([""], ".DS_Store")]);
    expect(await screen.findByText("Nothing to check there: drop a ZIP, a folder or files.")).toBeTruthy();
    fireEvent.drop(screen.getByTestId("drop-zone"), { dataTransfer: { items: [], files: [] } });
    pick([]);
    expect(calls).toEqual([]);
  });

  it("shows no contact link when the build has no address", async () => {
    const { s } = services({ contactEmail: undefined });
    render(<CheckPage services={s} />);
    pick([zipFile()]);
    await report();
    expect(screen.queryByTestId("contact")).toBeNull();
    expect(screen.queryByText("Want help moving?")).toBeNull();
  });

  it("shows a failure to read a dropped folder", async () => {
    render(<CheckPage services={services().s} />);
    const broken = { name: "x", isFile: false, isDirectory: true, createReader: () => ({ readEntries: (_ok: unknown, fail: (e: Error) => void) => fail(new Error("folder gone")) }) };
    fireEvent.drop(screen.getByTestId("drop-zone"), { dataTransfer: { items: [{ webkitGetAsEntry: () => broken }], files: [] } });
    expect((await screen.findByRole("alert")).textContent).toBe("The check couldn't finish: folder gone");
  });
});

describe("edge cases", () => {
  it("after a crash, names the file and leaves it out of the next check when asked, once", async () => {
    const { s, storage, calls } = services();
    journal(storage).begin("Export/Huge.md");
    render(<CheckPage services={s} />);
    expect(screen.getByTestId("interrupted").textContent).toContain("Export/Huge.md");
    fireEvent.click(screen.getByRole("button", { name: "Leave it out next time" }));
    expect(screen.queryByTestId("interrupted")).toBeNull();
    expect(screen.getByTestId("skipping").textContent).toBe("Your next check leaves out Export/Huge.md.");
    pick([zipFile()]);
    await report();
    expect(screen.queryByTestId("skipping")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check another export" }));
    pick([zipFile()]);
    await waitFor(() => expect(calls.length).toBe(2));
    expect(calls.map((c) => c.skip)).toEqual(["Export/Huge.md", null]);
  });

  it("after a crash, tries the file again when asked; and a new check dismisses the question", async () => {
    const first = services();
    journal(first.storage).begin("Export/Huge.md");
    render(<CheckPage services={first.s} />);
    fireEvent.click(screen.getByRole("button", { name: "Try it again" }));
    expect(screen.queryByTestId("interrupted")).toBeNull();
    expect(screen.queryByTestId("skipping")).toBeNull();
    cleanup();
    const second = services();
    journal(second.storage).begin("Export/Huge.md");
    render(<CheckPage services={second.s} />);
    pick([zipFile()]);
    await report();
    expect(screen.queryByTestId("interrupted")).toBeNull();
    expect(second.calls[0]!.skip).toBeNull();
    // The check ran to the end, so the journal no longer names a file.
    expect(second.storage.map.size).toBe(0);
  });

  it("takes dropped files from the drop when no folder was dropped, and ignores drops while checking", async () => {
    const h = held();
    const { s, calls } = services();
    const check = vi.fn(s.check);
    render(<CheckPage services={{ ...s, check: (d, o) => (calls.length === 0 ? check(d, o) : h.check(d, o)) }} />);
    const zone = screen.getByTestId("drop-zone");
    fireEvent.dragOver(zone);
    expect(zone.className).toBe("drop-zone over");
    fireEvent.dragLeave(zone);
    expect(zone.className).toBe("drop-zone");
    fireEvent.dragOver(zone);
    // A file's entry isn't used (WebKit can't read one from a drop built by a script); a folder's is.
    const fileEntry = { name: "a.md", isFile: true, isDirectory: false, file: () => { throw new Error("not used"); } };
    fireEvent.drop(zone, { dataTransfer: { items: [{}, { webkitGetAsEntry: () => fileEntry }], files: [new File(["# A"], "a.md")] } });
    expect(screen.getByTestId("drop-zone").className).toBe("drop-zone");
    await report();
    expect(calls[0]!.paths).toEqual(["a.md"]);
    fireEvent.click(screen.getByRole("button", { name: "Check another export" }));
    pick([new File(["b"], "b.md")]);
    await screen.findByRole("button", { name: "Cancel" });
    // While a check runs there is no drop zone; a drop on the page does nothing.
    expect(screen.queryByTestId("drop-zone")).toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("notes a drop with more files than one check reads, columns to look at, files it couldn't read, and a change in several files", async () => {
    const h = held();
    render(<CheckPage services={services({ check: h.check }).s} />);
    const many = Array.from({ length: 50_002 }, (_, i) => new File(["x"], `f${i}.png`));
    pick(many, "pick-folder");
    await screen.findByRole("button", { name: "Cancel" });
    const enc = (text: string) => new TextEncoder().encode(text);
    const bundle = await importWith(inlineHost, [
      { path: "t.csv", bytes: enc("When,Count\n2026-01-02,1\nsoon,x\n") },
      { path: "bad.csv", bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0xd8]) },
      { path: "a.md", bytes: enc("<iframe></iframe>\n") },
      { path: "b.md", bytes: enc("<iframe></iframe>\n") },
    ]);
    // A file that couldn't be read, and two columns the reader wasn't sure of.
    bundle.report.items.push({ file: "lost.html", construct: "file", outcome: "failed", count: 1, sampleLines: [], code: "parse-crashed" });
    for (const column of bundle.databases.find((db) => db.path === "t.csv")!.columns) column.confidence = "needs-confirmation";
    await act(async () => h.finish({ bundle, ignored: [{ path: "l", why: "link" }] }));
    expect(screen.getByText(/more files than one check reads/)).toBeTruthy();
    expect(screen.getByTestId("ignored").textContent).toBe("Not checked: 1 link.");
    expect([...screen.getByTestId("scores").querySelectorAll("tbody tr")].map((r) => r.getAttribute("data-format"))).toEqual(["markdown", "html", "csv"]);
    expect(screen.getByTestId("unsure").textContent).toBe("2 table columns need a quick look after moving: we weren't sure what kind of values they hold.");
    expect(document.querySelector('[data-group="lost"] li')!.textContent).toMatch(/^.+ \(1\): .+In 1 filelost\.html$/);
    expect(document.querySelector('[data-group="approximate"] summary')!.textContent).toBe("In 2 files");
  });
});
