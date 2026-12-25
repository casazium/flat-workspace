// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ImportError, type Imports, type JobView, type Preview } from "./client.ts";
import { deviceMemory, ImportScreen, shownJob, type Place, type Remembered } from "./ImportScreen.tsx";

/** The import screen (M4 PR 3; decision 0062) against a job server held in memory. */
afterEach(cleanup);

const PREVIEW: Preview = {
  counts: { pages: 1, databases: 1, attachments: 0 },
  databases: [
    {
      id: "d1",
      path: "Team/costs.csv",
      name: "costs",
      rows: 2,
      columns: [
        { index: 0, name: "Item", type: "text", confidence: "certain", candidates: [], readings: [], samples: ["Tea", "Cake"] },
        { index: 1, name: "Price", type: "text", confidence: "certain", candidates: ["number"], readings: ["number-comma"], samples: ["1.234,50 €", "n/a"] },
        { index: 2, name: "Qty", type: "number", confidence: "certain", candidates: [], readings: [], samples: ["3"] },
      ],
      choice: { title: 0, columns: ["inferred", "inferred", "inferred"] },
      refused: null,
    },
  ],
  check: {
    summary: { pages: 1, databases: [{ name: "costs", rows: 2, columns: 3 }], attachments: 0, exactShare: 1, outcomes: { exact: 3, approximate: 0, skipped: 0, failed: 0 } },
    changes: [],
    databases: [],
    exact: [{ constructs: ["paragraph"], label: "paragraphs", count: 3 }],
  } as unknown as NonNullable<Preview["check"]>,
  ignored: [],
};

/** A re-import's preview (decision 0063): the table imported before, a folder offered as a database, an edited page. */
const AGAIN: Preview = {
  counts: { pages: 4, databases: 1, attachments: 0 },
  databases: [
    {
      ...PREVIEW.databases[0]!,
      fixed: true,
      columns: [
        PREVIEW.databases[0]!.columns[0]!,
        { ...PREVIEW.databases[0]!.columns[1]!, written: "number" },
        { index: 3, name: "Desk", type: "text", confidence: "certain", candidates: [], readings: ["number"], samples: ["4"] },
      ],
    },
    {
      id: "f1",
      path: "Books",
      name: "Books",
      rows: 2,
      columns: [{ index: 0, name: "author", type: "text", confidence: "certain", candidates: [], readings: [], samples: ["Austen"] }],
      choice: { title: null, columns: ["inferred"], as: "database" },
      refused: null,
      folder: true,
    },
  ],
  ignored: [],
  reimport: {
    added: { pages: 1, databases: 0, rows: 2 },
    changed: { pages: 2, rows: 0 },
    unchanged: 5,
    edited: [
      { path: "Team/plan.md", title: "Plan" },
      { path: "Team/blank.md", title: "" },
    ],
    left: [
      { path: "Team/costs.csv", what: "database", why: "the row Tea is no longer in the export; it's kept" },
      { path: "Team/costs.csv", what: "database", why: "the row Cake is no longer in the export; it's kept" },
    ],
  },
};

const view = (over: Partial<JobView> = {}): JobView => ({
  id: "j_1",
  mine: true,
  state: "uploading",
  destination: "top",
  parentId: null,
  sourceKey: "Team",
  problem: null,
  files: { count: 0, bytes: 0, received: 0, incomplete: [] },
  progress: { batches: null, done: 0 },
  preview: null,
  result: null,
  createdAt: "2026-12-11T00:00:00.000Z",
  finishedAt: null,
  ...over,
});

/** A job server in memory: each call is logged, and a test moves the job along with `set`. */
function fake(existing: JobView[] = []) {
  const jobs = new Map(existing.map((j) => [j.id, j]));
  const calls: string[] = [];
  const failures = new Map<string, Error>();
  const fail = (name: string) => {
    const error = failures.get(name);
    if (error !== undefined) throw error;
  };
  const update = (id: string, over: Partial<JobView>) => {
    const next = { ...jobs.get(id)!, ...over };
    jobs.set(id, next);
    return next;
  };
  const imports: Imports = {
    list: async () => (calls.push("list"), fail("list"), [...jobs.values()]),
    // A new object each time, as from the network: React takes the same one for no change, and the screen would stop polling.
    get: async (id) => (calls.push(`get ${id}`), fail("get"), { ...jobs.get(id)! }),
    create: async (to) => {
      calls.push(`create ${JSON.stringify(to)}`);
      fail("create");
      const job = view({ id: "j_new", destination: to.destination, parentId: to.parentId ?? null, sourceKey: to.sourceKey });
      jobs.set(job.id, job);
      return job;
    },
    piece: async (id, path, offset, size, piece) => {
      calls.push(`piece ${path} ${offset}/${size}`);
      fail("piece");
      return offset + piece.size;
    },
    read: async (id) => (calls.push(`read ${id}`), fail("read"), update(id, { state: "reading" })),
    start: async (id, databases, beside = []) => (calls.push(`start ${JSON.stringify(databases)}${beside.length === 0 ? "" : ` beside ${JSON.stringify(beside)}`}`), fail("start"), update(id, { state: "writing", progress: { batches: 2, done: 0 } })),
    cancel: async (id) => (calls.push(`cancel ${id}`), fail("cancel"), update(id, { state: "cancelled", problem: "Cancelled by the member who started it." })),
  };
  return { imports, calls, failures, set: update, jobs };
}

/** What was asked of the server but for the checks on a timer: on a slow machine any number come before a test looks. */
const steps = (calls: readonly string[]) => calls.filter((c) => !c.startsWith("get "));

const PLACES: Place[] = [
  { id: "p_projects", title: "Projects", private: false },
  { id: "p_mine", title: "Notes", private: true },
];

/** A device memory for one test. */
const memory = (value: string | null = null): Remembered & { value: () => string | null } => {
  let held = value;
  return { get: () => held, set: (v) => void (held = v), value: () => held };
};

function setup(existing: JobView[] = [], over: { manager?: boolean; places?: Place[]; putAway?: Remembered } = {}) {
  const server = fake(existing);
  const opened: string[] = [];
  const putAway = over.putAway ?? memory();
  render(<ImportScreen imports={server.imports} places={over.places ?? PLACES} manager={over.manager ?? false} openPage={(id) => opened.push(id)} pollMs={5} wait={async () => {}} putAway={putAway} />);
  return { ...server, opened };
}

const files = (...names: [string, string][]) => names.map(([name, text]) => new File([text], name));
const pick = async (...names: [string, string][]) => {
  fireEvent.change(await screen.findByTestId("import-files"), { target: { files: files(...names) } });
};

describe("positive", () => {
  it("uploads, reads, shows the report and tables, writes with the member's choices, and links what it made", async () => {
    const s = setup();
    await pick(["costs.csv", "Item,Price\nTea,1\n"], ["notes.md", "# Notes"]);
    expect(screen.getByTestId("import-picked").textContent).toMatch(/2 files, 24 bytes/);
    expect(screen.getByLabelText(/Name of this export/)).toHaveProperty("value", "costs");
    fireEvent.change(screen.getByLabelText(/Name of this export/), { target: { value: " Team export " } });
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText("Reading your export…");
    expect(steps(s.calls).slice(1)).toEqual(['create {"destination":"top","sourceKey":"Team export"}', "piece costs.csv 0/17", "piece notes.md 0/7", "read j_new"]);

    s.set("j_new", { state: "ready", preview: PREVIEW });
    await screen.findByRole("region", { name: "What we found" });
    expect(screen.getByText("100% carries over exactly")).toBeTruthy();
    const table = screen.getByRole("region", { name: "costs" });
    // Price might read better another way; its samples show the reading once chosen.
    const price = within(table).getByRole("row", { name: /Price/ });
    expect(within(price).getByText("check")).toBeTruthy();
    fireEvent.change(within(table).getByLabelText("Price reads as"), { target: { value: "number-comma" } });
    expect(price.textContent).toContain("1.234,50 € → 1,234.5");
    expect(price.textContent).toContain("n/a → (empty)");
    expect(within(price).queryByText("check")).toBeNull();
    fireEvent.change(within(table).getByLabelText("Row titles from"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText("Writing part 1 of 2");
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"d1":{"title":null,"columns":{"0":"text","1":"number-comma","2":"number"}}}');

    s.set("j_new", { progress: { batches: 2, done: 1 } });
    await screen.findByText("Writing part 2 of 2");
    s.set("j_new", { state: "done", result: { counts: { pages: 1, databases: 1, rows: 2, attachments: 0 }, left: [], top: [{ id: "p_team", title: "Team", kind: "page" }, { id: "p_db", title: "costs", kind: "database" }] } });
    await screen.findByText("Added 1 page, 1 database with 2 rows and 0 files.");
    fireEvent.click(screen.getByRole("link", { name: "costs" }));
    expect(s.opened).toEqual(["p_db"]);
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    expect(await screen.findByTestId("import-drop")).toBeTruthy();
  });

  it("imports under a page the member picks, or into their Private pages", async () => {
    const s = setup();
    fireEvent.click(await screen.findByLabelText(/Under a page/));
    fireEvent.change(screen.getByLabelText("Page to import under"), { target: { value: "p_mine" } });
    expect(screen.getByRole("option", { name: "Notes (Private)" })).toBeTruthy();
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText("Reading your export…");
    expect(s.calls[1]).toBe('create {"destination":"page","parentId":"p_mine","sourceKey":"a"}');
    expect(screen.getByText(/under “Notes”/)).toBeTruthy();

    cleanup();
    const t = setup();
    fireEvent.click(await screen.findByLabelText(/In my Private pages/));
    await pick(["b.md", "b"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText(/in your Private pages/);
    expect(t.calls[1]).toBe('create {"destination":"private","sourceKey":"b"}');
  });

  it("shows an import still running after the tab was closed, and follows it to the end", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 3, done: 1 } }), view({ id: "j_old", state: "done" })]);
    await screen.findByText("Writing part 2 of 3");
    s.set("j_1", { state: "done", result: { counts: { pages: 2, databases: 0, rows: 0, attachments: 0 }, left: [{ path: "x.png", what: "attachment", why: "it's larger than 25 MB" }] } });
    await screen.findByText("Added 2 pages, 0 databases and 0 files.");
    expect(within(screen.getByRole("list", { name: "Not imported" })).getByText("x.png").parentElement!.textContent).toBe("File x.png: it's larger than 25 MB");
  });

  it("shows the member's import that finished while they were away, until they put it away", async () => {
    const putAway = memory();
    setup([view({ id: "j_done", state: "done", result: { counts: { pages: 4, databases: 0, rows: 0, attachments: 0 }, left: [] } }), view({ id: "j_older", state: "done" })], { putAway });
    await screen.findByText("Added 4 pages, 0 databases and 0 files.");
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    expect(putAway.value()).toBe("j_done");
    cleanup();
    setup([view({ id: "j_done", state: "done" })], { putAway });
    expect(await screen.findByTestId("import-drop")).toBeTruthy();
  });

  it("carries on an upload cut short: the same files again send only the rest", async () => {
    const s = setup([view({ files: { count: 1, bytes: 10, received: 4, incomplete: [{ path: "a.md", size: 10, received: 4 }] } })]);
    await screen.findByText(/4 bytes of 10 bytes arrived/);
    await pick(["a.md", "0123456789"]);
    await screen.findByText("Reading your export…");
    expect(steps(s.calls)).toEqual(["list", "piece a.md 0/10", "read j_1"]);
  });

  it("shows another member's import, which an owner or admin may cancel", async () => {
    setup([view({ mine: false, state: "ready", preview: PREVIEW })]);
    await screen.findByText(/Waiting for the member who started it/);
    expect(screen.getByText(/started by another member/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel the import" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start the import" })).toBeNull();
    cleanup();
    const s = setup([view({ mine: false, state: "writing" })], { manager: true });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the import" }));
    await screen.findByText("The import was cancelled.");
    expect(s.calls).toContain("cancel j_1");
    expect(screen.getByText("Cancelled by the member who started it.")).toBeTruthy();
  });

  it("lets the member who started it cancel it, and import another after", async () => {
    const s = setup([view({ state: "ready", preview: PREVIEW })]);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the import" }));
    await screen.findByRole("button", { name: "Import another export" });
    expect(steps(s.calls)).toEqual(["list", "cancel j_1"]);
  });
});

describe("positive", () => {
  it("shows what an export from this product brings, and starts it with no choices to make (decision 0119)", async () => {
    const ours: Preview = {
      counts: { pages: 40, databases: 2, attachments: 3 },
      databases: [],
      ignored: [],
      export: { workspace: "Golden", exportedAt: "2026-12-21T12:00:00.000Z", counts: { pages: 40, databases: 2, rows: 5, comments: 4, files: 3, private: 1 }, notes: 0 },
    };
    const s = setup([view({ state: "ready", preview: ours })]);
    const summary = await screen.findByTestId("export-summary");
    expect([...summary.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "Export from this product: “Golden”, exported 21 December 2026.",
      "It brings 40 pages, 2 databases with 5 rows, 4 comments, 3 files.",
      "1 page was in the Private section of whoever exported it, so it goes into yours.",
      "Comments are added by you, each starting with who wrote it and when. Nobody is notified.",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText(/Writing part/);
    expect(steps(s.calls).at(-1)).toBe("start {}");
  });

  it("shows what importing an export again will do, and starts with the edited pages to import beside", async () => {
    const s = setup([view({ state: "ready", preview: AGAIN })]);
    expect((await screen.findByTestId("reimport-line")).textContent).toBe("This export was imported before: 2 pages changed, 1 new page, 2 new rows; 5 unchanged.");
    const edited = screen.getByRole("list", { name: "Changed here and in the export" });
    expect(within(edited).getAllByRole("checkbox")).toHaveLength(2);
    expect(edited.textContent).toContain("Import Team/blank.md again beside it");
    fireEvent.click(within(edited).getByLabelText(/Plan/));
    fireEvent.click(within(edited).getByLabelText(/blank/));
    fireEvent.click(within(edited).getByLabelText(/blank/));
    // Two notes on the same file, both shown.
    expect(within(screen.getByRole("list", { name: "Kept as they are" })).getAllByRole("listitem")).toHaveLength(2);
    // The table imported before: row titles and its old columns as they were; the new column may be chosen.
    const table = screen.getByRole("region", { name: "costs" });
    expect(within(table).queryByLabelText("Row titles from")).toBeNull();
    expect(table.textContent).toContain("Row titles: as before.");
    expect(within(table).queryByLabelText("Price reads as")).toBeNull();
    expect(within(table).getByRole("row", { name: /Price/ }).textContent).toContain("Number (as before)");
    expect(within(table).queryByText("check")).toBeTruthy();
    fireEvent.change(within(table).getByLabelText("Desk reads as"), { target: { value: "number" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText(/Writing part/);
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"d1":{"columns":{"0":"text","3":"number"}},"f1":{"columns":{"0":"text"},"as":"database"}} beside ["Team/plan.md"]');
    s.set("j_1", { state: "done", result: { counts: { pages: 1, databases: 0, rows: 2, attachments: 0 }, left: [], updated: { pages: 2, rows: 1 }, unchanged: 5 } });
    expect((await screen.findByTestId("import-updated")).textContent).toBe("Updated 2 pages and 1 row; 5 unchanged.");
  });

  it("offers a folder of pages sharing fields as a database or as pages", async () => {
    const s = setup([view({ state: "ready", preview: { ...AGAIN, reimport: undefined as never, databases: [AGAIN.databases[1]!] } })]);
    const folder = await screen.findByRole("region", { name: "Books" });
    expect(folder.textContent).toContain("a folder of 2 pages");
    expect(folder.textContent).toContain("Row titles: the pages' titles.");
    expect(within(folder).getByLabelText(/author reads as/)).toBeTruthy();
    fireEvent.click(within(folder).getByLabelText(/^pages/));
    expect(within(folder).queryByLabelText(/author reads as/)).toBeNull();
    expect(within(folder).queryByText(/Row titles/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText(/Writing part/);
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"f1":{"columns":{"0":"text"},"as":"pages"}}');
  });
});

describe("positive", () => {
  it("says how many links between pages work, once the report counts them", async () => {
    const s = setup();
    await pick(["notes.md", "# Notes"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText("Reading your export…");
    const check = PREVIEW.check!;
    s.set("j_new", { state: "ready", preview: { ...PREVIEW, check: { ...check, summary: { ...check.summary, links: { working: 3, broken: 0 } } } } });
    const found = await screen.findByRole("region", { name: "What we found" });
    expect(found.textContent).toContain("All 3 links between pages work.");
  });
});

describe("negative", () => {
  it("keeps a folder imported before as it was: its choice can't be changed", async () => {
    setup([view({ state: "ready", preview: { ...AGAIN, databases: [{ ...AGAIN.databases[1]!, fixed: true, choice: { ...AGAIN.databases[1]!.choice, as: "pages" } }] } })]);
    const folder = await screen.findByRole("region", { name: "Books" });
    for (const radio of within(folder).getAllByRole("radio")) expect(radio).toHaveProperty("disabled", true);
    expect(folder.textContent).toContain("Imported before: it stays pages");
    expect(within(folder).queryByRole("table")).toBeNull();
  });

  it("says why the server refused to make the import, and keeps the files picked", async () => {
    const s = setup();
    s.failures.set("create", new ImportError(409, "another import is open in this workspace; finish or cancel it first"));
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    expect((await screen.findByRole("alert")).textContent).toBe("another import is open in this workspace; finish or cancel it first");
    expect(screen.getByTestId("import-picked")).toBeTruthy();
  });

  it("says why an upload stopped, and offers to carry it on", async () => {
    const s = setup();
    s.failures.set("piece", new ImportError(413, "the workspace's storage is full"));
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    expect((await screen.findByRole("alert")).textContent).toBe("the workspace's storage is full");
    await screen.findByText(/Drop or choose the same export to send the rest/);
    expect(s.calls).toContain("get j_new");
  });

  it("asks for the missing files when the server says some haven't arrived", async () => {
    const s = setup();
    s.failures.set("read", new ImportError(409, "1 files haven't arrived whole yet, the first a.md"));
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Some files are still missing: .*Drop the same export again/);
  });

  it("says why a start was refused, and stays on the preview", async () => {
    const s = setup([view({ state: "ready", preview: PREVIEW })]);
    s.failures.set("start", new ImportError(400, "costs: Price can be text, number-comma"));
    fireEvent.click(await screen.findByRole("button", { name: "Start the import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("costs: Price can be text, number-comma");
    expect(screen.getByRole("button", { name: "Start the import" })).toBeTruthy();
  });

  it("shows the form, with the reason, when the imports can't be listed", async () => {
    const s = fake();
    s.failures.set("list", new ImportError(0, "Can't reach the server."));
    render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Can't reach the server.");
    expect(screen.getByLabelText(/Under a page/)).toHaveProperty("disabled", true);
  });

  it("shows a table that won't be imported, and why", async () => {
    setup([view({ state: "ready", preview: { ...PREVIEW, databases: [{ ...PREVIEW.databases[0]!, refused: "it has 60000 rows; a database holds at most 50000" }] } })]);
    const table = await screen.findByRole("region", { name: "costs" });
    expect(table.textContent).toContain("This table won't be imported: it has 60000 rows; a database holds at most 50000.");
    expect(within(table).queryByRole("combobox")).toBeNull();
  });

  it("shows why a job failed, and lets the member start again", async () => {
    const s = setup([view({ state: "writing" })]);
    s.set("j_1", { state: "failed", problem: "You can no longer add pages where this import was going." });
    expect((await screen.findByRole("alert")).textContent).toBe("You can no longer add pages where this import was going.");
    expect(screen.getByRole("button", { name: "Import another export" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel the import" })).toBeNull();
  });

  it("says so when a drop holds nothing to import", async () => {
    setup();
    fireEvent.drop(await screen.findByTestId("import-drop"), { dataTransfer: { items: [], files: [] } });
    expect((await screen.findByRole("alert")).textContent).toBe("Nothing to import there: drop a ZIP, a folder or files.");
  });

  it("shows a polling failure", async () => {
    const s = setup([view({ state: "reading" })]);
    s.failures.set("get", new ImportError(404, "import not found"));
    expect((await screen.findByRole("alert")).textContent).toBe("import not found");
    // The server's answer is final: the screen doesn't keep asking.
    const asked = s.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(s.calls.length).toBe(asked);
  });

  it.each([
    ["no connection", new ImportError(0, "Can't reach the server."), "Can't reach the server. Still checking."],
    ["a server error", new ImportError(503, "The server had a problem."), "The server had a problem. Still checking."],
    ["too many requests", new ImportError(429, "slow down"), "slow down. Still checking."],
    ["a timeout", new ImportError(408, "timed out"), "timed out. Still checking."],
  ])("keeps checking after %s, and shows the result once the server answers", async (_, error, line) => {
    const s = setup([view({ state: "writing", progress: { batches: 2, done: 0 } })]);
    s.failures.set("get", error);
    expect((await screen.findByRole("alert")).textContent).toBe(line);
    // The import is shown as last known, and several checks fail before one gets through.
    expect(screen.getByTestId("import-progress").textContent).toBe("Writing part 1 of 2");
    const asked = s.calls.length;
    await waitFor(() => expect(s.calls.length).toBeGreaterThan(asked + 2));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    s.set("j_1", { state: "done", result: { counts: { pages: 3, databases: 0, rows: 0, attachments: 0 }, left: [], updated: { pages: 0, rows: 0 }, unchanged: 0 } });
    s.failures.delete("get");
    expect((await screen.findByTestId("import-made")).textContent).toContain("3 pages");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a refusal alone when it follows a lost connection", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 2, done: 0 } })]);
    s.failures.set("get", new ImportError(0, "Can't reach the server."));
    await screen.findByText(/Still checking/);
    s.failures.set("get", new ImportError(404, "import not found"));
    await screen.findByText("import not found");
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["import not found"]);
  });

  it.each(["an answer", "a failure"])("ignores %s that arrives after the import was cancelled", async (kind) => {
    const s = setup([view({ state: "writing", progress: { batches: 2, done: 0 } })]);
    await screen.findByTestId("import-progress");
    const held: { resolve: (job: JobView) => void; reject: (error: Error) => void }[] = [];
    s.imports.get = () => new Promise((resolve, reject) => void held.push({ resolve, reject }));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel the import" }));
    await screen.findByText(/Cancelled by the member/);
    await act(async () => {
      if (kind === "an answer") held[0]!.resolve(view({ state: "writing", progress: { batches: 2, done: 0 } }));
      else held[0]!.reject(new ImportError(0, "Can't reach the server."));
    });
    expect(screen.queryByText(/Writing part/)).toBeNull();
    expect(screen.queryByText(/Still checking/)).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(held).toHaveLength(1);
  });

  it("stops checking, and drops its note, when the import is cancelled or the screen is left while the server can't be reached", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 2, done: 0 } })]);
    s.failures.set("get", new ImportError(0, "Can't reach the server."));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel the import" }));
    await waitFor(() => expect(screen.queryByText(/Still checking/)).toBeNull());
    const asked = s.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(s.calls.length).toBe(asked);
    cleanup();
    const left = setup([view({ state: "reading" })]);
    left.failures.set("get", new ImportError(0, "Can't reach the server."));
    await screen.findByRole("alert");
    cleanup();
    const then = left.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(left.calls.length).toBe(then);
  });
});

describe("edge cases", () => {
  it("shows a re-import with nothing edited and nothing kept, and a result that updated nothing", async () => {
    const quiet = { ...AGAIN, databases: [], reimport: { ...AGAIN.reimport!, edited: [], left: [], changed: { pages: 0, rows: 0 }, added: { pages: 0, databases: 0, rows: 0 } } };
    const s = setup([view({ state: "ready", preview: quiet })]);
    expect((await screen.findByTestId("reimport-line")).textContent).toBe("This export was imported before: nothing changed; 5 unchanged.");
    expect(screen.queryByRole("list", { name: "Changed here and in the export" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Kept as they are" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText(/Writing part/);
    expect(steps(s.calls).at(-1)).toBe("start {}");
    s.set("j_1", { state: "done", result: { counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, left: [], updated: { pages: 0, rows: 0 }, unchanged: 5 } });
    expect((await screen.findByTestId("import-updated")).textContent).toBe("Updated nothing; 5 unchanged.");
  });

  it("picks the import to show: an open one first, else the member's latest not put away", () => {
    const open = view({ id: "j_open", mine: false, state: "writing" });
    const mineDone = view({ id: "j_mine", state: "failed" });
    const theirsDone = view({ id: "j_theirs", mine: false, state: "done" });
    expect(shownJob([mineDone, open], null)).toBe(open);
    expect(shownJob([theirsDone, mineDone], null)).toBe(mineDone);
    expect(shownJob([mineDone], "j_mine")).toBeNull();
    expect(shownJob([theirsDone], null)).toBeNull();
    expect(shownJob([], null)).toBeNull();
  });

  it("keeps what was put away on the device, and carries on where storage refuses", () => {
    const held = new Map<string, string>();
    const kept = deviceMemory({ getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, v) });
    expect(kept.get()).toBeNull();
    kept.set("j_1");
    expect(kept.get()).toBe("j_1");
    const refusing = deviceMemory({
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => refusing.set("j_1")).not.toThrow();
    expect(refusing.get()).toBeNull();
    const none = deviceMemory(null);
    none.set("x");
    expect(none.get()).toBeNull();
  });

  it("takes files dropped on the zone as picked ones", async () => {
    setup();
    fireEvent.dragOver(await screen.findByTestId("import-drop"));
    expect(screen.getByTestId("import-drop").className).toBe("drop-zone over");
    fireEvent.dragLeave(screen.getByTestId("import-drop"));
    fireEvent.drop(screen.getByTestId("import-drop"), { dataTransfer: { items: [], files: files(["Ünïcode 日本.md", "# 日本"]) } });
    expect((await screen.findByTestId("import-picked")).textContent).toContain("Ünïcode 日本.md");
    expect(screen.getByLabelText(/Name of this export/)).toHaveProperty("value", "Ünïcode 日本");
  });

  it("needs a name before uploading, and lets the member choose other files", async () => {
    setup();
    await pick(["a.md", "a"]);
    fireEvent.change(screen.getByLabelText(/Name of this export/), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Upload and read" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Choose other files" }));
    expect(screen.getByTestId("import-drop")).toBeTruthy();
  });

  it("ignores an empty pick", async () => {
    setup();
    fireEvent.change(await screen.findByTestId("import-files"), { target: { files: [] } });
    expect(screen.queryByTestId("import-picked")).toBeNull();
  });

  it("shows a preview with no tables or report, and a result with nothing listed", async () => {
    const s = setup([view({ state: "ready", preview: { counts: { pages: 1, databases: 0, attachments: 0 }, databases: [], ignored: [{ path: ".DS_Store", why: "system file" }] } })]);
    await screen.findByRole("button", { name: "Start the import" });
    expect(screen.queryByRole("region", { name: "Tables" })).toBeNull();
    expect(screen.queryByRole("region", { name: "What we found" })).toBeNull();
    expect(screen.getByText("Not imported: 1 system file.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start the import" }));
    await screen.findByText(/Writing part/);
    expect(steps(s.calls).at(-1)).toBe("start {}");
    s.set("j_1", { state: "done", result: { counts: { pages: 1, databases: 0, rows: 0, attachments: 0 }, left: [] } });
    await screen.findByText(/^Added 1 page/);
    expect(screen.queryByRole("list", { name: "Not imported" })).toBeNull();
  });

  it("doesn't show the choices of a column used for row titles", async () => {
    setup([view({ state: "ready", preview: PREVIEW })]);
    const table = await screen.findByRole("region", { name: "costs" });
    expect(within(table).queryByLabelText("Item reads as")).toBeNull();
    fireEvent.change(within(table).getByLabelText("Row titles from"), { target: { value: "1" } });
    expect(within(table).getByLabelText("Item reads as")).toBeTruthy();
    expect(within(table).queryByLabelText("Price reads as")).toBeNull();
  });

  it("stops an upload when the screen closes", async () => {
    const s = fake();
    let release = () => {};
    s.imports.piece = async (_id, _path, offset, _size, piece) => {
      s.calls.push("piece");
      await new Promise<void>((resolve) => (release = resolve));
      return offset + piece.size;
    };
    const { unmount } = render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} />);
    await pick(["a.md", "a"], ["b.md", "b"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await waitFor(() => expect(s.calls).toContain("piece"));
    unmount();
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.calls.filter((c) => c === "piece")).toHaveLength(1);
    expect(s.calls.some((c) => c.startsWith("read"))).toBe(false);
  });

  it("shows upload progress while the pieces go", async () => {
    const s = fake();
    let release = () => {};
    s.imports.piece = async (_id, _path, offset, _size, piece) => {
      await new Promise<void>((resolve) => (release = resolve));
      return offset + piece.size;
    };
    render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} />);
    await pick(["a.md", "abc"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    expect((await screen.findByTestId("import-progress")).textContent).toMatch(/^Uploading 0 bytes of 3 bytes\. Keep this tab open/);
    release();
    await screen.findByText("Reading your export…");
  });
});
