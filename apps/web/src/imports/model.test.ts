import { describe, expect, it } from "vitest";
import type { JobView, PreviewColumn, PreviewDatabase } from "./client.ts";
import { bytes, canGo, columnOptions, destinationLine, exportLines, initialChoices, leftLabel, lookLines, madeLine, messageOf, moreLine, needsLook, pastLine, progressLine, READING_LABELS, reimportLine, saidLine, sampleAs, sourceKeyOf, startBody, takenLine, toDecide, TYPE_LABELS, updatedLine, whyLabel, worthLine } from "./model.ts";

/** What the import screen shows (M4 PR 3; decision 0062). */

const column = (over: Partial<PreviewColumn> = {}): PreviewColumn => ({ index: 1, name: "Price", type: "text", confidence: "certain", candidates: [], readings: [], samples: [], ...over });
const database = (over: Partial<PreviewDatabase> = {}): PreviewDatabase => ({
  id: "d1",
  path: "t.csv",
  name: "t",
  rows: 2,
  columns: [column({ index: 0, name: "Name" }), column({ index: 1, type: "number" }), column({ index: 2, name: "Note" })],
  choice: { title: 0, columns: ["inferred", "inferred", "text"] },
  refused: null,
  ...over,
});
const job = (over: Partial<JobView> = {}): JobView => ({
  id: "j_1",
  mine: true,
  state: "uploading",
  destination: "top",
  parentId: null,
  sourceKey: "Export",
  problem: null,
  files: { count: 1, bytes: 2048, received: 1024, incomplete: [] },
  progress: { batches: null, done: 0 },
  preview: null,
  result: null,
  createdAt: "",
  finishedAt: null,
  ...over,
});

describe("positive", () => {
  it("names an export by its ZIP, its one folder, or its first telling file", () => {
    expect(sourceKeyOf(["Team export.zip"])).toBe("Team export");
    expect(sourceKeyOf(["Team/a.md", "Team/b/c.csv"])).toBe("Team");
    expect(sourceKeyOf(["index.md", "plan.md", "costs.csv"])).toBe("costs");
    expect(sourceKeyOf(["notes.md"])).toBe("notes");
  });

  it("offers a column as found, as text, and each reading that fits it", () => {
    expect(columnOptions(column({ type: "text", readings: ["number-comma", "date-dmy"] }))).toEqual([
      { value: "text", label: "Text (as found)" },
      { value: "number-comma", label: READING_LABELS["number-comma"] },
      { value: "date-dmy", label: READING_LABELS["date-dmy"] },
    ]);
    expect(columnOptions(column({ type: "number", readings: ["number-comma"] }))).toEqual([
      { value: "number", label: "Number (as found)" },
      { value: "text", label: "Text, as written" },
      { value: "number-comma", label: READING_LABELS["number-comma"] },
    ]);
  });

  it("shows a sample as the chosen reading makes it", () => {
    const c = column({ type: "text" });
    expect(sampleAs(c, "number-comma", "1.234,50 €")).toBe("1,234.5");
    expect(sampleAs(c, "date-dmy", "25/12/2024")).toBe("2024-12-25");
    expect(sampleAs(c, "number", "n/a")).toBe("(empty)");
    expect(sampleAs(c, "text", "as is")).toBe("as is");
  });

  it("points at a column the readers weren't sure of, or that reads another way", () => {
    expect(needsLook(column())).toBe(false);
    expect(needsLook(column({ confidence: "needs-confirmation" }))).toBe(true);
    expect(needsLook(column({ readings: ["date-dmy"] }))).toBe(true);
  });

  it("starts from the server's defaults, each column as found or as text", () => {
    expect(initialChoices([database()])).toEqual({ d1: { title: 0, columns: { 0: "text", 1: "number", 2: "text" } } });
  });

  it("says where a job is, in each state", () => {
    expect(progressLine(job())).toBe("Uploaded 1.0 KB of 2.0 KB");
    expect(progressLine(job({ state: "reading" }))).toBe("Reading your files…");
    expect(progressLine(job({ state: "ready" }))).toBe("Read, and waiting to be started.");
    expect(progressLine(job({ state: "writing", progress: { batches: 12, done: 3 } }))).toBe("Moved part 3 of 12");
    expect(progressLine(job({ state: "done" }))).toBe("Imported.");
    expect(progressLine(job({ state: "failed" }))).toBe("The import stopped.");
    expect(progressLine(job({ state: "cancelled" }))).toBe("The import was cancelled.");
  });

  it("counts what was made in a sentence", () => {
    expect(madeLine({ pages: 3, databases: 1, rows: 20, attachments: 2 })).toBe("3 pages, 1 database with 20 rows and 2 files");
    expect(madeLine({ pages: 1, databases: 2, rows: 1, attachments: 1 })).toBe("1 page, 2 databases with 1 row and 1 file");
  });

  it("says where the import goes", () => {
    expect(destinationLine({ destination: "top", parentId: null }, () => undefined)).toBe("at the top level of the workspace");
    expect(destinationLine({ destination: "private", parentId: null }, () => undefined)).toBe("in your Private pages");
    expect(destinationLine({ destination: "page", parentId: "p1" }, () => "Projects")).toBe("under “Projects”");
  });

  it("sizes uploads in bytes, KB, MB and GB", () => {
    expect(bytes(0)).toBe("0 bytes");
    expect(bytes(1)).toBe("1 byte");
    expect(bytes(1023)).toBe("1,023 bytes");
    expect(bytes(1536)).toBe("1.5 KB");
    expect(bytes(20 * 1024 * 1024)).toBe("20 MB");
    expect(bytes(3 * 1024 ** 3)).toBe("3.0 GB");
    expect(bytes(5000 * 1024 ** 3)).toBe("5000 GB");
  });

  it("labels what wasn't imported and every type", () => {
    expect(["page", "database", "attachment"].map((w) => leftLabel(w as "page"))).toEqual(["Page", "Table", "File"]);
    expect(Object.keys(TYPE_LABELS)).toContain("multiSelect");
  });
});

describe("positive", () => {
  it("says what an export from this product left out when it was read, one thing or many (decision 0119)", () => {
    const e = { workspace: "W", exportedAt: "2026-01-05T23:30:00.000Z", counts: { pages: 1, databases: 0, rows: 0, comments: 0, files: 0, private: 0 }, notes: 1 };
    expect(exportLines(e)).toEqual(["Export from this product: “W”, exported 5 January 2026.", "It brings 1 page.", "1 thing in it was changed or left out when it was read; the result lists it."]);
    expect(exportLines({ ...e, notes: 3 }).at(-1)).toBe("3 things in it were changed or left out when it was read; the result lists them.");
  });

  it("sends only what a re-import or a folder lets the member choose (decision 0063)", () => {
    const fresh = database();
    const fixed = database({ id: "d2", fixed: true, columns: [column({ index: 0, name: "Name" }), column({ index: 1, type: "number", written: "number" }), column({ index: 2, name: "Note" })] });
    const folder = database({ id: "d3", folder: true, choice: { title: null, columns: ["inferred", "inferred", "inferred"], as: "database" } });
    const choices = initialChoices([fresh, fixed, folder]);
    expect(choices["d3"]!.as).toBe("database");
    expect(choices["d1"]!.as).toBeUndefined();
    expect(startBody([fresh, fixed, folder], choices)).toEqual({
      d1: { title: 0, columns: { 0: "text", 1: "number", 2: "text" } },
      d2: { columns: { 0: "text", 2: "text" } },
      d3: { columns: { 0: "text", 1: "number", 2: "text" }, as: "database" },
    });
  });

  it("puts a re-import's preview and result in a sentence", () => {
    const r = { added: { pages: 2, databases: 1, rows: 1 }, changed: { pages: 1, rows: 2 }, unchanged: 1200, edited: [], left: [] };
    expect(reimportLine(r)).toBe("This export was imported before: 1 page and 2 rows changed, 2 new pages, 1 new database, 1 new row; 1,200 unchanged.");
    expect(reimportLine({ ...r, changed: { pages: 0, rows: 1 }, added: { pages: 0, databases: 2, rows: 0 } })).toBe("This export was imported before: 1 row changed, 2 new databases; 1,200 unchanged.");
    const counts = { pages: 0, databases: 0, rows: 0, attachments: 0 };
    expect(updatedLine({ counts, left: [], updated: { pages: 0, rows: 3 }, unchanged: 1 })).toBe("Updated 3 rows; 1 unchanged.");
    expect(updatedLine({ counts, left: [], updated: { pages: 1, rows: 0 } })).toBe("Updated 1 page; 0 unchanged.");
  });
});

describe("negative", () => {
  it("sends nothing for a table the member can't import, and no line for a first import", () => {
    expect(startBody([database({ refused: "too many columns" })], initialChoices([database({ refused: "too many columns" })]))).toEqual({});
    expect(updatedLine({ counts: { pages: 1, databases: 0, rows: 0, attachments: 0 }, left: [] })).toBeNull();
  });

  it("shows a sample that doesn't fit a reading as such, never as a wrong value", () => {
    expect(sampleAs(column(), "number", "lots")).toBe("(doesn't fit)");
    expect(sampleAs(column(), "date-mdy", "25/12/2024")).toBe("(doesn't fit)");
  });

  it("names a type it doesn't know by its own name", () => {
    expect(columnOptions(column({ type: "mystery" }))[0]).toEqual({ value: "mystery", label: "mystery (as found)" });
  });

  it("leaves out a refused database's choices", () => {
    expect(initialChoices([database({ refused: "too many rows" })])).toEqual({});
  });

  it("says “under a page” for a page it can't name", () => {
    expect(destinationLine({ destination: "page", parentId: "gone" }, () => undefined)).toBe("under a page");
    expect(destinationLine({ destination: "page", parentId: "p1" }, () => "")).toBe("under a page");
    expect(destinationLine({ destination: "page", parentId: null }, () => "x")).toBe("under a page");
  });
});

describe("edge cases", () => {
  it("counts an empty export's pages, and several Private pages, in English and in UTC", () => {
    const e = { workspace: "", exportedAt: "2026-12-31T23:59:59.000Z", counts: { pages: 0, databases: 1, rows: 1, comments: 1, files: 1, private: 2 }, notes: 0 };
    expect(exportLines(e)).toEqual([
      "Export from this product: “”, exported 31 December 2026.",
      "It brings 0 pages, 1 database with 1 row, 1 comment, 1 file.",
      "2 pages were in the Private section of whoever exported it, so they go into yours.",
      "Comments are added by you, each starting with who wrote it and when. Nobody is notified.",
    ]);
    expect(exportLines({ ...e, counts: { ...e.counts, rows: 1_200, pages: 12_000 } })[1]).toBe("It brings 12,000 pages, 1 database with 1,200 rows, 1 comment, 1 file.");
  });

  it("names an export of no files, of generic names only, and of mixed folders", () => {
    expect(sourceKeyOf([])).toBe("");
    expect(sourceKeyOf(["index.md", "README.md"])).toBe("Import");
    expect(sourceKeyOf(["a/x.md", "b/y.md"])).toBe("x");
    expect(sourceKeyOf(["a/x.md", "top.md"])).toBe("top");
    expect(sourceKeyOf(["Archive.ZIP"])).toBe("Archive");
    expect(sourceKeyOf(["one.zip", "two.zip"])).toBe("one");
    expect(sourceKeyOf(["Ünïcode 日本/a.md"])).toBe("Ünïcode 日本");
  });

  it("doesn't repeat text for a text column, nor list text twice from readings", () => {
    expect(columnOptions(column({ type: "text", readings: ["text"] })).map((o) => o.value)).toEqual(["text"]);
    const { readings: _none, ...bare } = column();
    expect(columnOptions(bare).map((o) => o.value)).toEqual(["text"]);
  });

  it("writes large and fractional sample numbers in full", () => {
    expect(sampleAs(column(), "number", "123,456,789,012.125")).toBe("123,456,789,012.125");
  });

  it("keeps a database's default without a choice for a column, as found", () => {
    expect(initialChoices([database({ choice: { title: null, columns: [] } })])).toEqual({ d1: { title: null, columns: { 0: "text", 1: "number", 2: "text" } } });
    expect(initialChoices([database({ choice: { title: null, columns: ["inferred", "number-comma", "inferred"] } })])["d1"]!.columns).toEqual({ 0: "text", 1: "number-comma", 2: "text" });
  });

  it("shows the first and last parts of a write, and a write not yet counted", () => {
    expect(progressLine(job({ state: "writing", progress: { batches: null, done: 0 } }))).toBe("Getting started…");
    expect(progressLine(job({ state: "writing", progress: { batches: 0, done: 0 } }))).toBe("Getting started…");
    expect(progressLine(job({ state: "writing", progress: { batches: 1, done: 0 } }))).toBe("Getting started…");
    expect(progressLine(job({ state: "writing", progress: { batches: 3, done: 3 } }))).toBe("Moved part 3 of 3");
    expect(progressLine(job({ state: "writing", progress: { batches: 1200, done: 999 } }))).toBe("Moved part 999 of 1,200");
  });

  it("says nothing of updates on a first import, whose server counts none of anything", () => {
    const counts = { pages: 2, databases: 0, rows: 0, attachments: 0 };
    expect(updatedLine({ counts, left: [], updated: { pages: 0, rows: 0 }, unchanged: 0 })).toBeNull();
    expect(updatedLine({ counts, left: [], updated: { pages: 0, rows: 0 }, unchanged: 1 })).toBe("Updated nothing; 1 unchanged.");
  });

  it("counts nothing made", () => {
    expect(madeLine({ pages: 0, databases: 0, rows: 0, attachments: 0 })).toBe("0 pages, 0 databases and 0 files");
  });
});

describe("positive", () => {
  const look = (goes: [number, number, number], stayed = 0, trashed = 0) => ({ goes: { pages: goes[0], databases: goes[1], rows: goes[2] }, stayed, stays: stayed > 0 ? [{ id: "p", title: "P", kind: "page" as const, why: "words" as const }] : [], trashed });

  it("says what taking an import back will do, one thing or many (decision 0154)", () => {
    expect(lookLines(look([38, 0, 0], 2))).toEqual(["38 pages go to the trash.", "2 stay, because of changes made after the import."]);
    expect(lookLines(look([1, 0, 0], 1))).toEqual(["1 page goes to the trash.", "1 stays, because of changes made after the import."]);
    expect(lookLines(look([0, 1, 1]))).toEqual(["1 database with 1 row goes to the trash."]);
    expect(lookLines(look([1, 2, 1_500]))).toEqual(["1 page and 2 databases with 1,500 rows go to the trash."]);
  });

  it("says what went, and that an import was taken back whatever state it ended in", () => {
    const back = { at: "2026-12-25T00:00:00.000Z", pages: 3, databases: 0, rows: 0, stayed: 0 };
    expect(takenLine(back)).toBe("3 pages went to the trash.");
    expect(takenLine({ ...back, stayed: 1 })).toBe("3 pages went to the trash. 1 stayed, because of changes made after the import.");
    expect(progressLine(job({ state: "cancelled", takenBack: back }))).toBe("This import was taken back.");
  });

  it("gives each reason a page stays its own words", () => {
    expect(Object.fromEntries((["words", "place", "table", "shared", "comments", "added", "holds", "inside"] as const).map((w) => [w, whyLabel(w)]))).toEqual({
      words: "its text was changed",
      place: "it was renamed, moved or given an icon",
      table: "this table was changed, or another table links to it",
      shared: "it's shared with a guest, or has a public link",
      comments: "it has comments",
      added: "a page was added inside it",
      holds: "something inside it stays",
      inside: "the page or table it's in stays",
    });
  });
});

describe("negative", () => {
  it("has nothing to do when everything was changed", () => {
    const none = { goes: { pages: 0, databases: 0, rows: 0 }, stayed: 2, stays: [], trashed: 0 };
    expect(canGo(none)).toBe(false);
    expect(lookLines(none)[0]).toMatch(/^There's nothing to take back/);
  });
});

describe("edge cases", () => {
  it("still has something to do when all of it is in the trash already", () => {
    const trashed = { goes: { pages: 0, databases: 0, rows: 0 }, stayed: 0, stays: [], trashed: 3 };
    expect(canGo(trashed)).toBe(true);
    expect(lookLines(trashed)).toEqual(["Everything it made is in the trash already. Take it back, and importing this export again adds those pages again."]);
    expect(takenLine({ at: "", pages: 0, databases: 0, rows: 0, stayed: 0 })).toBe("Everything it made was in the trash already.");
    // With one changed as well, "everything" would be untrue.
    const plan = { id: "p", title: "Plan", kind: "page" as const, why: "words" as const };
    expect(lookLines({ ...trashed, stayed: 1, stays: [plan] })[0]).toMatch(/^Everything else it made is in the trash already/);
    expect(takenLine({ at: "", pages: 0, databases: 0, rows: 0, stayed: 1 })).toBe("Everything else it made was in the trash already. 1 stayed, because of changes made after the import.");
  });

  it("says where a page is that the member may not see", () => {
    expect(lookLines({ goes: { pages: 1, databases: 0, rows: 0 }, stayed: 1_200, stays: [], trashed: 0 })[1]).toBe("1,200 stay, in someone else's Private pages.");
  });

  it("has words for a reason a newer server gives", () => {
    expect(whyLabel("moons" as never)).toBe("it was changed");
  });
});

describe("positive", () => {
  const moved = (pages: number, rows: number, ofPages: number, ofRows: number) => job({ state: "writing", progress: { batches: 9, done: 2 }, result: { counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, left: [], moved: { pages, rows, ofPages, ofRows } } });

  it("says how far an import is in pages and rows (decision 0198)", () => {
    expect(progressLine(moved(120, 0, 1010, 5000))).toBe("Moved 120 of 1,010 pages and 0 of 5,000 rows");
    expect(progressLine(moved(1, 0, 1, 0))).toBe("Moved 1 of 1 page");
    expect(progressLine(moved(0, 1, 0, 3))).toBe("Moved 1 of 3 rows");
  });

  it("says why a page is worth opening", () => {
    const w = { id: "p", title: "P", kind: "page" as const, links: 0, tables: 0, changed: 0, rows: 0 };
    expect(worthLine({ ...w, links: 12, tables: 2, changed: 3 })).toBe("3 things changed on the way, 12 links to other pages, 2 tables");
    expect(worthLine({ ...w, links: 1, tables: 1, changed: 1 })).toBe("1 thing changed on the way, 1 link to another page, 1 table");
    expect(worthLine({ ...w, kind: "database", rows: 5000 })).toBe("5,000 rows");
  });

  it("has something to decide for a folder, an unsure column, or one that reads another way", () => {
    expect(toDecide(database())).toBe(false);
    expect(toDecide(database({ folder: true }))).toBe(true);
    expect(toDecide(database({ columns: [column({ index: 1, confidence: "needs-confirmation" })] }))).toBe(true);
    expect(toDecide(database({ columns: [column({ index: 1, readings: ["date-dmy"] })] }))).toBe(true);
  });

  it("starts from the choices saved before, and the server's for a table they don't mention", () => {
    const two = [database(), database({ id: "d2" })];
    const draft = { databases: { d1: { title: null, columns: ["text", "text", "inferred"] as never } }, beside: [] };
    expect(initialChoices(two, draft)).toEqual({ d1: { title: null, columns: { 0: "text", 1: "text", 2: "text" } }, d2: { title: 0, columns: { 0: "text", 1: "number", 2: "text" } } });
  });

  it("says of a step that's over what can be done about it", () => {
    const where = "in your Private pages";
    expect(pastLine(job(), where, true)).toMatch(/^“Export” will be put in your Private pages, and its files are being uploaded\. .*cancel it and start again\.$/);
    expect(pastLine(job(), where, false)).toMatch(/and not all its files have arrived\./);
    for (const state of ["reading", "ready"] as const) expect(pastLine(job({ state }), where, false)).toMatch(/its files are uploaded\. To change either, cancel it/);
    expect(pastLine(job({ state: "writing" }), where, false)).toMatch(/can't be changed now\.$/);
    expect(pastLine(job({ state: "done" }), where, false)).toMatch(/^“Export” was put in your Private pages\. That import is over/);
  });
});

describe("negative", () => {
  it("has nothing to decide where nothing would come of it", () => {
    const unsure = column({ index: 1, readings: ["date-dmy"] });
    expect(toDecide(database({ refused: "too many rows", columns: [unsure] }))).toBe(false);
    // Imported before: it stays as it is.
    expect(toDecide(database({ fixed: true, columns: [{ ...unsure, written: "date" }] }))).toBe(false);
    expect(toDecide(database({ folder: true, fixed: true, choice: { title: null, columns: [], as: "pages" }, columns: [unsure] }))).toBe(false);
    // The column its row titles come from is text whatever it could be.
    expect(toDecide(database({ choice: { title: 1, columns: [] }, columns: [unsure] }))).toBe(false);
    // Every reading gives the same values.
    expect(needsLook(column({ type: "number", readings: ["number-comma"], alike: true }))).toBe(false);
  });

  it("still points at an unsure column whose readings are alike", () => {
    expect(needsLook(column({ confidence: "needs-confirmation", readings: ["number-comma"], alike: true }))).toBe(true);
  });

  it("says nothing aloud of another member's import, or one that stopped or was taken back", () => {
    expect(saidLine(job({ state: "writing", mine: false }))).toBe("");
    expect(saidLine(job({ state: "done", takenBack: { at: "", pages: 1, databases: 0, rows: 0, stayed: 0 } }))).toBe("");
    expect(saidLine(job({ state: "cancelled" }))).toBe("");
    expect(saidLine(job({ state: "done" }))).toBe("The import is done.");
  });
});

describe("edge cases", () => {
  it("counts an import that only brings records up to date by its parts", () => {
    const none = { counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, left: [], moved: { pages: 0, rows: 0, ofPages: 0, ofRows: 0 } };
    expect(progressLine(job({ state: "writing", progress: { batches: 2, done: 1 }, result: none }))).toBe("Moved part 1 of 2");
  });

  it("has no reason for a page that's only one of a few", () => {
    expect(worthLine({ id: "p", title: "P", kind: "page", links: 0, tables: 0, changed: 0, rows: 0 })).toBe("");
  });

  it("counts what isn't named, with and without names beside it", () => {
    const fix = { label: "x", plain: null, count: 1, pages: [], files: [], more: 0 };
    expect(moreLine(fix)).toBeNull();
    expect(moreLine({ ...fix, more: 1 })).toBe("1 file");
    expect(moreLine({ ...fix, more: 1200, files: ["a.md"] })).toBe("and 1,200 more");
  });

  it("says what went wrong, whatever was thrown", () => {
    expect(messageOf(new Error("no"))).toBe("no");
    expect(messageOf("plain")).toBe("plain");
  });
});
