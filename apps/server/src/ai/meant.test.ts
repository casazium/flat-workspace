import { describe, expect, it } from "vitest";
import { atTop, idsIn, mendedId, namesTop, rowsLeft, rowsLeftTurn, withIds, type RowList } from "./meant.ts";

const A = "p_5DHFuU4CkSIqEPciDSMgza";
const B = "p_laVOUJ-9unZfoXwVyN91lX";
const C = "p_Sj2TaKrmCcBWPJWiLNTsD-";
const known = new Set([A, B, C]);
const call = (input: unknown, name = "get_page") => ({ id: "c", name, input });
const row = (n: number, cells: Record<string, unknown> = {}) => ({ id: `r${n}`, title: `Task ${n}`, cells });
const change = (n: number, shown = "High") => ({ rowId: `r${n}`, cells: [{ propertyId: "pr_p", name: "Priority", shown }] });

describe("positive", () => {
  it("collects the ids the model was given: in results, notes and earlier calls", () => {
    const ids = idsIn([
      { role: "user", text: `Fix it\n\n(The page I have open: ${A})` },
      { role: "assistant", text: "", calls: [call({ pageId: B })] },
      { role: "tool", results: [{ callId: "c", content: JSON.stringify({ rows: [{ id: C }] }), error: false }] },
    ]);
    expect([...ids]).toEqual([A, B, C]);
  });

  it("mends an id cut short, miscopied or with a letter more (seen of gpt-oss:20b)", () => {
    for (const [written, meant] of [["p_5DHFuU4CkSI...", A], ["p_5DHFuU4C3SIqEPciDSMgza", A], ["p_5DHFuU4CkSXIqEPciDSMgza", A], ["p_laVOUJ-9unZfoXwVyN86?", B], ["p_Sj2TaKrm…", C], [`fw-page:${B.slice(0, 18)}`, B]] as const) expect(mendedId(written, known), written).toBe(meant);
  });

  it("reads root as the top of the workspace, and takes it out", () => {
    for (const word of ["root", "ROOT", " Root ", "/", "0"]) {
      expect(namesTop(word), word).toBe(true);
      expect(atTop(call({ parentId: word, title: "x" })).input).toEqual({ title: "x" });
    }
  });

  it("names the rows left of the list whose rows were changed, but not those that read so already", () => {
    const list: RowList = [row(1), row(2, { Priority: "Low" }), row(3, { Priority: "High" }), row(4, { Priority: "Medium" })];
    expect(rowsLeft("Set all of Omar's tasks to high", [list], [change(1), change(2)]).map((r) => r.id)).toEqual(["r4"]);
    const { text } = rowsLeftTurn([row(4)], 5);
    expect(text).toContain(`"Task 4" (r4). Do the person's words`);
    expect(text).not.toContain("more, which");
  });
});

describe("negative", () => {
  it("leaves an id that is known, that it can't tell, or that is too short to know", () => {
    const twins = new Set([A, `${A.slice(0, 12)}AAAAAAAAAAAA`]);
    for (const [written, among] of [[A, known], ["p_5DHFuU4CkSI...", twins], ["p_5DHFuU4", known], ["p_unknownunknownunknown0", known], ["pr_1", known], ["Our plans", known], ["", known], [A.slice(0, 15), new Set<string>()]] as const) expect(mendedId(written, among), written).toBe(written);
  });

  it("takes no other name for the top: it may be a page's", () => {
    for (const name of ["Workspace", "Top", "Top level", "Root causes", "Home", "roots", "10", "", "東京", '"root"', "<root>", null, 0, undefined]) {
      expect(namesTop(name), String(name)).toBe(false);
      expect(atTop(call({ parentId: name })).input).toEqual({ parentId: name });
    }
  });

  it("leaves no rows where the words are of some, or of something else", () => {
    const list = [row(1), row(2), row(3)];
    for (const said of [
      "Mark Task 1 and Task 2 as done, and tell me all the tasks still open",
      "Mark Task 1 and Task 2 as done and list all the others",
      "Mark every task as done except Task 3",
      "Mark all but the last as done",
      "Set Task 1 and Task 2 to 5 hours each",
      "Which of all these are done?",
      "Set both to high, that's all",
      "Change every second task to done",
      "Mark all of them as done, not Task 3",
      "Should all of these be done?",
    ]) expect(rowsLeft(said, [list], [change(1), change(2)]), said).toEqual([]);
    for (const said of ["Mark all of them as done", "Set the priority of all Omar's tasks to high", "Move every open task to Friday", "Please push each of these back a week", "Change everything to high", "Set the priority to high for all Omar's tasks", "Mark all tasks that are not started as in progress", "Set all tasks without an owner to Omar", "Complete all of Omar's tasks", "Close all the open bugs", "All of Omar's tasks should be high"]) expect(rowsLeft(said, [list], [change(1), change(2)]), said).toHaveLength(1);
  });

  it("leaves no rows where not all were asked for, one was changed, or they aren't of one list", () => {
    const list = [row(1), row(2), row(3)];
    expect(rowsLeft("Set the first two to high", [list], [change(1), change(2)])).toEqual([]);
    expect(rowsLeft("Set all to high", [list], [change(1)])).toEqual([]);
    expect(rowsLeft("Set all to high", [list], [change(1), change(1)])).toEqual([]);
    expect(rowsLeft("Set all to high", [list], [change(1), change(9)])).toEqual([]);
    expect(rowsLeft("Set all to high", [], [change(1), change(2)])).toEqual([]);
    expect(rowsLeft("Set all to high", [list], [])).toEqual([]);
  });
});

describe("edge cases", () => {
  it("a call without an object for its input stays as it is, and one is never changed in place", () => {
    for (const input of [null, "root", 5, ["root"], undefined]) {
      expect(withIds(call(input), known).input).toEqual(input);
      expect(atTop(call(input)).input).toEqual(input);
    }
    const input = { parentId: "root", pageId: "p_5DHFuU4CkSI", rowId: 7 };
    expect(atTop(withIds(call(input), known)).input).toEqual({ pageId: A, rowId: 7 });
    expect(input.parentId).toBe("root");
  });

  it("ids are only those of this app's length, wherever they stand", () => {
    expect([...idsIn([{ role: "user", text: `p_short ${A}x (${B}) ${C}` }])]).toEqual([B, C]);
    expect(idsIn([]).size).toBe(0);
  });

  it("where the changes differ, or change no cells, no row reads so already", () => {
    const list = [row(1), row(2), row(3, { Priority: "High" })];
    expect(rowsLeft("Set each one", [list], [change(1), change(2, "Low")]).map((r) => r.id)).toEqual(["r3"]);
    expect(rowsLeft("Set each one", [list], [{ rowId: "r1", cells: [] }, { rowId: "r2", cells: [] }]).map((r) => r.id)).toEqual(["r3"]);
  });

  it("compares what is read with what a card shows, for yes and no, numbers, lists and blanks", () => {
    const values: Array<[unknown, string]> = [[true, "Yes"], [false, "No"], [45, "45"], [["a", "b"], "a, b"], [undefined, ""]];
    for (const [value, shown] of values) expect(rowsLeft("Set all", [[row(1), row(2), row(3, { Priority: value })]], [change(1, shown), change(2, shown)]), shown).toEqual([]);
  });

  it("knows a row that reads so by a namesake's id, or by a property's where two have one name", () => {
    const owner = (n: number) => ({ rowId: `r${n}`, cells: [{ propertyId: "pr_o", name: "Owner", shown: "Alex" }] });
    expect(rowsLeft("Give all to Alex", [[row(1), row(2), row(3, { Owner: "Alex (u_1)" }), row(4, { pr_o: "Alex" }), row(5, { Owner: "Alexa" })]], [owner(1), owner(2)]).map((r) => r.id)).toEqual(["r5"]);
  });

  it("takes the latest list that has them all, and names no more than fit in the answer", () => {
    expect(rowsLeft("Set all", [[row(1), row(2), row(3)], [row(1), row(2), row(4)], [row(8)]], [change(1), change(2)]).map((r) => r.id)).toEqual(["r4"]);
    const { text } = rowsLeftTurn([row(4), row(5), row(6)], 1);
    expect(text).toContain("(r4)");
    expect(text).not.toContain("(r5)");
    expect(text).toContain("There are 2 more");
  });
});
