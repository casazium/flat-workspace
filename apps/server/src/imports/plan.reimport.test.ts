import { folderDatabases, importWith, type ImportBundle, type InputFile } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import type { Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { defaultChoice, NO_EARLIER, planImport, type Choices, type Earlier, type EarlierRow, type Plan } from "./plan.ts";

/**
 * The planner on a re-import (M4 PR 4; decision 0063): what an earlier import wrote keeps its ids, unchanged files are
 * skipped, changed pages are replaced and changed cells patched under guards, and what can't be updated is reported.
 * The earlier import is the plan of a first import, as the writer would have recorded it.
 */

const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string): InputFile => ({ path, bytes: enc(text) });
const bundleOf = (files: Record<string, string>): Promise<ImportBundle> => importWith(inlineHost, Object.entries(files).map(([p, t]) => file(p, t)));
const DEST = { workspaceId: "w1", parentId: null, scope: "workspace" as const, afterKey: null };
const choose = (bundle: ImportBundle, over: Partial<Choices> = {}): Choices => ({
  databases: {
    ...Object.fromEntries(bundle.databases.map((d) => [d.id, defaultChoice(d)])),
    ...Object.fromEntries(folderDatabases(bundle).map((d) => [d.id, { title: null, columns: d.columns.map(() => "inferred" as const), as: "database" as const }])),
  },
  destination: DEST,
  ...over,
});
const ops = (plan: Plan) => plan.batches.flatMap((b) => b.ops);
const left = (plan: Plan) => plan.left.map((l) => `${l.path}: ${l.why}`);

/** What the writer records for `plan`, as `loadEarlier` reads it back. */
function earlierOf(plan: Plan): Earlier {
  const pages = new Map(ops(plan).filter((o) => o.table === "page" && o.op === "PUT").map((o) => [o.id, o.data]));
  const items: Earlier["items"] = {};
  for (const item of plan.batches.flatMap((b) => b.items)) {
    const page = pages.get(item.pageId)!;
    items[item.path] = {
      kind: item.kind,
      pageId: item.pageId,
      parentId: page["parent_id"] as string | null,
      title: page["title"] as string,
      writtenTitle: item.title ?? null,
      trashed: false,
      sourceHash: item.sourceHash,
      outputHash: item.outputHash,
      bodyHash: item.bodyHash,
      columns: item.columns ?? null,
    };
  }
  const rows: Record<string, EarlierRow[]> = {};
  for (const r of plan.batches.flatMap((b) => b.rowRecords)) (rows[r.path] ??= []).push({ pageId: r.pageId, position: r.position, title: r.title, cells: r.cells });
  const lastKeys: Record<string, string> = {};
  for (const data of pages.values()) {
    const parent = data["parent_id"] as string | null;
    if (parent !== null && (lastKeys[parent] === undefined || (data["sort_key"] as string) > lastKeys[parent])) lastKeys[parent] = data["sort_key"] as string;
  }
  const lastPositions: Record<string, string> = {};
  const properties: Record<string, Property> = {};
  for (const o of ops(plan).filter((o) => o.table === "database_property")) {
    const property = o.data["property"] as Property;
    properties[property.id] = property;
    const db = o.data["database_id"] as string;
    if (lastPositions[db] === undefined || (o.data["position"] as string) > lastPositions[db]) lastPositions[db] = o.data["position"] as string;
  }
  return { items, rows, lastKeys, lastPositions, properties };
}

/** A first import of `files` as job j1, and a re-import of `next` as job j2 against it. */
async function twice(files: Record<string, string>, next: Record<string, string>, change: (e: Earlier) => void = () => {}, over: (b: ImportBundle) => Partial<Choices> = () => ({})) {
  const first = await bundleOf(files);
  const plan1 = planImport("j1", first, choose(first));
  const earlier = earlierOf(plan1);
  change(earlier);
  const second = await bundleOf(next);
  const plan2 = planImport("j2", second, choose(second, over(second)), earlier);
  return { plan1, plan2, earlier, second };
}

const BASE = {
  "Notes/index.md": "# Notes\n\nIndex.",
  "Notes/plan.md": "# Plan\n\nShip it.",
  "Notes/people.csv": "Name,Age,Team\nAda,36,Core\nGrace,45,Infra\n",
  "Welcome.md": "# Welcome",
};
const cellOps = (plan: Plan) => ops(plan).filter((o) => o.table === "row_values");

describe("positive", () => {
  it("plans nothing for an export imported again unchanged", async () => {
    const { plan2 } = await twice(BASE, BASE);
    expect(plan2.batches).toEqual([]);
    expect(plan2.changes).toEqual({ unchanged: 4, pages: 0, rows: 0 });
    expect(plan2.counts).toEqual({ pages: 0, databases: 0, rows: 0, attachments: 0 });
    expect(plan2.left).toEqual([]);
    // What it made at the top is still named, with the ids it has.
    expect(plan2.top.map((t) => t.title).sort()).toEqual(["Notes", "Welcome"]);
  });

  it("replaces a changed page's body, expecting the body written before, and renames it under a guard", async () => {
    const { plan1, plan2, earlier } = await twice(BASE, { ...BASE, "Notes/plan.md": "# Roadmap\n\nShip it twice." });
    const item = earlier.items["Notes/plan.md"]!;
    const replaces = plan2.batches.flatMap((b) => b.replaces);
    expect(replaces).toHaveLength(1);
    expect(replaces[0]).toMatchObject({ pageId: item.pageId, path: "Notes/plan.md", title: "Roadmap", expected: item.bodyHash });
    expect(replaces[0]!.hash).not.toBe(item.bodyHash);
    const rename = ops(plan2).find((o) => o.op === "PATCH" && o.table === "page")!;
    expect(rename).toMatchObject({ id: item.pageId, data: { title: "Roadmap" } });
    expect(plan2.batches.flatMap((b) => b.guards)).toEqual([{ opId: rename.opId, kind: "replaced", pageId: item.pageId, path: "Notes/plan.md", from: "Plan" }]);
    expect(plan2.changes).toEqual({ unchanged: 3, pages: 1, rows: 0 });
    // Same ids as before, no new pages.
    expect(ops(plan2).filter((o) => o.op === "PUT")).toEqual([]);
    expect(plan1.counts.pages).toBe(3);
  });

  it("doesn't rename a page whose title didn't change", async () => {
    const { plan2 } = await twice(BASE, { ...BASE, "Notes/plan.md": "# Plan\n\nShip it twice." });
    expect(plan2.batches.flatMap((b) => b.replaces)).toHaveLength(1);
    expect(ops(plan2)).toEqual([]);
    expect(plan2.batches.flatMap((b) => b.guards)).toEqual([]);
  });

  it("keeps the name of a page renamed here when the export changes only its text, without a word", async () => {
    const next = { ...BASE, "Notes/plan.md": "# Plan\n\nShip it twice." };
    const { plan2 } = await twice(BASE, next, (e) => void (e.items["Notes/plan.md"]!.title = "Our plan"));
    expect(plan2.batches.flatMap((b) => b.replaces)).toHaveLength(1);
    expect(plan2.batches.flatMap((b) => b.replaces)[0]).not.toHaveProperty("titleKept");
    expect(ops(plan2)).toEqual([]);
    expect(left(plan2)).toEqual([]);
    // The record keeps the export's name, so the next import knows it was renamed here too.
    expect(plan2.batches.flatMap((b) => b.items).map((i) => i.title)).toEqual(["Plan"]);
  });

  it("adds a new page under its folder's page, after what was there", async () => {
    const { plan2, earlier } = await twice(BASE, { ...BASE, "Notes/zeta.md": "# Zeta" });
    const notes = earlier.items["Notes/index.md"]!.pageId;
    const zeta = ops(plan2).find((o) => o.table === "page" && o.data["title"] === "Zeta")!;
    expect(Object.values(earlier.items).map((i) => i.pageId)).not.toContain(zeta.id);
    expect(zeta.data["parent_id"]).toBe(notes);
    expect((zeta.data["sort_key"] as string) > earlier.lastKeys[notes]!).toBe(true);
    expect(plan2.counts.pages).toBe(1);
  });

  it("patches the cells the export changed, matching rows by position and title, then by title", async () => {
    const { plan2, earlier } = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team\nGrace,46,Infra\nAda,36,Core\nLinus,50,Core\n" });
    const rows = earlier.rows["Notes/people.csv"]!;
    const [ada, grace] = [rows.find((r) => r.title === "Ada")!, rows.find((r) => r.title === "Grace")!];
    const patches = cellOps(plan2).filter((o) => o.op === "PATCH");
    expect(patches.map((o) => o.id)).toEqual([grace.pageId]);
    const age = earlier.items["Notes/people.csv"]!.columns!.columns.find((c) => c.name === "Age")!.property;
    expect(patches[0]!.props).toEqual([age]);
    expect(patches[0]!.data).toEqual({ cells: { [age]: 46 } });
    const guard = plan2.batches.flatMap((b) => b.guards).find((g) => g.kind === "cells")!;
    expect(guard).toMatchObject({ rowId: grace.pageId, path: "Notes/people.csv", label: "Grace", written: { [age]: 45 }, names: { [age]: "Age" } });
    // Linus is new: a row page and its cells, after the last row.
    const linus = ops(plan2).find((o) => o.table === "page" && o.data["title"] === "Linus")!;
    expect(linus.data["kind"]).toBe("row");
    expect(cellOps(plan2).filter((o) => o.op === "PUT").map((o) => o.id)).toEqual([linus.id]);
    expect(plan2.changes).toMatchObject({ rows: 1 });
    // Every row's record moves to its new position.
    expect(plan2.batches.flatMap((b) => b.rowRecords).map((r) => [r.title, r.position])).toEqual([
      ["Grace", 0],
      ["Ada", 1],
      ["Linus", 2],
    ]);
    expect(ada.position).toBe(0);
  });

  it("adds a column new in the export after the database's last property, keeping the others", async () => {
    const { plan2, earlier } = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team,Desk\nAda,36,Core,4\nGrace,45,Infra,7\n" });
    const db = earlier.items["Notes/people.csv"]!;
    const added = ops(plan2).filter((o) => o.table === "database_property");
    expect(added).toHaveLength(1);
    expect((added[0]!.data["position"] as string) > earlier.lastPositions[db.pageId]!).toBe(true);
    const item = plan2.batches.flatMap((b) => b.items).find((i) => i.kind === "database")!;
    expect(item.columns!.columns.map((c) => c.name)).toEqual(["Age", "Team", "Desk"]);
    expect(item.columns!.columns.slice(0, 2).map((c) => c.property)).toEqual(db.columns!.columns.map((c) => c.property));
    expect(cellOps(plan2).filter((o) => o.op === "PATCH")).toHaveLength(2);
  });

  it("imports a changed page beside the original when asked, under the same parent", async () => {
    const { plan2, earlier } = await twice(BASE, { ...BASE, "Notes/plan.md": "# Plan\n\nNew." }, () => {}, () => ({ beside: ["Notes/plan.md"] }));
    const item = earlier.items["Notes/plan.md"]!;
    expect(plan2.batches.flatMap((b) => b.replaces)).toEqual([]);
    const beside = ops(plan2).find((o) => o.table === "page")!;
    expect(beside.data).toMatchObject({ title: "Plan (imported again)", parent_id: item.parentId, kind: "page" });
    expect(beside.id).not.toBe(item.pageId);
    // Not recorded: the original stays the export's page.
    expect(plan2.batches.flatMap((b) => b.items)).toEqual([]);
    expect(plan2.batches.flatMap((b) => b.bodies).map((b) => b.pageId)).toEqual([beside.id]);
  });
});

describe("negative", () => {
  it("leaves what was written as the other kind, or is in the trash, and what's inside it", async () => {
    const { plan2 } = await twice(
      BASE,
      BASE,
      (e) => {
        e.items["Notes/index.md"] = { ...e.items["Notes/index.md"]!, kind: "database" };
        e.items["Welcome.md"] = { ...e.items["Welcome.md"]!, trashed: true };
        e.items["Notes/people.csv"] = { ...e.items["Notes/people.csv"]!, kind: "page" };
      },
    );
    expect(left(plan2)).toEqual([
      "Notes/index.md: it was imported as a database before; it's left as it is",
      "Welcome.md: it's in the trash; it's left there",
      "Notes/people.csv: it was imported as pages before; it's left as it is",
      "Notes/plan.md: the page it's in was left out",
    ]);
    expect(plan2.batches).toEqual([]);
  });

  it("keeps a name changed both here and in the export, or whose name as imported isn't known, and says so", async () => {
    const next = { ...BASE, "Notes/plan.md": "# Roadmap\n\nShip it twice." };
    const changes: ((item: Earlier["items"][string]) => void)[] = [(i) => (i.title = "Our plan"), (i) => (i.writtenTitle = null), (i) => delete i.writtenTitle];
    for (const change of changes) {
      const { plan2 } = await twice(BASE, next, (e) => change(e.items["Notes/plan.md"]!));
      // Said once its text was replaced, by the writer: an edited page is left as it is, name and all.
      expect(plan2.batches.flatMap((b) => b.replaces).map((r) => [r.path, r.titleKept])).toEqual([["Notes/plan.md", true]]);
      expect([ops(plan2), left(plan2)]).toEqual([[], []]);
    }
  });

  it("leaves a database in the trash", async () => {
    const { plan2 } = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,1,Core\n" }, (e) => {
      e.items["Notes/people.csv"] = { ...e.items["Notes/people.csv"]!, trashed: true };
    });
    expect(left(plan2)).toEqual(["Notes/people.csv: it's in the trash; it's left there"]);
    expect(cellOps(plan2)).toEqual([]);
  });

  it("keeps a column deleted or retyped here out, and the cells a column no longer reads", async () => {
    const { plan2, earlier } = await twice(
      BASE,
      { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,old,Ops\nGrace,45,Infra\n" },
      (e) => {
        const team = e.items["Notes/people.csv"]!.columns!.columns.find((c) => c.name === "Team")!.property;
        e.properties[team] = { ...e.properties[team]!, deletedAt: "2026-12-01T00:00:00.000Z" };
      },
    );
    expect(left(plan2)).toEqual([
      "Notes/people.csv: the column Team was deleted in the workspace; it's left out",
      "Notes/people.csv: 1 cells no longer read as their columns did; they're left as they were",
    ]);
    expect(cellOps(plan2)).toEqual([]);
    // Recorded still, so a later re-import doesn't take it for a new column.
    const item = plan2.batches.flatMap((b) => b.items).find((i) => i.kind === "database")!;
    expect(item.columns!.columns.map((c) => c.name).sort()).toEqual(["Age", "Team"]);
    expect(earlier.rows["Notes/people.csv"]![0]!.cells).toEqual(plan2.batches.flatMap((b) => b.rowRecords)[0]!.cells);
  });

  it("reads a column retyped here by its plain reading only when the type is the one written", async () => {
    const { plan2 } = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,37,Core\nGrace,45,Infra\n" }, (e) => {
      const columns = e.items["Notes/people.csv"]!.columns!.columns;
      const age = columns.find((c) => c.name === "Age")!;
      e.properties[age.property] = { ...e.properties[age.property]!, type: "text" } as Property;
    });
    expect(left(plan2)).toEqual(["Notes/people.csv: the column Age was changed to another type in the workspace; its cells are left as they are"]);
    expect(cellOps(plan2)).toEqual([]);
  });
});

describe("edge cases", () => {
  it("reads a select column's cells by option name, and keeps a cell naming an option the column doesn't have", async () => {
    const select = "Name,Status\n" + ["a,done", "b,todo", "c,done", "d,todo", "e,done", "f,todo"].join("\n") + "\n";
    const { plan2, earlier } = await twice({ ...BASE, "Notes/s.csv": select }, { ...BASE, "Notes/s.csv": select.replace("b,todo", "b,done").replace("d,todo", "d,blocked") });
    const column = earlier.items["Notes/s.csv"]!.columns!.columns[0]!;
    expect(earlier.properties[column.property]!.type).toBe("select");
    const options = (earlier.properties[column.property] as unknown as { options: { id: string; name: string }[] }).options;
    const done = options.find((o) => o.name === "done")!.id;
    const patches = cellOps(plan2).filter((o) => o.op === "PATCH");
    expect(patches.map((o) => o.data)).toEqual([{ cells: { [column.property]: done } }]);
    expect(left(plan2)).toEqual(["Notes/s.csv: 1 cells no longer read as their columns did; they're left as they were"]);
  });

  it("reads a folder's multi-select cells by option name, and keeps a cell naming an option the column doesn't have", async () => {
    const page = (name: string, tags: string) => `---\ntags: ${tags}\nk: 1\n---\n# ${name}`;
    const folder = { "Books/a.md": page("A", "[x, y]"), "Books/b.md": page("B", "[y]"), "Books/c.md": page("C", "[]"), "Welcome.md": "# Welcome" };
    const { plan2, earlier } = await twice(folder, { ...folder, "Books/a.md": page("A", "[y, x, y]"), "Books/b.md": page("B", "[x]"), "Books/c.md": page("C", "[z]") });
    const column = earlier.items["Books"]!.columns!.columns[0]!;
    const property = earlier.properties[column.property] as unknown as { type: string; options: { id: string; name: string }[] };
    expect(property.type).toBe("multiSelect");
    const id = (name: string) => property.options.find((o) => o.name === name)!.id;
    const patches = cellOps(plan2).filter((o) => o.op === "PATCH");
    expect(patches.map((o) => o.data)).toEqual([{ cells: { [column.property]: [id("y"), id("x")] } }, { cells: { [column.property]: [id("x")] } }]);
    expect(left(plan2)).toEqual(["Books: 1 cells no longer read as their columns did; they're left as they were"]);
  });

  it("reads a column found as text this time by the plain reading of its type", async () => {
    // The export now has a word in a number column, so the importer finds it text; the numbers still read.
    const { plan2 } = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,thirty,Core\nGrace,46,Infra\n" });
    expect(cellOps(plan2).filter((o) => o.op === "PATCH").map((o) => Object.values(o.data["cells"] as object))).toEqual([[46]]);
    expect(left(plan2)).toEqual(["Notes/people.csv: 1 cells no longer read as their columns did; they're left as they were"]);
  });

  it("says nothing when a page was given the same new name here and in the export, and follows a row's page's name too", async () => {
    const next = { ...BASE, "Notes/plan.md": "# Roadmap\n\nShip it twice." };
    const { plan2 } = await twice(BASE, next, (e) => void (e.items["Notes/plan.md"]!.title = "Roadmap"));
    expect([ops(plan2), left(plan2)]).toEqual([[], []]);
    const books = { "Books/a.md": "---\nk: 1\n---\n# A\n\nx", "Books/b.md": "---\nk: 2\n---\n# B\n\nx", "Top.md": "# Top" };
    const titles = async (change?: (e: Earlier) => void) =>
      ops((await twice(books, { ...books, "Books/a.md": "---\nk: 1\n---\n# Aa\n\ny" }, change)).plan2).filter((o) => o.table === "page").map((o) => o.data);
    expect(await titles()).toEqual([{ title: "Aa" }]);
    expect(await titles((e) => void (e.items["Books/a.md"]!.title = "Mine"))).toEqual([]);
  });

  it("compares names as they're stored: cut to the longest one allowed", async () => {
    const long = "n".repeat(5_000);
    const { plan2 } = await twice({ ...BASE, "Notes/plan.md": `# ${long}\n\nOne.` }, { ...BASE, "Notes/plan.md": `# ${long}\n\nTwo.` });
    expect(plan2.batches.flatMap((b) => b.replaces)).toEqual([expect.not.objectContaining({ titleKept: true })]);
    expect([ops(plan2), left(plan2)]).toEqual([[], []]);
    // Still known as the import's own name, so it follows the export.
    const renamed = await twice({ ...BASE, "Notes/plan.md": `# ${long}\n\nOne.` }, { ...BASE, "Notes/plan.md": "# Z\n\nTwo." });
    expect(ops(renamed.plan2).map((o) => o.data)).toEqual([{ title: "Z" }]);
  });

  it("matches rows with the same title in order, and reports rows gone from the export", async () => {
    const { plan2, earlier } = await twice(
      BASE,
      { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,36,Core\nGrace,45,Infra\n".replace("Ada,36,Core\nGrace", "Grace,1,X\nAda,36,Core\nGrace") },
    );
    const rows = earlier.rows["Notes/people.csv"]!;
    const records = plan2.batches.flatMap((b) => b.rowRecords);
    // Ada keeps her row; the first Grace takes Grace's row, the second is new.
    expect(records.find((r) => r.title === "Ada")!.pageId).toBe(rows[0]!.pageId);
    expect(records.filter((r) => r.title === "Grace").map((r) => r.pageId)[0]).toBe(rows[1]!.pageId);
    expect(plan2.counts.rows).toBe(1);
    const gone = await twice(BASE, { ...BASE, "Notes/people.csv": "Name,Age,Team\nAda,36,Core\n" });
    expect(left(gone.plan2)).toEqual(["Notes/people.csv: the row Grace is no longer in the export; it's kept"]);
  });

  it("keeps the rows whose titles were imported with their double brackets, before those were read as names", async () => {
    const files = { "Books.csv": "Title,Year\n[[Dune]],1965\n[[Shelf/Emma|Emma]],1815\n" };
    const { plan2, earlier } = await twice(files, { "Books.csv": "Title,Year\n[[Shelf/Emma|Emma]],1816\n[[Dune]],1965\n" }, (e) => {
      const [dune, emma] = e.rows["Books.csv"]!;
      dune!.title = "[[Dune]]";
      emma!.title = "[[Shelf/Emma|Emma]]";
    });
    const rows = earlier.rows["Books.csv"]!;
    expect(plan2.counts.rows).toBe(0);
    expect(plan2.batches.flatMap((b) => b.rowRecords).map((r) => r.pageId)).toEqual([rows[1]!.pageId, rows[0]!.pageId]);
    expect(left(plan2)).toEqual([]);
  });

  it("keeps a choice column whose options were imported with their double brackets", async () => {
    const files = { "People.csv": "Name,Team\nAda,[[Core]]\nBo,[[Core]]\nCy,[[Infra]]\nDi,[[Infra]]\n" };
    const next = { "People.csv": "Name,Team\nAda,[[Infra]]\nBo,[[Core]]\nCy,[[Infra]]\nDi,[[Infra]]\nEd,[[Core]]\n" };
    const ids: Record<string, string> = {};
    const { plan2, earlier } = await twice(files, next, (e) => {
      const property = Object.values(e.properties).find((p) => p.type === "select")!;
      if (property.type !== "select") throw new Error("Team is a choice");
      for (const option of property.options) {
        ids[option.name] = option.id;
        option.name = `[[${option.name}]]`;
      }
    });
    const [ada] = earlier.rows["People.csv"]!;
    const cells = cellOps(plan2).map((o) => [o.op, o.id === ada!.pageId, Object.values((o.data as { cells: object }).cells)]);
    expect(cells).toEqual([["PATCH", true, [ids["Infra"]]], ["PUT", false, [ids["Core"]]]]);
    expect(left(plan2)).toEqual([]);
  });

  it("reports what's no longer in the export, but not what's in the trash", async () => {
    const { plan2 } = await twice(BASE, { "Welcome.md": "# Welcome", "Other.md": "# Other" }, (e) => {
      e.items["Notes/plan.md"] = { ...e.items["Notes/plan.md"]!, trashed: true };
    });
    expect(left(plan2).sort()).toEqual(["Notes/index.md: it's no longer in the export; it's kept", "Notes/people.csv: it's no longer in the export; it's kept"]);
  });

  it("matches a folder database's rows by their pages, and skips it when nothing in it changed", async () => {
    const folder = { "Books/a.md": "---\nk: 1\n---\n# A\n\nAy.", "Books/b.md": "---\nk: 2\n---\n# B", "Welcome.md": "# Welcome" };
    const same = await twice(folder, folder);
    expect(same.plan2.batches).toEqual([]);
    expect(same.plan2.changes.unchanged).toBe(2);
    const { plan2, earlier } = await twice(folder, { ...folder, "Books/a.md": "---\nk: 5\n---\n# A\n\nAy again.", "Books/c.md": "---\nk: 3\n---\n# C" });
    const a = earlier.items["Books/a.md"]!;
    expect(cellOps(plan2).filter((o) => o.op === "PATCH").map((o) => o.id)).toEqual([a.pageId]);
    expect(plan2.batches.flatMap((b) => b.replaces).map((r) => [r.pageId, r.expected])).toEqual([[a.pageId, a.bodyHash]]);
    const c = ops(plan2).find((o) => o.table === "page" && o.data["title"] === "C")!;
    expect(c.data["parent_id"]).toBe(earlier.items["Books"]!.pageId);
    expect(plan2.batches.flatMap((b) => b.bodies).map((b) => b.pageId)).toEqual([c.id]);
  });

  it("plans a first import the same with no earlier import as with an empty one", async () => {
    const bundle = await bundleOf(BASE);
    expect(planImport("j1", bundle, choose(bundle), NO_EARLIER)).toEqual(planImport("j1", bundle, choose(bundle)));
    expect(planImport("j1", bundle, choose(bundle), { items: {}, rows: {}, lastKeys: {}, lastPositions: {}, properties: {} })).toEqual(planImport("j1", bundle, choose(bundle)));
  });
});

describe("percentages, imported again", () => {
  const shares = (...cells: string[]) => ({ "t.csv": `Name,Share\n${cells.map((c, i) => `r${i},${c}`).join("\n")}\n` });
  const column = (e: Earlier) => e.items["t.csv"]!.columns!.columns[0]!;
  const written = (plan: Plan) => plan.batches.flatMap((b) => b.items).find((i) => i.kind === "database")!.columns!.columns[0]!;
  const patched = (plan: Plan) => cellOps(plan).filter((o) => o.op === "PATCH").map((o) => Object.values(o.data["cells"] as object)[0]);
  const format = (e: Earlier, to: "plain" | "percent") => void (e.properties[column(e).property] = { ...e.properties[column(e).property]!, format: to } as Property);
  /** The record and cells of an import made before percentages were a share of one: 45, and no note of the sign. */
  const old = (e: Earlier) => {
    const { percent: _, ...rest } = column(e);
    e.items["t.csv"]!.columns!.columns[0] = rest;
    for (const row of e.rows["t.csv"]!) row.cells = Object.fromEntries(Object.entries(row.cells).map(([k, v]) => [k, (v as number) * 100]));
  };
  const EMPTY = (n: number) => `t.csv: ${n} cells of new rows don't read as their columns do; they're empty`;
  const UNREAD = (n: number) => `t.csv: ${n} cells no longer read as their columns did; they're left as they were`;

  it("positive: only the cells that changed are written, as shares, and the column is still known by its sign", async () => {
    const { plan1, plan2, earlier } = await twice(shares("45%", "7%"), shares("45%", "8%", "9%"));
    expect(cellOps(plan1).map((o) => Object.values(o.data["cells"] as object))).toEqual([[0.45], [0.07]]);
    expect(column(earlier).percent).toBe(true);
    expect(patched(plan2)).toEqual([0.08]);
    expect(cellOps(plan2).filter((o) => o.op === "PUT").map((o) => Object.values(o.data["cells"] as object))).toEqual([[0.09]]);
    expect(written(plan2).percent).toBe(true);
    expect(left(plan2)).toEqual([]);
    // A column of plain numbers is noted as that, and one of words not at all.
    expect(column((await twice(shares("45", "7"), shares("45", "7"))).earlier).percent).toBe(false);
    expect(column((await twice(shares("a", "b"), shares("a", "b"))).earlier)).not.toHaveProperty("percent");
  });

  it("positive: a file that changed puts right what an import stored 100 times too big, each cell under its guard", async () => {
    const { plan2, earlier } = await twice(shares("45%", "50%"), shares("45%", "50%", "9%"), old);
    expect(earlier.rows["t.csv"]!.map((r) => Object.values(r.cells)[0])).toEqual([45, 50]);
    expect(patched(plan2)).toEqual([0.45, 0.5]);
    // One changed here since isn't what the import wrote, so the writer leaves it.
    expect(plan2.batches.flatMap((b) => b.guards).map((g) => (g.kind === "cells" ? Object.values(g.written)[0] : null))).toEqual([45, 50]);
    expect(written(plan2).percent).toBe(true);
    // One without its sign there is left: as 8 it would show as 800%.
    const mixed = await twice(shares("45%", "50%"), shares("45%", "8"), old);
    expect([patched(mixed.plan2), left(mixed.plan2), written(mixed.plan2).percent]).toEqual([[0.45], [UNREAD(1)], true]);
    // Nor are they taken when no cell has a sign: the numbers over 1 stored then tell what it was.
    const bare = await twice(shares("45%", "7%"), shares("45", "8", "9"), old);
    expect([patched(bare.plan2), left(bare.plan2), written(bare.plan2).percent]).toEqual([[], [UNREAD(2), EMPTY(1)], true]);
  });

  it("negative: a column written with the sign doesn't take a number without one, nor the other way about", async () => {
    for (const [before, after, unread] of [[["45%", "7%"], ["45", "8"], 2], [["45%", "7%"], ["45%", "8"], 1], [["45", "7"], ["45%", "8%"], 2], [["45", "7"], ["45%", "8"], 1]] as const) {
      const { plan2, earlier } = await twice(shares(...before), shares(...after));
      expect(left(plan2), after.join()).toEqual([UNREAD(unread)]);
      expect(patched(plan2), after.join()).toEqual(before[0] === "45" && unread === 1 ? [8] : []);
      expect(written(plan2).percent, after.join()).toBe(column(earlier).percent);
    }
  });

  it("edge cases: the column's look changed here changes nothing about its numbers", async () => {
    const plain = await twice(shares("45%", "7%"), shares("45%", "8%"), (e) => format(e, "plain"));
    expect([patched(plain.plan2), left(plain.plan2), written(plain.plan2).percent]).toEqual([[0.08], [], true]);
    const percent = await twice(shares("0.45", "0.7"), shares("0.45", "0.8"), (e) => format(e, "percent"));
    expect([patched(percent.plan2), left(percent.plan2), written(percent.plan2).percent]).toEqual([[0.8], [], false]);
    // There 45% is 0.45 too, and one with a sign doesn't turn the others away, now or later.
    const both = await twice(shares("0.45", "1.7"), shares("46%", "1.8", "0.9"), (e) => format(e, "percent"));
    expect([patched(both.plan2), left(both.plan2), written(both.plan2).percent]).toEqual([[0.46, 1.8], [], false]);
    // An old record, its look changed here: percentages where it was plain, and plain where it was 45 for 45%.
    const noNote = (to: "plain" | "percent") => (e: Earlier) => (delete column(e).percent, format(e, to));
    const wasPlain = await twice(shares("0.45", "0.7"), shares("0.45", "0.8"), noNote("percent"));
    expect([patched(wasPlain.plan2), left(wasPlain.plan2), written(wasPlain.plan2).percent]).toEqual([[0.8], [], false]);
    const hidden = await twice(shares("45%", "7%"), shares("45%", "8%"), (e) => (old(e), format(e, "plain")));
    expect([patched(hidden.plan2), left(hidden.plan2)]).toEqual([[], [UNREAD(2)]]);
    expect(written(hidden.plan2)).not.toHaveProperty("percent");
  });

  it("edge cases: a cell emptied or marked as nothing is cleared, and one that is words is left", async () => {
    const { plan2 } = await twice(shares("45%", "7%", "9%", "10%"), shares("", "n/a", "soon", "11%"));
    expect(patched(plan2)).toEqual([null, null, 0.11]);
    expect(left(plan2)).toEqual([UNREAD(1)]);
    expect(written(plan2).percent).toBe(true);
  });

  it("edge cases: a column read as text stays text, sign and all", async () => {
    const first = shares("45%", "7%");
    const { plan2 } = await twice(first, shares("46%", "7%"), (e) => {
      const c = column(e);
      e.items["t.csv"]!.columns!.columns[0] = { name: c.name, property: c.property, choice: "text", type: "text" };
      e.properties[c.property] = { id: c.property, name: "Share", version: 0, deletedAt: null, type: "text" };
    });
    expect(patched(plan2)).toEqual(["46%", "7%"]);
    expect(written(plan2)).not.toHaveProperty("percent");
  });

  it("edge cases: a new row's cell that doesn't read is empty, and said to be", async () => {
    const { plan2 } = await twice(shares("45%"), shares("45%", "9"));
    expect(cellOps(plan2).map((o) => [o.op, o.data["cells"]])).toEqual([["PUT", {}]]);
    expect(left(plan2)).toEqual([EMPTY(1)]);
  });

  it("edge cases: a file read before percentages were shares, and imported after, is stored right", async () => {
    const bundle = await bundleOf(shares("45%", "7%", ""));
    const stale = structuredClone(bundle);
    for (const row of stale.databases[0]!.rows) row.values = row.values.map((v) => (typeof v === "number" ? v * 100 : v));
    expect(stale.databases[0]!.rows.map((r) => r.values[1])).toEqual([45, expect.closeTo(7), null]);
    const plans = [stale, bundle].map((b) => cellOps(planImport("j1", b, choose(b))).map((o) => Object.values(o.data["cells"] as object)));
    expect(plans).toEqual([[[0.45], [0.07], []], [[0.45], [0.07], []]]);
  });
});
