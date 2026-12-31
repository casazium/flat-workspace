// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ImportError, type Imports, type JobView, type Look, type Preview } from "./client.ts";
import { deviceMemory, ImportScreen, shownJob, type Place, type Remembered } from "./ImportScreen.tsx";

/** The import screen (M4 PR 3; decision 0062) against a job server held in memory. */
afterEach(() => {
  cleanup();
  // Which step was looked at lives in the browser's history, which outlives a test.
  history.replaceState(null, "");
});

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
  canTakeBack: false,
  takenBack: null,
  ...over,
});

/** What taking an import back would do, unless a test says otherwise. */
const LOOK: Look = {
  goes: { pages: 38, databases: 1, rows: 20 },
  stayed: 2,
  stays: [
    { id: "p_plan", title: "Plan", kind: "page", why: "words" },
    { id: "p_blank", title: "", kind: "page", why: "holds" },
  ],
  trashed: 0,
};

/** A job server in memory: each call is logged, and a test moves the job along with `set`. */
function fake(existing: JobView[] = []) {
  const jobs = new Map(existing.map((j) => [j.id, j]));
  const calls: string[] = [];
  const failures = new Map<string, Error>();
  const looks = new Map<string, Look>();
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
    choose: async (id, databases, beside) => {
      calls.push(`choose ${JSON.stringify(databases)}${beside.length === 0 ? "" : ` beside ${JSON.stringify(beside)}`}`);
      fail("choose");
      return { databases: databases as never, beside: [...beside] };
    },
    start: async (id, databases, beside = []) => (calls.push(`start ${JSON.stringify(databases)}${beside.length === 0 ? "" : ` beside ${JSON.stringify(beside)}`}`), fail("start"), update(id, { state: "writing", progress: { batches: 2, done: 0 } })),
    cancel: async (id) => (calls.push(`cancel ${id}`), fail("cancel"), update(id, { state: "cancelled", problem: "Cancelled by the member who started it." })),
    lookBack: async (id) => (calls.push(`look ${id}`), fail("look"), looks.get(id) ?? LOOK),
    takeBack: async (id) => (calls.push(`back ${id}`), fail("back"), update(id, { canTakeBack: false, takenBack: { at: "2026-12-25T00:00:00.000Z", ...(looks.get(id) ?? LOOK).goes, stayed: (looks.get(id) ?? LOOK).stayed } })),
  };
  return { imports, calls, failures, looks, set: update, jobs };
}

/** What was asked of the server but for the checks on a timer and the choices saved on the way: on a slow machine any number come before a test looks. */
const steps = (calls: readonly string[]) => calls.filter((c) => !c.startsWith("get ") && !c.startsWith("choose "));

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
  const invited: string[] = [];
  const putAway = over.putAway ?? memory();
  render(<ImportScreen imports={server.imports} places={over.places ?? PLACES} manager={over.manager ?? false} openPage={(id) => opened.push(id)} invite={() => invited.push("invite")} pollMs={5} wait={async () => {}} putAway={putAway} />);
  return { ...server, opened, invited };
}

const files = (...names: [string, string][]) => names.map(([name, text]) => new File([text], name));
/** On to the files, for the member alone unless a test says otherwise. */
const toFiles = async (who: RegExp = /^Just me/) => {
  fireEvent.click(await screen.findByLabelText(who));
  fireEvent.click(screen.getByRole("button", { name: "Next: your files" }));
  await screen.findByTestId("import-drop");
};
const toTables = async () => fireEvent.click(await screen.findByRole("button", { name: "Next: your tables" }));
const START = { name: /start the import$/i };
const pick = async (...names: [string, string][]) => {
  await waitFor(() => expect(screen.queryByTestId("import-files") ?? screen.queryByRole("button", { name: "Next: your files" })).toBeTruthy());
  if (screen.queryByTestId("import-files") === null) await toFiles();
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
    await screen.findByText(/^Reading your files…/);
    expect(steps(s.calls).slice(1)).toEqual(['create {"destination":"private","sourceKey":"Team export"}', "piece costs.csv 0/17", "piece notes.md 0/7", "read j_new"]);

    s.set("j_new", { state: "ready", preview: PREVIEW });
    await screen.findByRole("region", { name: "What we found" });
    expect(screen.getByText("100% carries over exactly")).toBeTruthy();
    await toTables();
    const table = screen.getByRole("region", { name: "costs" });
    // Price might read better another way; its samples show the reading once chosen.
    const price = within(table).getByRole("row", { name: /Price/ });
    expect(within(price).getByText("check")).toBeTruthy();
    fireEvent.change(within(table).getByLabelText("Price reads as"), { target: { value: "number-comma" } });
    expect(price.textContent).toContain("1.234,50 € → 1,234.5");
    expect(price.textContent).toContain("n/a → (empty)");
    expect(within(price).queryByText("check")).toBeNull();
    fireEvent.change(within(table).getByLabelText("Row titles from"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText("Getting started…");
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"d1":{"title":null,"columns":{"0":"text","1":"number-comma","2":"number"}}}');

    s.set("j_new", { progress: { batches: 2, done: 1 } });
    await screen.findByText("Moved part 1 of 2");
    s.set("j_new", { state: "done", result: { counts: { pages: 1, databases: 1, rows: 2, attachments: 0 }, left: [], top: [{ id: "p_team", title: "Team", kind: "page" }, { id: "p_db", title: "costs", kind: "database" }] } });
    await screen.findByText("Added 1 page, 1 database with 2 rows and 0 files.");
    fireEvent.click(screen.getByRole("link", { name: "costs" }));
    expect(s.opened).toEqual(["p_db"]);
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    expect(await screen.findByRole("heading", { name: "Where it goes" })).toBeTruthy();
  });

  it("asks who the pages are for first, and offers the pages of that section to put them under", async () => {
    const s = setup();
    // Trying it out comes first, and nobody else sees it.
    expect(await screen.findByLabelText(/^Just me/)).toHaveProperty("checked", true);
    expect(screen.queryByTestId("import-files")).toBeNull();
    const under = () => screen.getByLabelText(/^Put them/) as HTMLSelectElement;
    expect([...under().options].map((o) => o.text)).toEqual(["at the top of my Private pages", "under Notes"]);
    fireEvent.click(screen.getByLabelText(/^The team/));
    expect([...under().options].map((o) => o.text)).toEqual(["at the top level of the workspace", "under Projects"]);
    fireEvent.change(under(), { target: { value: "p_projects" } });
    expect(screen.getByLabelText(/^The team/)).toHaveProperty("checked", true);
    fireEvent.click(screen.getByRole("button", { name: "Next: your files" }));
    expect(await screen.findByText("These pages go under “Projects”.")).toBeTruthy();
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText(/^Reading your files…/);
    expect(s.calls[1]).toBe('create {"destination":"page","parentId":"p_projects","sourceKey":"a"}');
    expect(screen.getByText(/under “Projects”/)).toBeTruthy();

    cleanup();
    history.replaceState(null, "");
    const t = setup();
    fireEvent.change(await screen.findByLabelText(/^Put them/), { target: { value: "p_mine" } });
    expect(screen.getByLabelText(/^Just me/)).toHaveProperty("checked", true);
    fireEvent.change(under(), { target: { value: "" } });
    await pick(["b.md", "b"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText(/in your Private pages/);
    expect(t.calls[1]).toBe('create {"destination":"private","sourceKey":"b"}');
  });

  it("shows an import still running after the tab was closed, and follows it to the end", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 3, done: 1 } }), view({ id: "j_old", state: "done" })]);
    await screen.findByText("Moved part 1 of 3");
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
    expect(await screen.findByRole("heading", { name: "Where it goes" })).toBeTruthy();
  });

  it("carries on an upload cut short: the same files again send only the rest", async () => {
    const s = setup([view({ files: { count: 1, bytes: 10, received: 4, incomplete: [{ path: "a.md", size: 10, received: 4 }] } })]);
    await screen.findByText(/4 bytes of 10 bytes arrived/);
    await pick(["a.md", "0123456789"]);
    await screen.findByText(/^Reading your files…/);
    expect(steps(s.calls)).toEqual(["list", "piece a.md 0/10", "read j_1"]);
  });

  it("shows another member's import, which an owner or admin may cancel", async () => {
    setup([view({ mine: false, state: "ready", preview: PREVIEW })]);
    await screen.findByText(/Waiting for the member who started it/);
    expect(screen.getByText(/started by another member/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel the import" })).toBeNull();
    expect(screen.queryByRole("button", START)).toBeNull();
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
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText(/^Getting started…/);
    expect(steps(s.calls).at(-1)).toBe("start {}");
  });

  it("shows what importing an export again will do, and starts with the edited pages to import beside", async () => {
    const s = setup([view({ state: "ready", preview: AGAIN })]);
    expect((await screen.findByTestId("reimport-line")).textContent).toBe("This export was imported before: 2 pages changed, 1 new page, 2 new rows; 5 unchanged.");
    // New pages go where this import does, which needn't be where the others are.
    expect(screen.getByText("What's new goes at the top level of the workspace. What was imported before is updated where it is now.")).toBeTruthy();
    const edited = screen.getByRole("list", { name: "Changed here and in the export" });
    expect(within(edited).getAllByRole("checkbox")).toHaveLength(2);
    expect(edited.textContent).toContain("Import Team/blank.md again beside it");
    fireEvent.click(within(edited).getByLabelText(/Plan/));
    fireEvent.click(within(edited).getByLabelText(/blank/));
    fireEvent.click(within(edited).getByLabelText(/blank/));
    // Two notes on the same file, both shown.
    expect(within(screen.getByRole("list", { name: "Kept as they are" })).getAllByRole("listitem")).toHaveLength(2);
    await toTables();
    // The table imported before: row titles and its old columns as they were; the new column may be chosen.
    const table = screen.getByRole("region", { name: "costs" });
    expect(within(table).queryByLabelText("Row titles from")).toBeNull();
    expect(table.textContent).toContain("Row titles: as before.");
    expect(within(table).queryByLabelText("Price reads as")).toBeNull();
    expect(within(table).getByRole("row", { name: /Price/ }).textContent).toContain("Number (as before)");
    expect(within(table).queryByText("check")).toBeTruthy();
    fireEvent.change(within(table).getByLabelText("Desk reads as"), { target: { value: "number" } });
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText(/^Getting started…/);
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"d1":{"columns":{"0":"text","3":"number"}},"f1":{"columns":{"0":"text"},"as":"database"}} beside ["Team/plan.md"]');
    s.set("j_1", { state: "done", result: { counts: { pages: 1, databases: 0, rows: 2, attachments: 0 }, left: [], updated: { pages: 2, rows: 1 }, unchanged: 5 } });
    expect((await screen.findByTestId("import-updated")).textContent).toBe("Updated 2 pages and 1 row; 5 unchanged.");
  });

  it("offers a folder of pages sharing fields as a database or as pages", async () => {
    const s = setup([view({ state: "ready", preview: { ...AGAIN, reimport: undefined as never, databases: [AGAIN.databases[1]!] } })]);
    await toTables();
    const folder = await screen.findByRole("region", { name: "Books" });
    expect(folder.textContent).toContain("a folder of 2 pages");
    expect(folder.textContent).toContain("Row titles: the pages' titles.");
    expect(within(folder).getByLabelText(/author reads as/)).toBeTruthy();
    fireEvent.click(within(folder).getByLabelText(/^pages/));
    expect(within(folder).queryByLabelText(/author reads as/)).toBeNull();
    expect(within(folder).queryByText(/Row titles/)).toBeNull();
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText(/^Getting started…/);
    expect(s.calls.find((c) => c.startsWith("start"))).toBe('start {"f1":{"columns":{"0":"text"},"as":"pages"}}');
  });
});

describe("positive", () => {
  it("says how many links between pages work, once the report counts them", async () => {
    const s = setup();
    await pick(["notes.md", "# Notes"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText(/^Reading your files…/);
    const check = PREVIEW.check!;
    s.set("j_new", { state: "ready", preview: { ...PREVIEW, check: { ...check, summary: { ...check.summary, links: { working: 3, broken: 0 } } } } });
    const found = await screen.findByRole("region", { name: "What we found" });
    expect(found.textContent).toContain("All 3 links between pages work.");
  });
});

describe("negative", () => {
  it("keeps a folder imported before as it was: its choice can't be changed", async () => {
    setup([view({ state: "ready", preview: { ...AGAIN, databases: [{ ...AGAIN.databases[1]!, fixed: true, choice: { ...AGAIN.databases[1]!.choice, as: "pages" } }] } })]);
    fireEvent.click(await screen.findByRole("button", { name: "See how your tables will read" }));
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
    await toTables();
    fireEvent.click(await screen.findByRole("button", START));
    expect((await screen.findByRole("alert")).textContent).toBe("costs: Price can be text, number-comma");
    expect(screen.getByRole("button", START)).toBeTruthy();
  });

  it("shows the form, with the reason, when the imports can't be listed", async () => {
    const s = fake();
    s.failures.set("list", new ImportError(0, "Can't reach the server."));
    render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} invite={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Can't reach the server.");
    // With no pages to put them under, it isn't asked.
    expect(screen.getByLabelText(/^Just me/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Put them/)).toBeNull();
  });

  it("shows a table that won't be imported, and why", async () => {
    setup([view({ state: "ready", preview: { ...PREVIEW, databases: [{ ...PREVIEW.databases[0]!, refused: "it has 60000 rows; a database holds at most 50000" }] } })]);
    const refused = await screen.findByRole("region", { name: "Tables that won't be imported" });
    expect(within(refused).getByRole("listitem").textContent).toBe("costs: it has 60000 rows; a database holds at most 50000.");
    // Nothing of it to decide, so there's no step for it.
    expect(screen.queryByRole("button", { name: /your tables/ })).toBeNull();
    expect(screen.getByRole("button", START)).toBeTruthy();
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
    await toFiles();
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
    expect(screen.getByTestId("import-progress").textContent).toBe("Getting started…");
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
    expect(screen.queryByText(/^Getting started…/)).toBeNull();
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
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText(/^Getting started…/);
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
    await toFiles();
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
    await toFiles();
    fireEvent.change(await screen.findByTestId("import-files"), { target: { files: [] } });
    expect(screen.queryByTestId("import-picked")).toBeNull();
  });

  it("shows a preview with no tables or report, and a result with nothing listed", async () => {
    const s = setup([view({ state: "ready", preview: { counts: { pages: 1, databases: 0, attachments: 0 }, databases: [], ignored: [{ path: ".DS_Store", why: "system file" }] } })]);
    await screen.findByRole("button", START);
    expect(screen.queryByRole("region", { name: "Tables" })).toBeNull();
    expect(screen.queryByRole("region", { name: "What we found" })).toBeNull();
    expect(screen.getByText("Not imported: 1 system file.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText(/^Getting started…/);
    expect(steps(s.calls).at(-1)).toBe("start {}");
    s.set("j_1", { state: "done", result: { counts: { pages: 1, databases: 0, rows: 0, attachments: 0 }, left: [] } });
    await screen.findByText(/^Added 1 page/);
    expect(screen.queryByRole("list", { name: "Not imported" })).toBeNull();
  });

  it("doesn't show the choices of a column used for row titles", async () => {
    setup([view({ state: "ready", preview: PREVIEW })]);
    await toTables();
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
    const { unmount } = render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} invite={() => {}} />);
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
    render(<ImportScreen imports={s.imports} places={[]} manager={false} openPage={() => {}} invite={() => {}} />);
    await pick(["a.md", "abc"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    expect((await screen.findByTestId("import-progress")).textContent).toMatch(/^Uploading 0 bytes of 3 bytes\. Keep this tab open/);
    release();
    await screen.findByText(/^Reading your files…/);
  });
});

/** A finished import that can be taken back. */
const FINISHED = view({ id: "j_done", state: "done", canTakeBack: true, result: { counts: { pages: 40, databases: 1, rows: 20, attachments: 0 }, left: [], top: [{ id: "p_top", title: "Top", kind: "page" }] } });
const takeBack = async () => fireEvent.click(await screen.findByRole("button", { name: "Take this import back" }));
const lines = async () => (await screen.findByTestId("import-back-lines")).textContent;

describe("positive", () => {
  it("says what goes and what stays before asking, then what went (decision 0154)", async () => {
    const s = setup([FINISHED]);
    await takeBack();
    expect(await lines()).toBe("38 pages and 1 database with 20 rows go to the trash.2 stay, because of changes made after the import.");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("import-back-lines")));
    expect(within(screen.getByRole("list", { name: "What stays" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual(["Plan: its text was changed", "Untitled: something inside it stays"]);
    expect(screen.getByText("Nothing is deleted for good: you can restore it from the trash. Any files it brought still count toward your storage while they're there.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Take this import back?" })).toBeTruthy();
    expect(s.calls).not.toContain("back j_done");
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(s.opened).toEqual(["p_plan"]);
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    expect((await screen.findByTestId("import-taken-back")).textContent).toBe("38 pages and 1 database with 20 rows went to the trash. 2 stayed, because of changes made after the import.");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("import-taken-back")));
    expect(screen.getByText(/^To undo this, restore a page from the trash.*aren't added twice\.$/)).toBeTruthy();
    expect(screen.getByTestId("import-progress").textContent).toBe("This import was taken back.");
    // Its links led to pages that are in the trash now.
    expect(screen.queryByRole("link", { name: "Top" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Take this import back" })).toBeNull();
    expect(s.calls.filter((c) => c === "back j_done")).toHaveLength(1);
  });

  it("offers it for a cancelled import and a failed one", async () => {
    for (const state of ["cancelled", "failed"] as const) {
      setup([view({ id: "j_x", state, problem: "It stopped.", canTakeBack: true })]);
      expect(await screen.findByRole("button", { name: "Take this import back" })).toBeTruthy();
      cleanup();
    }
  });

  it("lists earlier imports that can be taken back, a member's among them, and opens one", async () => {
    const theirs = { ...FINISHED, id: "j_theirs", mine: false, sourceKey: "Handbook", destination: "private" as const };
    const putAway = memory("j_done");
    const s = setup([FINISHED, theirs, view({ id: "j_kept", state: "done", sourceKey: "Old" })], { putAway, manager: true });
    const list = await screen.findByRole("region", { name: "Earlier imports" });
    const items = within(list).getAllByRole("listitem").map((l) => l.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^Team, .*1[01].*:\d\d.*, at the top level of the workspace$/);
    expect(items[1]).toMatch(/^Handbook, .*:\d\d.*, in your Private pages, by another member$/);
    fireEvent.click(within(list).getByRole("button", { name: /^Handbook, / }));
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    await screen.findByTestId("import-taken-back");
    // Back to the form: it's off the list, and the member's own put-away import stays put away.
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Earlier imports" })).getAllByRole("listitem")).toHaveLength(1));
    expect(putAway.value()).toBe("j_done");
    expect(s.calls).toContain("back j_theirs");
  });
});

describe("negative", () => {
  it("doesn't offer what the server says can't be taken back, or a server from before doesn't mention", async () => {
    const { canTakeBack: _c, takenBack: _t, ...before } = FINISHED;
    for (const job of [{ ...FINISHED, canTakeBack: false }, before]) {
      setup([job]);
      await screen.findByTestId("import-made");
      expect(screen.queryByRole("button", { name: "Take this import back" })).toBeNull();
      expect(screen.queryByTestId("import-taken-back")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
      await screen.findByRole("heading", { name: "Where it goes" });
      expect(screen.queryByRole("region", { name: "Earlier imports" })).toBeNull();
      cleanup();
    }
  });

  it("does nothing when the member keeps it", async () => {
    const s = setup([FINISHED]);
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Keep the import" }));
    expect(screen.queryByTestId("import-back-lines")).toBeNull();
    expect(screen.getByRole("button", { name: "Take this import back" })).toBeTruthy();
    expect(s.calls.filter((c) => c.startsWith("back"))).toEqual([]);
  });

  it("says why it couldn't look, and can look again", async () => {
    const s = setup([FINISHED]);
    s.failures.set("look", new ImportError(0, "Can't reach the server."));
    await takeBack();
    expect((await screen.findByRole("alert")).textContent).toBe("Can't reach the server.");
    s.failures.clear();
    await takeBack();
    await lines();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("looks again before asking again when taking it back was refused", async () => {
    const s = setup([FINISHED]);
    await takeBack();
    await lines();
    s.failures.set("back", new ImportError(409, "Someone is changing these pages now, so nothing was taken back."));
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/nothing was taken back/);
    expect(screen.queryByTestId("import-back-lines")).toBeNull();
    s.looks.set("j_done", { ...LOOK, goes: { pages: 1, databases: 0, rows: 0 }, stayed: 0, stays: [] });
    await takeBack();
    expect(await lines()).toBe("1 page goes to the trash.");
    expect(screen.queryByRole("list", { name: "What stays" })).toBeNull();
  });

  it("offers no button when everything was changed, only what stays", async () => {
    const s = setup([FINISHED]);
    s.looks.set("j_done", { ...LOOK, goes: { pages: 0, databases: 0, rows: 0 } });
    await takeBack();
    expect(await lines()).toMatch(/^There's nothing to take back/);
    expect(screen.queryByRole("button", { name: "Move to the trash" })).toBeNull();
    expect(screen.queryByText(/still count toward your storage/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("import-back-lines")).toBeNull();
  });
});

describe("edge cases", () => {
  it("sends it once however often it's pressed, and says it's working", async () => {
    const s = setup([FINISHED]);
    const takes = s.imports.takeBack;
    let release = () => {};
    s.imports.takeBack = async (id) => (await new Promise<void>((resolve) => (release = resolve)), takes(id));
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    const busy = await screen.findByRole("button", { name: "Moving to the trash…" });
    expect(busy).toHaveProperty("disabled", true);
    fireEvent.click(busy);
    release();
    await screen.findByTestId("import-taken-back");
    expect(s.calls.filter((c) => c === "back j_done")).toHaveLength(1);
  });

  it("counts what stays beyond the names it's given, as pages private to someone else", async () => {
    const s = setup([FINISHED]);
    s.looks.set("j_done", { ...LOOK, stayed: 1_203 });
    await takeBack();
    await lines();
    expect(screen.getByRole("list", { name: "What stays" }).lastElementChild!.textContent).toBe("and 1,201 more");
  });

  it("forgets what it was asked about one import when another is opened", async () => {
    setup([FINISHED, { ...FINISHED, id: "j_two", sourceKey: "Two" }]);
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Two, / }));
    expect(screen.queryByTestId("import-back-lines")).toBeNull();
  });

  it("keeps the list it had when the imports can't be listed again", async () => {
    const s = setup([FINISHED]);
    await screen.findByTestId("import-made");
    s.failures.set("list", new ImportError(0, "Can't reach the server."));
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    await screen.findByRole("heading", { name: "Where it goes" });
    expect(within(screen.getByRole("region", { name: "Earlier imports" })).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("positive", () => {
  it("keeps whoever uses a keyboard where they were at each step", async () => {
    setup([FINISHED]);
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Keep the import" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Take this import back" })));
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Where it goes" })));
    screen.getByLabelText(/^The team/).focus();
    fireEvent.click(screen.getByRole("button", { name: /^Team, / }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Look it over" })));
  });
});

describe("negative", () => {
  it("shows it taken back when only the answer was lost, or someone else did it meanwhile", async () => {
    const s = setup([FINISHED]);
    await takeBack();
    await lines();
    s.set("j_done", { canTakeBack: false, takenBack: { at: "2026-12-25T00:00:00.000Z", pages: 3, databases: 0, rows: 0, stayed: 0 } });
    s.failures.set("back", new ImportError(0, "Can't reach the server."));
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    expect((await screen.findByTestId("import-taken-back")).textContent).toBe("3 pages went to the trash.");
    expect(screen.queryByRole("button", { name: "Take this import back" })).toBeNull();
    expect(screen.queryByTestId("import-made")).toBeNull();
  });

  it("doesn't go on saying that what a cancelled import wrote is kept, once it was taken back", async () => {
    setup([view({ id: "j_x", state: "cancelled", problem: "Cancelled. Anything written before it stopped is kept.", canTakeBack: true })]);
    await takeBack();
    await lines();
    expect(screen.getByText(/is kept\.$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    await screen.findByTestId("import-taken-back");
    expect(screen.queryByText(/is kept\.$/)).toBeNull();
  });

  it("drops an old problem when an earlier import is opened", async () => {
    const s = setup([FINISHED], { putAway: memory("j_done") });
    s.failures.set("create", new ImportError(403, "You can't import here."));
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText("You can't import here.");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Team, / }));
    expect(screen.queryByText("You can't import here.")).toBeNull();
  });
});

describe("edge cases", () => {
  it("leaves the member where they went when the answer comes late, and takes it off the list", async () => {
    const s = setup([FINISHED]);
    const takes = s.imports.takeBack;
    let release = () => {};
    s.imports.takeBack = async (id) => (await new Promise<void>((resolve) => (release = resolve)), takes(id));
    s.imports.list = async () => [FINISHED];
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    expect(screen.getByRole("button", { name: "Keep the import" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    await pick(["mine.md", "# Mine"]);
    await act(async () => release());
    expect(screen.getByTestId("import-picked").textContent).toMatch(/mine\.md/);
    expect(screen.queryByTestId("import-taken-back")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("heading", { name: "Where it goes" });
    expect(screen.queryByRole("region", { name: "Earlier imports" })).toBeNull();
  });

  it("says it's checking while it looks, and looks once", async () => {
    const s = setup([FINISHED]);
    const looks = s.imports.lookBack;
    let release = () => {};
    s.imports.lookBack = async (id) => (await new Promise<void>((resolve) => (release = resolve)), looks(id));
    await takeBack();
    const busy = screen.getByRole("button", { name: "Checking…" });
    expect(busy).toHaveProperty("disabled", true);
    fireEvent.click(busy);
    release();
    await lines();
    expect(s.calls.filter((c) => c === "look j_done")).toHaveLength(1);
  });

  it("keeps the latest result put away after an older import of the member's own was opened", async () => {
    const putAway = memory("j_done");
    setup([FINISHED, { ...FINISHED, id: "j_older", sourceKey: "Older" }], { putAway });
    fireEvent.click(await screen.findByRole("button", { name: /^Older, / }));
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    expect(putAway.value()).toBe("j_done");
  });

  it("puts away an import made since the list was read", async () => {
    const putAway = memory("j_done");
    const s = setup([FINISHED], { putAway });
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await screen.findByText(/^Reading your files…/);
    s.set("j_new", { state: "done", result: { counts: { pages: 1, databases: 0, rows: 0, attachments: 0 }, left: [] } });
    await screen.findByTestId("import-made");
    fireEvent.click(screen.getByRole("button", { name: "Import another export" }));
    expect(putAway.value()).toBe("j_new");
  });
});

/** The six steps (docs/design/guided-import.md, part 3; decision 0198). */
const READY = view({ state: "ready", preview: PREVIEW });
const heading = (name: string) => screen.findByRole("heading", { level: 2, name });
const now = () => within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem").filter((l) => l.getAttribute("aria-current") === "step");
/** As the browser does for Back and Forward: the entry is current, then the page is told. */
const travel = (state: unknown) =>
  act(async () => {
    history.replaceState(state, "");
    dispatchEvent(new PopStateEvent("popstate", { state }));
  });
const COUNTS = { pages: 3, databases: 1, rows: 2, attachments: 0 };
const worth = (id: string, title: string, over = {}) => ({ id, title, kind: "page" as const, links: 0, tables: 0, changed: 0, rows: 0, ...over });

describe("positive", () => {
  it("goes through six steps, one at a time, saying which this is and taking the keyboard to each", async () => {
    const s = setup();
    await heading("Where it goes");
    expect(document.activeElement).toBe(document.body);
    const at = async (n: number, name: string) => {
      const h = await heading(name);
      expect(now().map((l) => l.textContent)).toEqual([`${n}${name}`]);
      await waitFor(() => expect(document.activeElement).toBe(h));
    };
    await toFiles();
    await at(2, "Bring your files");
    expect(screen.getByRole("link", { name: "Check it first, without uploading" }).getAttribute("href")).toBe("/check/");
    await pick(["costs.csv", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await at(3, "What we found");
    s.set("j_new", { state: "ready", preview: PREVIEW });
    await toTables();
    await at(4, "Your tables");
    fireEvent.click(screen.getByRole("button", START));
    await at(5, "Moving");
    s.set("j_new", { state: "done", result: { counts: COUNTS, left: [] } });
    await at(6, "Look it over");
  });

  it("saves each choice as it's made, and shows them when the import is opened again", async () => {
    const s = setup([READY]);
    await toTables();
    fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value: "number-comma" } });
    expect((await screen.findByTestId("import-saved")).textContent).toBe("Your choices are saved.");
    expect(s.calls.filter((c) => c.startsWith("choose"))).toEqual(['choose {"d1":{"title":0,"columns":{"0":"text","1":"number-comma","2":"number"}}}']);
    cleanup();
    history.replaceState(null, "");
    setup([{ ...READY, draft: { databases: { d1: { title: 0, columns: ["inferred", "number-comma", "text"] } }, beside: [] } }]);
    await toTables();
    expect(screen.getByLabelText("Price reads as")).toHaveProperty("value", "number-comma");
    expect(screen.getByLabelText("Qty reads as")).toHaveProperty("value", "text");
  });

  it("saves which edited pages to import beside, and shows them ticked again", async () => {
    const s = setup([view({ state: "ready", preview: AGAIN })]);
    fireEvent.click(await screen.findByLabelText(/Plan/));
    await screen.findByTestId("import-saved");
    expect(s.calls.find((c) => c.startsWith("choose"))).toMatch(/ beside \["Team\/plan\.md"\]$/);
    cleanup();
    history.replaceState(null, "");
    setup([view({ state: "ready", preview: AGAIN, draft: { databases: {}, beside: ["Team/blank.md"] } })]);
    expect(await screen.findByLabelText(/blank/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Plan/)).toHaveProperty("checked", false);
  });

  it("folds away the tables that read clearly, and asks only about the others", async () => {
    const clear = { ...PREVIEW.databases[0]!, id: "d2", name: "stock", columns: [PREVIEW.databases[0]!.columns[0]!, PREVIEW.databases[0]!.columns[2]!] };
    setup([view({ state: "ready", preview: { ...PREVIEW, databases: [clear, PREVIEW.databases[0]!] } })]);
    await toTables();
    expect(screen.getByText(/^One table has something to decide/)).toBeTruthy();
    const rest = screen.getByText("One more table reads clearly").closest("details")!;
    expect(rest.open).toBe(false);
    expect(rest.contains(screen.getByLabelText("stock"))).toBe(true);
    expect(rest.contains(screen.getByLabelText("costs"))).toBe(false);
  });

  it("starts from what was found when no table needs deciding, with a way to look at them", async () => {
    const clear = { ...PREVIEW, databases: [{ ...PREVIEW.databases[0]!, columns: [PREVIEW.databases[0]!.columns[0]!, PREVIEW.databases[0]!.columns[2]!] }] };
    setup([view({ state: "ready", preview: clear })]);
    expect(await screen.findByRole("button", { name: "Start the import" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See how your tables will read" }));
    await heading("Your tables");
    expect(screen.getByText(/^Nothing here needs deciding/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "costs" })).toBeTruthy();
  });

  it("shows what to open, why, and what to put right by hand", async () => {
    const result = {
      counts: COUNTS,
      left: [],
      top: [{ id: "p_plan", title: "Plan", kind: "page" as const }],
      look: [worth("p_plan", "Plan", { links: 2 }), worth("p_blank", "")],
      fix: [
        { label: "Pictures that weren't in the export", plain: "Add them again.", count: 4, pages: [{ id: "p_plan", title: "Plan", kind: "page" as const }], files: ["Team/lost.md"], more: 2 },
        { label: "Files too large", plain: null, count: 1, pages: [], files: [], more: 1 },
      ],
    };
    const s = setup([view({ state: "done", result })]);
    const look = await screen.findByRole("list", { name: "Worth opening" });
    expect(within(look).getAllByRole("listitem").map((l) => l.textContent)).toEqual(["Plan 2 links to other pages", "Untitled"]);
    const fix = screen.getByRole("list", { name: "To put right by hand" });
    expect(within(fix).getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "Pictures that weren't in the export (4): Add them again. In Plan, Team/lost.md, and 2 more",
      "Files too large (1) In 1 file",
      "Links between tables, formulas and totals: the files hold only their results, so set up again the ones you need.",
    ]);
    fireEvent.click(within(fix).getByRole("link", { name: "Plan" }));
    expect(s.opened).toEqual(["p_plan"]);
    // The whole list is there, folded away.
    expect(screen.getByText("Everything at the top of the import").closest("details")).toHaveProperty("open", false);
  });

  it("offers an owner or admin to invite people once the team can see it", async () => {
    const s = setup([view({ state: "done", result: { counts: COUNTS, left: [] } })], { manager: true });
    fireEvent.click(await screen.findByRole("button", { name: "Invite people" }));
    expect(s.invited).toEqual(["invite"]);
  });

  it("goes from trying it privately to importing it for the team", async () => {
    const s = setup([{ ...FINISHED, destination: "private" }], { manager: true });
    expect(await screen.findByText(/^Happy with it\? Take this one back and import it for the team/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invite people" })).toBeNull();
    await takeBack();
    await lines();
    fireEvent.click(screen.getByRole("button", { name: "Move to the trash" }));
    fireEvent.click(await screen.findByRole("button", { name: "Import it for the team" }));
    await heading("Where it goes");
    expect(screen.getByLabelText(/^The team/)).toHaveProperty("checked", true);
    expect(s.calls).toContain("back j_done");
  });

  it("goes between what was found and the tables with Back and Forward", async () => {
    setup([READY]);
    await heading("What we found");
    const found = history.state;
    await toTables();
    await heading("Your tables");
    const tables = history.state;
    await travel(found);
    await heading("What we found");
    await travel(tables);
    await heading("Your tables");
  });
});

describe("negative", () => {
  it("says a step is over when Back leads to it, and goes on to where the import is", async () => {
    const s = setup();
    await heading("Where it goes");
    const where = history.state;
    await pick(["a.md", "a"]);
    fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
    await heading("What we found");
    await travel(where);
    expect((await screen.findByTestId("import-past")).textContent).toMatch(/^“a” will be put in your Private pages, and its files are uploaded/);
    expect(screen.queryByLabelText(/^Just me/)).toBeNull();
    // It goes on meanwhile, and the button leads to where it is by then.
    s.set("j_new", { state: "writing", progress: { batches: 2, done: 1 } });
    fireEvent.click(await screen.findByRole("button", { name: "Go to “Moving”" }));
    await heading("Moving");
    expect(screen.queryByTestId("import-past")).toBeNull();
    expect(s.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
  });

  it("says when choices couldn't be saved, keeps them, and can try again", async () => {
    const s = setup([READY]);
    s.failures.set("choose", new ImportError(0, "Can't reach the server."));
    await toTables();
    fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value: "number-comma" } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Your choices couldn't be saved \(Can't reach the server\)\. They count if you start/);
    expect(screen.getByLabelText("Price reads as")).toHaveProperty("value", "number-comma");
    s.failures.clear();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("import-saved");
    expect(screen.queryByRole("alert")).toBeNull();
    s.failures.set("choose", new ImportError(500, "no"));
    fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value: "text" } });
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", START));
    await heading("Moving");
    expect(s.calls.find((c) => c.startsWith("start"))).toContain('"1":"text"');
  });

  it("doesn't invite, or offer to import for the team, where that isn't for this member", async () => {
    setup([view({ state: "done", result: { counts: COUNTS, left: [] } })]);
    await screen.findByTestId("import-made");
    expect(screen.queryByRole("button", { name: "Invite people" })).toBeNull();
    cleanup();
    history.replaceState(null, "");
    // Private, and too late to take back.
    setup([view({ state: "done", destination: "private", result: { counts: COUNTS, left: [] } })]);
    await screen.findByTestId("import-made");
    expect(screen.queryByText(/^Happy with it/)).toBeNull();
    cleanup();
    history.replaceState(null, "");
    // Under a Private page is private too.
    setup([{ ...FINISHED, destination: "page", parentId: "p_mine" }], { manager: true });
    expect(await screen.findByText(/^Happy with it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invite people" })).toBeNull();
  });

  it("shows no steps for another member's import, or one that stopped", async () => {
    for (const job of [view({ mine: false, state: "writing" }), view({ state: "failed", problem: "It stopped." })]) {
      setup([job]);
      await screen.findByTestId("import-progress");
      expect(screen.queryByRole("list", { name: "Steps" })).toBeNull();
      cleanup();
    }
  });
});

describe("edge cases", () => {
  it("sends one save at a time, and the newest choices last", async () => {
    const s = setup([READY]);
    const held: (() => void)[] = [];
    const sent: string[] = [];
    s.imports.choose = async (_id, databases) => {
      sent.push(databases["d1"]!.columns[1]!);
      await new Promise<void>((resolve) => held.push(resolve));
      return { databases: {}, beside: [] };
    };
    await toTables();
    const choose = (value: string) => fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value } });
    choose("number-comma");
    choose("text");
    choose("number-comma");
    choose("text");
    expect(sent).toEqual(["number-comma"]);
    await act(async () => held[0]!());
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!());
    await screen.findByTestId("import-saved");
    expect(sent).toEqual(["number-comma", "text"]);
  });

  it("opens again at the tables after a reload there, and where the import is once that's over", async () => {
    setup([READY]);
    await toTables();
    await heading("Your tables");
    cleanup();
    setup([READY]);
    await heading("Your tables");
    cleanup();
    setup([{ ...READY, state: "writing" }]);
    await heading("Moving");
    expect(screen.queryByTestId("import-past")).toBeNull();
  });

  it("keeps the destination over a reload before anything was uploaded, but not a page that's gone", async () => {
    setup();
    fireEvent.click(await screen.findByLabelText(/^The team/));
    fireEvent.change(screen.getByLabelText(/^Put them/), { target: { value: "p_projects" } });
    fireEvent.click(screen.getByRole("button", { name: "Next: your files" }));
    await screen.findByText("These pages go under “Projects”.");
    cleanup();
    setup();
    expect(await screen.findByText("These pages go under “Projects”.")).toBeTruthy();
    cleanup();
    setup([], { places: [] });
    expect(await screen.findByText("These pages go in your Private pages.")).toBeTruthy();
  });

  it("ignores another import's step, and history it didn't write", async () => {
    history.replaceState({ importStep: "tables", importJob: "j_other" }, "");
    setup([READY]);
    await heading("What we found");
    await travel({ scroll: 40 });
    await heading("What we found");
    await travel(null);
    await heading("What we found");
  });

  it("comes back from the tables with the browser's Back, so the two don't pile up", async () => {
    setup([READY]);
    await toTables();
    await heading("Your tables");
    let backs = 0;
    const real = history.back;
    history.back = () => void backs++;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
    } finally {
      history.back = real;
    }
    expect(backs).toBe(1);
    // Opened at the tables from somewhere else, there's nothing of ours to go back to.
    cleanup();
    history.replaceState({ importStep: "tables", importJob: "j_1" }, "");
    setup([READY]);
    await heading("Your tables");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await heading("What we found");
  });

  it("leaves the keyboard where it is when the import moves on while the member is elsewhere", async () => {
    const outside = document.body.appendChild(document.createElement("input"));
    try {
      const s = setup([view({ state: "reading" })]);
      await heading("What we found");
      outside.focus();
      s.set("j_1", { state: "writing" });
      await heading("Moving");
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("tells a screen reader as the import moves on, not at each count", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 3, done: 0 } })]);
    const said = () => screen.getAllByRole("status").map((e) => e.textContent);
    await heading("Moving");
    expect(said()).toEqual(["The import has started."]);
    s.set("j_1", { progress: { batches: 3, done: 2 } });
    await screen.findByText("Moved part 2 of 3");
    expect(said()).toEqual(["The import has started."]);
    s.set("j_1", { state: "done", result: { counts: COUNTS, left: [] } });
    await heading("Look it over");
    expect(said()).toEqual(["The import is done."]);
  });

  it("shows a result from a server that names nothing to open or mend", async () => {
    setup([view({ state: "done", result: { counts: { ...COUNTS, databases: 0 }, left: [], top: [{ id: "p_a", title: "A", kind: "page" }] } })]);
    expect(await screen.findByRole("link", { name: "A" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Worth opening" })).toBeNull();
    expect(screen.queryByRole("list", { name: "To put right by hand" })).toBeNull();
    expect(document.querySelector("details")).toBeNull();
  });
});

/** What the independent review of the steps found (decision 0198). */
const upload = () => fireEvent.click(screen.getByRole("button", { name: "Upload and read" }));
const refusal = new ImportError(409, "this import is cancelled; its choices can't be changed now");

describe("positive", () => {
  it("goes back to the list from an earlier import, and forward to it again", async () => {
    setup([FINISHED], { putAway: memory("j_done") });
    await heading("Where it goes");
    const list = history.state;
    const before = history.length;
    fireEvent.click(screen.getByRole("button", { name: /^Team, / }));
    await heading("Look it over");
    // An entry of its own, so the browser's Back stays on the screen.
    expect(history.length).toBe(before + 1);
    const earlier = history.state;
    await travel(list);
    await heading("Where it goes");
    expect(screen.queryByTestId("import-past")).toBeNull();
    await travel(earlier);
    await heading("Look it over");
    expect(screen.getByTestId("import-made")).toBeTruthy();
  });

  it("says it's saving until the newest choice is saved", async () => {
    const s = setup([READY]);
    const held: (() => void)[] = [];
    s.imports.choose = async () => (await new Promise<void>((resolve) => held.push(resolve)), { databases: {}, beside: [] });
    await toTables();
    const choose = (value: string) => fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value } });
    const note = () => screen.getByTestId("import-saved").textContent;
    choose("number-comma");
    expect(note()).toBe("Saving your choices…");
    choose("text");
    await act(async () => held[0]!());
    expect(note()).toBe("Saving your choices…");
    await act(async () => held[1]!());
    expect(note()).toBe("Your choices are saved.");
    choose("number-comma");
    expect(note()).toBe("Saving your choices…");
  });

  it("follows the import on from a step that was gone to, to its end", async () => {
    const s = setup([view({ state: "writing", progress: { batches: 3, done: 1 } })]);
    await heading("Moving");
    await travel({ importStep: "found", importJob: "j_1" });
    fireEvent.click(await screen.findByRole("button", { name: "Go to “Moving”" }));
    await heading("Moving");
    s.set("j_1", { state: "done", result: { counts: COUNTS, left: [] } });
    await heading("Look it over");
    expect(screen.queryByTestId("import-past")).toBeNull();
  });
});

describe("negative", () => {
  it("doesn't say who can see an import under a page it can't find", async () => {
    // In the trash, so not among the places: it may have been a Private page.
    setup([{ ...FINISHED, destination: "page", parentId: "p_gone" }], { manager: true });
    await screen.findByTestId("import-made");
    expect(screen.queryByText(/The team can see it/)).toBeNull();
    expect(screen.queryByText(/^Happy with it/)).toBeNull();
    cleanup();
    history.replaceState(null, "");
    setup([{ ...FINISHED, destination: "page", parentId: "p_projects" }], { manager: true });
    expect(await screen.findByText(/The team can see it/)).toBeTruthy();
  });

  it("asks for nothing by hand after an export of ours, or of another member's import", async () => {
    const result = { counts: COUNTS, left: [], fix: [{ label: "images", plain: null, count: 1, pages: [], files: ["a.md"], more: 0 }] };
    const ours = { counts: { pages: 3, databases: 1, attachments: 0 }, databases: [], ignored: [], export: { workspace: "W", exportedAt: "2026-12-21T12:00:00.000Z", counts: { pages: 3, databases: 1, rows: 2, comments: 0, files: 0, private: 0 }, notes: 0 } };
    setup([view({ state: "done", preview: ours, result: { ...result, fix: [] } })]);
    await screen.findByTestId("import-made");
    expect(screen.queryByRole("list", { name: "To put right by hand" })).toBeNull();
    cleanup();
    history.replaceState(null, "");
    setup([view({ id: "j_theirs", mine: false, state: "done", canTakeBack: true, result })], { manager: true });
    fireEvent.click(await screen.findByRole("button", { name: /^Team, / }));
    await heading("What it made");
    expect(screen.queryByRole("list", { name: "To put right by hand" })).toBeNull();
  });

  it("shows an import cancelled elsewhere as it is, when a choice or a start is refused", async () => {
    for (const act of ["choose", "start"] as const) {
      const s = setup([READY]);
      await toTables();
      s.failures.set(act, refusal);
      s.set("j_1", { state: "cancelled", problem: "Cancelled by an owner or admin." });
      if (act === "choose") fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value: "number-comma" } });
      else fireEvent.click(screen.getByRole("button", START));
      await screen.findByText("The import was cancelled.");
      expect(screen.queryByRole("button", START)).toBeNull();
      expect(screen.queryByText(/They count if/)).toBeNull();
      cleanup();
      history.replaceState(null, "");
    }
  });

  it("goes on when it started though the answer was lost", async () => {
    const s = setup([READY]);
    await toTables();
    s.imports.start = async () => {
      s.set("j_1", { state: "writing", progress: { batches: 2, done: 0 } });
      throw new ImportError(0, "Can't reach the server.");
    };
    fireEvent.click(screen.getByRole("button", START));
    await heading("Moving");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("leaves a problem behind with the step it was on", async () => {
    const s = setup([READY]);
    await toTables();
    const tables = history.state;
    s.failures.set("start", new ImportError(400, "costs: no"));
    fireEvent.click(screen.getByRole("button", START));
    await screen.findByText("costs: no");
    await travel({ importStep: "found", importJob: "j_1" });
    await heading("What we found");
    expect(screen.queryByText("costs: no")).toBeNull();
    await travel(tables);
    expect(screen.queryByText("costs: no")).toBeNull();
    // By the screen's own button too, where the browser has nothing of ours to go back to.
    history.replaceState({ importStep: "tables", importJob: "j_1" }, "");
    fireEvent.click(await screen.findByRole("button", START));
    await screen.findByText("costs: no");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await heading("What we found");
    expect(screen.queryByText("costs: no")).toBeNull();
  });
});

describe("edge cases", () => {
  it("has nothing else to choose while an import is being made, whatever Back says", async () => {
    const s = setup();
    await heading("Where it goes");
    const where = history.state;
    const creates = s.imports.create;
    let release = () => {};
    s.imports.create = async (to) => (await new Promise<void>((resolve) => (release = resolve)), creates(to));
    await pick(["a.md", "a"]);
    upload();
    await screen.findByText(/^Uploading 0 bytes of 1 byte/);
    await travel(where);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Bring your files");
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload and read" })).toBeNull();
    await act(async () => release());
    await heading("What we found");
    expect(s.calls.filter((c) => c.startsWith("create"))).toEqual(['create {"destination":"private","sourceKey":"a"}']);
  });

  it("says files are missing, not on their way, of an upload that stopped", async () => {
    setup([view({ files: { count: 1, bytes: 10, received: 4, incomplete: [] } })]);
    await heading("Bring your files");
    await travel({ importStep: "where", importJob: null });
    expect((await screen.findByTestId("import-past")).textContent).toMatch(/not all its files have arrived/);
  });

  it("says choices still count when the server had a problem, and stays where it is", async () => {
    const s = setup([READY]);
    await toTables();
    s.failures.set("choose", new ImportError(503, "The server had a problem."));
    fireEvent.change(screen.getByLabelText("Price reads as"), { target: { value: "number-comma" } });
    expect((await screen.findByRole("alert")).textContent).toMatch(/They count if you start the import now/);
    // Nothing refused, so it isn't read again.
    expect(s.calls.filter((c) => c.startsWith("get "))).toEqual([]);
  });
});

/** Tables that start as they were read the last time (decision 0199). */
const KEPT = { ...READY, preview: { ...READY.preview!, databases: READY.preview!.databases.map((d) => ({ ...d, choice: { ...d.choice, columns: d.columns.map((c) => (c.name === "Price" ? "number-comma" : "inferred")) }, kept: true as const })) } } as JobView;

describe("positive", () => {
  it("starts with what was chosen the last time, says so, and sends it", async () => {
    const s = setup([KEPT]);
    await toTables();
    expect(screen.getByLabelText("Price reads as")).toHaveProperty("value", "number-comma");
    expect(screen.getByText(/^Filled in with what was chosen the last time this export was imported/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", START));
    await waitFor(() => expect(s.calls.find((c) => c.startsWith("start"))).toMatch(/number-comma/));
  });
});

describe("negative", () => {
  it("says nothing of a last time where there was none", async () => {
    setup([READY]);
    await toTables();
    expect(screen.queryByText(/^Filled in with/)).toBeNull();
  });
});

describe("edge cases", () => {
  it("goes by what was chosen since, over the last time", async () => {
    const id = KEPT.preview!.databases[0]!.id;
    setup([{ ...KEPT, draft: { databases: { [id]: { ...KEPT.preview!.databases[0]!.choice, columns: KEPT.preview!.databases[0]!.columns.map(() => "inferred") } }, beside: [] } }]);
    await toTables();
    expect(screen.getByLabelText("Price reads as")).toHaveProperty("value", "text");
  });

  it("shows a table filled in even where nothing else needs deciding", async () => {
    // Every column certain, and none that another reading would change.
    const sure = KEPT.preview!.databases.map((d) => ({ ...d, columns: d.columns.map((c) => ({ ...c, type: "text", confidence: "certain" as const, readings: [] })), choice: { title: null, columns: d.columns.map(() => "inferred") } }));
    const at = (databases: typeof sure) => ({ ...KEPT, preview: { ...KEPT.preview!, databases } }) as JobView;
    setup([at(sure)]);
    await heading("What we found");
    expect(screen.queryByRole("button", { name: "Next: your tables" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: START.name })).toBeNull();
    cleanup();
    history.replaceState(null, "");
    setup([at(sure.map(({ kept: _kept, ...d }) => d) as unknown as typeof sure)]);
    await heading("What we found");
    expect(screen.queryByRole("button", { name: "Next: your tables" })).toBeNull();
  });
});
