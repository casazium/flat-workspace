import { describe, expect, it } from "vitest";
import type { JobState, JobView } from "./client.ts";
import { entryOf, shownStep, stepName, STEPS, stepOf, type Step } from "./steps.ts";

/** Which step an import is at, and which to show when Back asks for another (decision 0198). */
const job = (state: JobState, over: Partial<JobView> = {}): JobView => ({
  id: "j_1",
  mine: true,
  state,
  destination: "private",
  parentId: null,
  sourceKey: "Team",
  problem: null,
  files: { count: 0, bytes: 0, received: 0, incomplete: [] },
  progress: { batches: null, done: 0 },
  preview: null,
  result: null,
  createdAt: "",
  finishedAt: null,
  ...over,
});
const TAKEN = { at: "", pages: 1, databases: 0, rows: 0, stayed: 0 };

describe("positive", () => {
  it("puts each state of the member's own import at its step", () => {
    const at = (["uploading", "reading", "ready", "writing", "done", "failed", "cancelled"] as const).map((s) => stepOf(job(s)));
    expect(at).toEqual(["files", "found", "found", "moving", "look", null, null]);
  });

  it("shows where the import is when nothing else is asked for", () => {
    expect(shownStep(null, null)).toEqual({ step: "where", past: false });
    expect(shownStep(job("writing"), null)).toEqual({ step: "moving", past: false });
  });

  it("goes to the files before there's an import, and to the tables of one that's read", () => {
    expect(shownStep(null, "files")).toEqual({ step: "files", past: false });
    expect(shownStep(job("ready"), "tables")).toEqual({ step: "tables", past: false });
    expect(shownStep(job("ready"), "found")).toEqual({ step: "found", past: false });
  });

  it("reads back what it wrote in the browser's history", () => {
    const entry = { importStep: "tables", importJob: "j_1", importFrom: "found" } as const;
    expect(entryOf(entry)).toEqual(entry);
    const first = { importStep: "files", importJob: null, importTo: { destination: "page", parentId: "p_1" } } as const;
    expect(entryOf(structuredClone(first))).toEqual(first);
    expect(entryOf({ importStep: "where", importJob: null, importTo: { destination: "top" } })).toEqual({ importStep: "where", importJob: null, importTo: { destination: "top" } });
  });

  it("names every step", () => {
    expect(STEPS.map(([key]) => stepName(key))).toEqual(["Where it goes", "Bring your files", "What we found", "Your tables", "Moving", "Look it over"]);
  });
});

describe("negative", () => {
  it("has no steps for another member's import, or one taken back", () => {
    expect(stepOf(job("writing", { mine: false }))).toBeNull();
    expect(stepOf(job("done", { takenBack: TAKEN }))).toBeNull();
    expect(shownStep(job("ready", { mine: false }), "tables")).toEqual({ step: null, past: false });
    expect(shownStep(job("cancelled"), "files")).toEqual({ step: null, past: false });
  });

  it.each([
    ["ready", "files"],
    ["writing", "tables"],
    ["writing", "where"],
    ["done", "moving"],
    ["done", "found"],
    ["uploading", "where"],
  ] as [JobState, Step][])("says of an import that's %s that the step “%s” is over", (state, step) => {
    expect(shownStep(job(state), step)).toEqual({ step, past: true });
  });

  it.each([
    ["uploading", "found", "files"],
    ["reading", "tables", "found"],
    ["ready", "moving", "found"],
    ["ready", "look", "found"],
  ] as [JobState, Step, Step][])("shows an import that's %s where it is when “%s” is asked for", (state, asked, step) => {
    expect(shownStep(job(state), asked)).toEqual({ step, past: false });
  });

  it("takes no step it doesn't know from the history", () => {
    for (const state of [null, undefined, "files", 3, [], {}, { importStep: "elsewhere" }, { importStep: null }, { importStep: ["files"] }]) expect(entryOf(state)).toBeNull();
  });
});

describe("edge cases", () => {
  it("shows the first step for a later one's entry once there's no import", () => {
    for (const asked of ["found", "tables", "moving", "look"] as const) expect(shownStep(null, asked)).toEqual({ step: "where", past: false });
  });

  it("drops a destination that isn't whole, and keeps the step", () => {
    for (const importTo of [null, 1, {}, { destination: "moon" }, { destination: "page" }, { destination: "page", parentId: 4 }, { destination: "top", parentId: "p_1" }]) {
      expect(entryOf({ importStep: "files", importJob: 7, importTo })).toEqual({ importStep: "files", importJob: null });
    }
    expect(entryOf({ importStep: "files", importFrom: "nowhere" })).toEqual({ importStep: "files", importJob: null });
  });

  it("treats an import from a server that says nothing of taking back as its own state", () => {
    const { takenBack: _, ...before } = job("done", { takenBack: null });
    expect(stepOf(before)).toBe("look");
  });
});
