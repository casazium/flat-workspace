import { describe, expect, it } from "vitest";
import { atTop, idsIn, mendedId, namesTop, onlyOutline, timesNamed, wantsBlank, wantsOnce, wantsShort, rowsLeft, rowsLeftTurn, withIds, type RowList } from "./meant.ts";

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

/** Pages to fill in where pages were asked for (decision 0185). */
describe("text that is only an outline", () => {
  it("positive: headings, labels, empty bullets and boxes, and words for what is to come", () => {
    for (const text of [
      "# Guests\n\n- \n\n# Food\n\n- \n",
      "Guests:\n\nFood:\n\nGames:",
      "## Newsletter",
      "- [ ] Item 1\n- [ ] Item 2",
      "# 会議の議題\n\n- 日時: \n- 場所：\n- 議題:\n 1. \n 2. \n",
      "**Date:**\n\n> \n\n---\n\n1. TBD\n2. ...\n* todo\n+ [Add notes here]",
      "- ",
      "## Notes\r\n\r\n-\r\n",
    ])
      expect([text, onlyOutline(text)]).toEqual([text, true]);
  });

  it("positive: labels with what is to come, and names in brackets; X alone may be meant", () => {
    expect([onlyOutline("Guests: TBD\nDate: ..."), onlyOutline("- [Add names here]"), onlyOutline("- Guest list placeholder"), onlyOutline("- X")]).toEqual([true, true, true, false]);
  });

  it("negative: headings alone, or a line across, have no empty place where that is asked", () => {
    for (const text of ["## Budget", "---", "## A\n\n***\n\n## B"]) expect([text, onlyOutline(text), onlyOutline(text, true)]).toEqual([text, true, false]);
    for (const text of ["## Budget\n\n- ", "Date:", "## A\n\nTBD"]) expect([text, onlyOutline(text, true)]).toEqual([text, true]);
  });

  it("negative: one line with words is enough, in any script", () => {
    for (const text of ["# Guests\n\n- Ana\n\n# Food\n\n- ", "Ideas", "## 議題\n\n- 進捗報告", "- [ ] Buy milk", "| Name | Age |\n| --- | --- |", "```\n# a comment\nrun()\n```", "Guests: Ana", "# A\n\n#hashtag", "- 42", "https://a.example"])
      expect([text, onlyOutline(text)]).toEqual([text, false]);
  });

  it("edge cases: no text is no outline; a long label is a sentence; a long text is read quickly", () => {
    for (const text of ["", " \n\t\n"]) expect(onlyOutline(text)).toBe(false);
    expect([onlyOutline(`${"a".repeat(40)}:`), onlyOutline(`${"a".repeat(41)}:`)]).toEqual([true, false]);
    for (const unit of ["- ", "add a ", "[", "# \n", "x", " ", "1. "]) {
      const from = performance.now();
      onlyOutline(unit.repeat(100_000 / unit.length));
      expect([unit, performance.now() - from < 500]).toEqual([unit, true]);
    }
  });
});

/** What the person's words say of how many, and of what is to be filled in (decision 0185). */
describe("one of a kind, and blanks", () => {
  it("positive: English that asks for no two of the same wants each once", () => {
    for (const text of ["Add three tasks: buy cake, order chairs, send invites", "Make a database of 5 houseplants", "Create a page called Ideas", "a table of my plants"]) expect([text, wantsOnce(text)]).toEqual([text, true]);
    for (const text of ["Create a blank page", "a decision log TEMPLATE", "just the headings", "add a row with no name"]) expect([text, wantsBlank(text)]).toEqual([text, true]);
  });
  it("negative: more of the same, other languages, or nothing to go by", () => {
    for (const text of ["Add two tasks that are both called Follow up", "add three rows called Test", "make the same table again", "add 2 new rows named X", "create a copy", "Ajoute une tâche : gâteau", "タスクを追加", "", "cake"]) expect([text, wantsOnce(text)]).toEqual([text, false]);
    for (const text of ["Create a page about cats", "information on forming a company", "", "空のページ"]) expect([text, wantsBlank(text)]).toEqual([text, false]);
  });
  it("edge cases: names are counted in any case, with marks that mean something in a pattern", () => {
    expect([timesNamed("Buy cake, buy CAKE", "cake "), timesNamed("a (b) c", "(b)"), timesNamed("", "x"), timesNamed("猫、猫", "猫"), timesNamed("the visits; revisit", "visit"), timesNamed("x", " "), timesNamed("learn C++, c", "c++")]).toEqual([2, 1, 0, 2, 0, 0, 1]);
  });
});

/** Whether one sentence is what the person asked for (decision 0196). */
describe("a page of one sentence", () => {
  it("positive: is told by the ways of asking for one", () => {
    for (const text of ["Create a page called Row sync check with one short sentence.", "a page with ONE sentence", "with a single line", "just a line about lunch", "only a sentence", "a short sentence is fine", "one line is enough", "a one-line page", "write a one-liner", "1 sentence", "three pages, one sentence each", "a very brief line"]) expect([text, wantsShort(text)]).toEqual([text, true]);
  });
  it("negative: isn't told by a short page, a line of something else, or more than one", () => {
    for (const text of ["add a page about lighthouses", "a short page about cats", "our line of products", "a page about line charts", "one line chart of sales", "one line item for each cost", "more than one sentence", "more than just a line please", "not just one line", "not only a sentence", "check every single line", "one page about lines", "someone lined it up"]) expect([text, wantsShort(text)]).toEqual([text, false]);
  });
  it("negative: isn't told where the one sentence is only a part of the page, or not enough", () => {
    for (const text of ["Write a project plan page. Start with a one-line summary, then goals and risks", "a page with a one sentence summary at the top", "one sentence, then the details", "a short sentence followed by a table", "a heading and one sentence", "at least one sentence", "longer than one sentence", "a full page, not a single sentence", "one sentence isn't enough", "one sentence isn’t enough"]) expect([text, wantsShort(text)]).toEqual([text, false]);
  });
  it("edge cases: no more than one is one; other languages and nothing tell nothing; a long message takes no time", () => {
    expect([wantsShort("no more than one sentence"), wantsShort("not more than one line"), wantsShort(""), wantsShort("une seule phrase"), wantsShort("一文だけのページ")]).toEqual([true, true, false, false, false]);
    const from = performance.now();
    for (const unit of ["one ", "a very short ", "not more than ", "just a "]) expect([unit, wantsShort(unit.repeat(20_000))]).toEqual([unit, false]);
    expect(performance.now() - from).toBeLessThan(500);
  });
});
