import { BODY, jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { rand } from "./fuzz.ts";
import { copyDoc, fullCheck, GateRejection, PAGE_FULL, REJECTED, UpdateGate } from "./gate.ts";
import { MAX_GONE, MAX_MENDED } from "./mend.ts";
import { edit, elements, firstText, tableCell } from "./testkit.ts";

/** Two people changing one table at once (decision 0205): the gate evens out what their changes make together. */
const gates: UpdateGate[] = [];
afterEach(async () => {
  for (const gate of gates.splice(0)) gate.destroy();
  await new Promise((resolve) => setImmediate(resolve));
});

let n = 0;
const json = (rows: string[][], header = false) => ({
  type: "table",
  attrs: { id: `t_${n++}` },
  content: rows.map((row, r) => ({ type: "tableRow", content: row.map((text) => ({ type: "tableCell", attrs: { header: header && r === 0, align: null }, content: [{ type: "paragraph", attrs: { id: `p_${n++}` }, content: text === "" ? [] : [{ type: "text", text }] }] })) })),
});
/** A page with a table, and two people who have it open. */
function setup(rows: string[][], { header = false, maxPageBytes }: { header?: boolean; maxPageBytes?: number } = {}) {
  const live = jsonToYDoc({ type: "doc", content: [json(rows, header), { type: "paragraph", attrs: { id: `p_${n++}` } }] });
  const gate = new UpdateGate(live, maxPageBytes === undefined ? {} : { maxPageBytes });
  gates.push(gate);
  const sent: Uint8Array[] = [];
  live.on("update", (update: Uint8Array) => void sent.push(update));
  return { live, gate, sent, people: [copyDoc(live), copyDoc(live)] as [Y.Doc, Y.Doc] };
}
const tableIn = (doc: Y.Doc) => doc.getXmlFragment(BODY).get(0) as Y.XmlElement;
const rowsOf = (doc: Y.Doc) => tableIn(doc).toArray() as Y.XmlElement[];
const textOf = (cell: Y.XmlElement) => (cell.toArray() as Y.XmlElement[]).map((p) => p.toArray().join("")).join("|");
const rowsOf2 = (doc: Y.Doc, at: number) => (doc.getXmlFragment(BODY).get(at) as Y.XmlElement).toArray() as Y.XmlElement[];
const grid = (doc: Y.Doc) => rowsOf(doc).map((row) => (row.toArray() as Y.XmlElement[]).map(textOf));
const headers = (doc: Y.Doc) => rowsOf(doc).map((row) => (row.toArray() as Y.XmlElement[]).map((cell) => cell.getAttribute("header") as unknown));

const addRow = (at: number, texts: string[], header = false) => (doc: Y.Doc) => {
  const row = new Y.XmlElement("tableRow");
  row.insert(0, texts.map((text) => tableCell(text, header)));
  tableIn(doc).insert(at, [row]);
};
const addColumn = (at: number, text = "") => (doc: Y.Doc) => rowsOf(doc).forEach((row) => row.insert(at, [tableCell(text)]));
const removeRow = (at: number) => (doc: Y.Doc) => tableIn(doc).delete(at, 1);
const removeColumn = (at: number) => (doc: Y.Doc) => rowsOf(doc).forEach((row) => row.delete(at, 1));

/** Both change the table without having seen the other's, and the page service gets the one and then the other. */
function atOnce({ live, gate, sent, people }: ReturnType<typeof setup>, first: (doc: Y.Doc) => void, second: (doc: Y.Doc) => void): string[][] {
  const updates = [first, second].map((change, i) => edit(people[i]!, () => change(people[i]!)));
  for (const update of updates) {
    const before = sent.length;
    gate.check(update);
    // What mends it goes with the change, so nobody is sent the table uneven.
    expect(sent.length).toBe(before + 1);
    fullCheck(live);
    expect(gate.inSync()).toBe(true);
  }
  for (const person of people) {
    for (const update of sent) Y.applyUpdate(person, update);
    expect(fullCheck(person).eq(fullCheck(live))).toBe(true);
  }
  return grid(live);
}
const AB = [["a", "b"], ["c", "d"], ["e", "f"]];
const ids = (doc: Y.Doc) => elements(doc.getXmlFragment(BODY), "paragraph").map((p) => p.getAttribute("id"));

/** The gate refuses it, and nothing changes. */
const refuse = ({ gate, live }: ReturnType<typeof setup>, update: Uint8Array, reason: RegExp, code = REJECTED) => {
  const before = Y.encodeStateAsUpdate(live);
  let error: unknown;
  try {
    gate.check(update);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(GateRejection);
  expect(error).toMatchObject({ code, reason: expect.stringMatching(reason) });
  expect(Y.encodeStateAsUpdate(live)).toEqual(before);
  expect(gate.inSync()).toBe(true);
};

describe("positive", () => {
  it.each<[string, (doc: Y.Doc) => void, (doc: Y.Doc) => void, string[][]]>([
    ["a row, then a column at the end", addRow(1, ["x", "y"]), addColumn(2), [["a", "b", ""], ["x", "y", ""], ["c", "d", ""], ["e", "f", ""]]],
    ["a row, then a column in the middle, which the row gets in the same place", addRow(1, ["x", "y"]), addColumn(1, "n"), [["a", "n", "b"], ["x", "", "y"], ["c", "n", "d"], ["e", "n", "f"]]],
    ["a column, then a row", addColumn(0, "n"), addRow(3, ["", ""]), [["n", "a", "b"], ["n", "c", "d"], ["n", "e", "f"], ["", "", ""]]],
    ["an empty row, then a column taken out", addRow(1, ["", ""]), removeColumn(0), [["b"], [""], ["d"], ["f"]]],
    ["a column taken out, then an empty row", removeColumn(1), addRow(0, ["", ""]), [[""], ["a"], ["c"], ["e"]]],
    ["two columns", addColumn(2, "1"), addColumn(0, "2"), [["2", "a", "b", "1"], ["2", "c", "d", "1"], ["2", "e", "f", "1"]]],
    ["a row taken out, and a column added", removeRow(1), addColumn(1, "n"), [["a", "n", "b"], ["e", "n", "f"]]],
  ])("evens out %s", (_what, first, second, after) => {
    expect(atOnce(setup(AB), first, second)).toEqual(after);
  });

  it("puts the cell where the column went, though the same change added a row too", () => {
    const both = (doc: Y.Doc) => (addColumn(0, "n")(doc), addRow(0, ["1", "2", "3"])(doc));
    expect(atOnce(setup(AB), addRow(3, ["x", "y"]), both)).toEqual([["1", "2", "3"], ["n", "a", "b"], ["n", "c", "d"], ["n", "e", "f"], ["", "x", "y"]]);
  });

  it("gives each cell it adds an id of its own, and lets its text be typed in and commented on", () => {
    const on = setup(AB);
    atOnce(on, (doc) => (addRow(1, ["x", "y"])(doc), addRow(1, ["z", "w"])(doc)), addColumn(2));
    // The first column's were there before, and the ones without are the test's own.
    const made = ids(on.live).filter((id) => id?.startsWith("b_"));
    expect(made).toHaveLength(2);
    expect(new Set(made).size).toBe(2);
    for (const id of made) expect(id).toMatch(/^b_[A-Za-z0-9_-]{16}$/);
    const typed = edit(on.people[0], () => {
      const cell = rowsOf(on.people[0])[1]!.get(2) as Y.XmlElement;
      (cell.get(0) as Y.XmlElement).insert(0, [new Y.XmlText("typed")]);
    });
    on.gate.check(typed);
    expect(grid(on.live)[1]).toEqual(["z", "w", "typed"]);
  });

  it("makes the cells it adds to a header row headers, and the others not", () => {
    const on = setup(AB, { header: true });
    atOnce(on, addRow(0, ["h", "i"], true), addColumn(2));
    expect(headers(on.live)).toEqual([[true, true, true], [true, true, false], [false, false, false], [false, false, false]]);
  });

  it("goes by what the change did and not by what most rows have, so nothing written moves to another column", () => {
    const rows = (...texts: string[][]) => (doc: Y.Doc) => texts.forEach((row) => addRow(rowsOf(doc).length, row)(doc));
    const three = rows(["", ""], ["", ""], ["", ""]);
    const blank = ["", "", ""];
    for (const turn of [0, 1]) {
      const both = (one: (doc: Y.Doc) => void, two: (doc: Y.Doc) => void) => (turn === 0 ? [one, two] : [two, one]) as [typeof one, typeof two];
      expect(atOnce(setup([["a", ""], ["c", "d"]]), ...both(three, addColumn(0)))).toEqual([["", "a", ""], ["", "c", "d"], blank, blank, blank]);
      expect(atOnce(setup([["", "b"], ["c", "d"]]), ...both(three, addColumn(1, "mid")))).toEqual([["", "mid", "b"], ["c", "mid", "d"], blank, blank, blank]);
      expect(atOnce(setup([["a", "b"], ["c", "d"]]), ...both(three, removeColumn(0)))).toEqual([["b"], ["d"], [""], [""], [""]]);
    }
  });

  it("places the row of someone who is several columns behind, by which came and went last", () => {
    const on = setup(AB);
    const far = copyDoc(on.live);
    const step = (change: (doc: Y.Doc) => void) => {
      const doc = copyDoc(on.live);
      on.gate.check(edit(doc, () => change(doc)));
    };
    step(addColumn(0, "1"));
    step(addColumn(2, "2"));
    on.gate.check(edit(far, () => addRow(3, ["x", "y"])(far)));
    expect(grid(on.live)).toEqual([["1", "a", "2", "b"], ["1", "c", "2", "d"], ["1", "e", "2", "f"], ["", "x", "", "y"]]);
  });

  it("knows a row that comes with a column has it, and lacks the one its author hadn't seen", () => {
    const on = setup(AB);
    const [one, two] = on.people;
    on.gate.check(edit(one, () => addColumn(0, "1")(one)));
    on.gate.check(Y.mergeUpdates([addColumn(2, "n"), addRow(3, ["x", "y", "z"])].map((change) => edit(two, () => change(two)))));
    expect(grid(on.live)).toEqual([["1", "a", "b", "n"], ["1", "c", "d", "n"], ["1", "e", "f", "n"], ["", "x", "y", "z"]]);
  });

  it("places a row by what the table was when it was that wide, whatever came and went since", () => {
    const go = (rows: string[][], texts: string[], ...steps: ((doc: Y.Doc) => void)[]) => {
      const on = setup(rows);
      const far = copyDoc(on.live);
      for (const step of steps) {
        const doc = copyDoc(on.live);
        on.gate.check(edit(doc, () => step(doc)));
        // Someone else's refused change, which has the gate start its copy of the page anew.
        refuse(on, edit(copyDoc(on.live), (body) => body.insert(0, [new Y.XmlElement("script")])), /./);
      }
      on.gate.check(edit(far, () => addRow(rows.length, texts)(far)));
      fullCheck(on.live);
      return grid(on.live);
    };
    const two = [["A", "B"], ["a", "b"]];
    expect(go(two, ["x", "y"], addColumn(2, "n"))).toEqual([["A", "B", "n"], ["a", "b", "n"], ["x", "y", ""]]);
    expect(go(two, ["x", "y"], addColumn(1, "1"), addColumn(2, "2"), removeColumn(3))).toEqual([["A", "1", "2", ""], ["a", "1", "2", ""], ["x", "", "", "y"]]);
    const three = [["A", "B", "C"], ["a", "b", "c"]];
    expect(go(three, ["", "y", "z"], removeColumn(0))).toEqual([["B", "C"], ["b", "c"], ["y", "z"]]);
    expect(go(three, ["x", "", ""], removeColumn(1), removeColumn(1), addColumn(1, "n"))).toEqual([["A", "n"], ["a", "n"], ["x", ""]]);
  });

  it("has a column that stayed for its words be new to those who saw it go", () => {
    const on = setup([["A", "B", "C"], ["a", "b", "c"]]);
    const [far, other] = on.people;
    on.gate.check(edit(other, () => removeColumn(0)(other)));
    on.gate.check(edit(far, () => addRow(2, ["x", "y", "z"])(far)));
    on.gate.check(edit(other, () => addRow(2, ["y2", "z2"])(other)));
    expect(grid(on.live).toSorted()).toEqual([["", "B", "C"], ["", "b", "c"], ["", "y2", "z2"], ["x", "y", "z"]]);
  });

  it("reads a row by the columns its author had just deleted as gone", () => {
    const on = setup([["A", "B", "M"], ["a", "b", "m"]]);
    const far = copyDoc(on.live);
    for (const change of [addColumn(2, "1"), addColumn(3, "2"), removeColumn(4)]) {
      const doc = copyDoc(on.live);
      on.gate.check(edit(doc, () => change(doc)));
    }
    on.gate.check(Y.mergeUpdates([removeColumn(0), addRow(2, ["y", "m"])].map((change) => edit(far, () => change(far)))));
    expect(grid(on.live)).toEqual([["B", "1", "2", ""], ["b", "1", "2", ""], ["y", "", "", "m"]]);
  });

  it("takes the last columns for those a row lacks or has too many of, where nothing says which", () => {
    const narrow = setup([["A", "B"], ["a", "b"]]);
    const doc = copyDoc(narrow.live);
    narrow.gate.check(edit(doc, () => addColumn(2, "n")(doc)));
    // The page closed at the service, and opened again.
    const gate = new UpdateGate(narrow.live);
    gates.push(gate);
    gate.check(edit(narrow.people[0], () => addRow(2, ["x", "y"])(narrow.people[0])));
    expect(grid(narrow.live)[2]).toEqual(["x", "y", ""]);
    // One who hasn't seen that column either, but brings one of their own, has theirs.
    const own = narrow.people[1];
    gate.check(Y.mergeUpdates([addColumn(2, "own"), addRow(2, ["v", "w", "mine"])].map((change) => edit(own, () => change(own)))));
    const [names, mine] = [grid(narrow.live)[0]!, grid(narrow.live).find((row) => row.includes("mine"))!];
    expect(names[mine.indexOf("mine")]).toBe("own");
    const wide = setup([["A", "B"], ["a", "b"]]);
    wide.gate.check(edit(wide.people[0], () => addRow(2, ["x", "y", "z"])(wide.people[0])));
    expect(grid(wide.live)).toEqual([["A", "B", ""], ["a", "b", ""], ["x", "y", "z"]]);
  });

  it("finds the words in a row not seen, however many columns were deleted at once", () => {
    const names = Array.from({ length: MAX_GONE + 20 }, (_, i) => `c${i}`);
    const all = (doc: Y.Doc) => rowsOf(doc).forEach((row) => row.delete(0, names.length - 1));
    const row = names.map((_, i) => (i === 5 ? "word" : ""));
    expect(atOnce(setup([names]), addRow(1, row), all)).toEqual([["", names.at(-1)], ["word", ""]]);
  });

  it("remembers the columns deleted last, wherever they were", () => {
    const left = setup([Array.from({ length: MAX_GONE + 4 }, (_, i) => `c${i}`)]);
    const stepLeft = (change: (doc: Y.Doc) => void, doc = copyDoc(left.live)) => left.gate.check(edit(doc, () => change(doc)));
    for (let i = 0; i < MAX_GONE; i++) stepLeft(removeColumn(0));
    const behind = copyDoc(left.live);
    stepLeft(removeColumn(2));
    stepLeft(addRow(1, ["w", "x", "", "z"]), behind);
    expect(grid(left.live)[1]).toEqual(["w", "x", "z"]);

    const names = Array.from({ length: MAX_GONE + 3 }, (_, i) => `c${i}`);
    const on = setup([names, names]);
    const step = (change: (doc: Y.Doc) => void, doc = copyDoc(on.live)) => on.gate.check(edit(doc, () => change(doc)));
    for (let i = 0; i < MAX_GONE; i++) step(removeColumn(3));
    const far = copyDoc(on.live);
    step(removeColumn(0));
    step(addRow(2, ["", "x", "y"]), far);
    expect(grid(on.live)).toEqual([["c1", "c2"], ["c1", "c2"], ["x", "y"]]);
    const columns = [...(on.gate as unknown as { columns: Map<string, unknown[]> }).columns.values()];
    expect(columns.map((each) => each.length)).toEqual([2 + MAX_GONE]);
  });

  it("doesn't remember a table of very many columns", () => {
    const on = setup([["x"]]);
    const { columns } = on.gate as unknown as { columns: Map<string, unknown[]> };
    const widen = (count: number) => on.gate.check(edit(copyDoc(on.live), (body) => elements(body, "tableRow")[0]!.insert(0, Array.from({ length: count }, () => tableCell("")))));
    widen(999);
    expect([...columns.values()].map((each) => each.length)).toEqual([1_000]);
    widen(1);
    expect(columns.size).toBe(0);
  });

  it("remembers so many tables, those changed last, and nothing of a refused change", () => {
    const live = jsonToYDoc({ type: "doc", content: Array.from({ length: 205 }, () => json([["x"]])) });
    const gate = new UpdateGate(live);
    gates.push(gate);
    const { columns } = gate as unknown as { columns: Map<string, unknown[]> };
    const bad = edit(copyDoc(live), (body) => {
      addColumn(0)(body.doc!);
      body.insert(0, [new Y.XmlElement("script")]);
    });
    expect(() => gate.check(bad)).toThrow(GateRejection);
    expect(columns.size).toBe(0);
    const id = (at: number) => Object.values((live.getXmlFragment(BODY).get(at) as Y.XmlElement)._item!.id).join(":");
    const widen = (at: number) => gate.check(edit(copyDoc(live), (body) => ((body.get(at) as Y.XmlElement).get(0) as Y.XmlElement).insert(0, [tableCell("n")])));
    for (let i = 0; i < 200; i++) widen(i);
    widen(0);
    for (let i = 200; i < 205; i++) widen(i);
    expect([columns.size, ...[0, 5, 6, 204].map((at) => columns.has(id(at)))]).toEqual([200, true, false, true, true]);
  });

  it("leaves a new row of headers at the top as it is", () => {
    const on = setup(AB);
    atOnce(on, addRow(0, ["h", "i"], true), addColumn(2));
    expect(headers(on.live)).toEqual([[true, true, true], ...[1, 2, 3].map(() => [false, false, false])]);
  });

  it("places the row of someone who hasn't seen two columns go, and keeps the one with words in it", () => {
    const go = (texts: string[]) => {
      const on = setup([["a", "b", "c", "d"], ["e", "f", "g", "h"]]);
      const far = copyDoc(on.live);
      for (const at of [2, 0]) {
        const doc = copyDoc(on.live);
        on.gate.check(edit(doc, () => removeColumn(at)(doc)));
      }
      expect(grid(on.live)).toEqual([["b", "d"], ["f", "h"]]);
      on.gate.check(edit(far, () => addRow(2, texts)(far)));
      fullCheck(on.live);
      return grid(on.live);
    };
    expect(go(["", "x", "", "y"])).toEqual([["b", "d"], ["f", "h"], ["x", "y"]]);
    expect(go(["w", "x", "", "y"])).toEqual([["", "b", "d"], ["", "f", "h"], ["w", "x", "y"]]);
    expect(go(["", "x", "w", "y"])).toEqual([["b", "", "d"], ["f", "", "h"], ["x", "w", "y"]]);
  });

  it("goes by what was done to most rows, and by nothing put in and taken out again in between", () => {
    const uneven = (doc: Y.Doc) => rowsOf(doc).forEach((row, r) => row.insert(r === 0 ? 1 : 0, [tableCell("n")]));
    expect(atOnce(setup(AB), addRow(3, ["x", "y"]), uneven)).toEqual([["a", "n", "b"], ["n", "c", "d"], ["n", "e", "f"], ["", "x", "y"]]);
    const on = setup(AB);
    const [one, two] = on.people;
    on.gate.check(edit(one, () => addRow(3, ["x", "y"])(one)));
    on.gate.check(Y.mergeUpdates([addColumn(0), removeColumn(0), addColumn(2)].map((change) => edit(two, () => change(two)))));
    expect(grid(on.live)).toEqual([["a", "b", ""], ["c", "d", ""], ["e", "f", ""], ["x", "y", ""]]);
  });

  it("keeps a header column one, and a column's alignment, in the cells it adds", () => {
    const live = jsonToYDoc({ type: "doc", content: [{ type: "table", attrs: { id: "aligned" }, content: [1, 2, 3].map((r) => ({ type: "tableRow", content: [true, r === 1].map((header) => ({ type: "tableCell", attrs: { header, align: header ? null : "right" }, content: [{ type: "paragraph", attrs: { id: `p_${n++}` } }] })) })) }] });
    const gate = new UpdateGate(live);
    gates.push(gate);
    const [one, two] = [copyDoc(live), copyDoc(live)];
    gate.check(edit(one, () => {
      addRow(3, ["", ""])(one);
      (rowsOf(one)[3]!.get(0) as Y.XmlElement).setAttribute("header", true as unknown as string);
    }));
    gate.check(edit(two, () => rowsOf(two).forEach((row, r) => {
      (row.get(0) as Y.XmlElement).setAttribute("header", (r === 0) as unknown as string);
      const [first, last] = [tableCell("", true), tableCell("", r === 0)];
      last.setAttribute("align", "center");
      row.insert(0, [first]);
      row.insert(3, [last]);
    })));
    expect(headers(live)).toEqual([[true, true, true, true], ...[2, 3, 4].map(() => [true, false, false, false])]);
    expect((rowsOf(live)[3]!.get(3) as Y.XmlElement).getAttribute("align")).toBe("center");
    fullCheck(live);
  });

  it("takes back a column someone undoes though the row has words beside an empty cell", () => {
    const on = setup([["a", "b", "c"], ["d", "e", "f"]]);
    const [one, two] = on.people;
    const undo = new Y.UndoManager(two.getXmlFragment(BODY), { trackedOrigins: new Set(["me"]) });
    on.gate.check(edit(one, () => addRow(2, ["x", "y", ""])(one)));
    const updates: Uint8Array[] = [];
    two.on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && updates.push(u));
    two.transact(() => addColumn(1)(two), "me");
    on.gate.check(updates.pop()!);
    for (const u of on.sent) Y.applyUpdate(two, u, "server");
    expect(grid(two)[2]).toEqual(["x", "", "y", ""]);
    undo.undo();
    on.gate.check(Y.mergeUpdates(updates));
    expect(grid(on.live)).toEqual([["a", "b", "c"], ["d", "e", "f"], ["x", "y", ""]]);
  });

  it("takes back a column someone undoes after it was given to another's row", () => {
    const on = setup(AB);
    const [one, two] = on.people;
    const undo = new Y.UndoManager(two.getXmlFragment(BODY), { trackedOrigins: new Set(["me"]) });
    on.gate.check(edit(one, () => addRow(1, ["x", "y"])(one)));
    const updates: Uint8Array[] = [];
    two.on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && updates.push(u));
    two.transact(() => addColumn(1, "n")(two), "me");
    on.gate.check(updates.pop()!);
    for (const u of on.sent) Y.applyUpdate(two, u, "server");
    expect(grid(two)[1]).toEqual(["x", "", "y"]);
    undo.undo();
    expect(grid(two)[1]).toEqual(["x", "", "y"]);
    on.gate.check(Y.mergeUpdates(updates));
    expect(grid(on.live)).toEqual([["a", "b"], ["x", "y"], ["c", "d"], ["e", "f"]]);
    fullCheck(on.live);
  });
});

describe("negative", () => {
  it("leaves a new table that is uneven, and an uneven one with something else in it, to be refused", () => {
    const on = setup(AB);
    refuse(on, edit(on.people[0], (body) => {
      const made = new Y.XmlElement("table");
      const [one, two] = [new Y.XmlElement("tableRow"), new Y.XmlElement("tableRow")];
      one.insert(0, [tableCell("x")]);
      two.insert(0, [tableCell("x"), tableCell("y")]);
      made.insert(0, [one, two]);
      body.insert(0, [made]);
    }), /same width/);
    refuse(on, edit(copyDoc(on.live), (body) => (body.get(0) as Y.XmlElement).insert(0, [new Y.XmlElement("paragraph")])), /invalid content/);
    refuse(on, edit(copyDoc(on.live), (body) => elements(body, "tableRow")[0]!.insert(0, [new Y.XmlElement("paragraph")])), /invalid content/);
    refuse(on, edit(copyDoc(on.live), (body) => elements(body, "tableRow")[0]!.insert(0, [new Y.XmlElement("tableCell")])), /invalid content/);
  });

  it("refuses a change that would take more cells than it may add, and takes one just under", () => {
    const rows = Array.from({ length: 51 }, () => ["x"]);
    const wide = (cells: number) => (body: Y.XmlFragment) => elements(body, "tableRow")[0]!.insert(0, Array.from({ length: cells }, () => tableCell("w")));
    const on = setup(rows);
    refuse(on, edit(copyDoc(on.live), wide(MAX_MENDED / 50 + 1)), /same width/);
    on.gate.check(edit(copyDoc(on.live), wide(MAX_MENDED / 50)));
    expect(new Set(grid(on.live).map((row) => row.length))).toEqual(new Set([MAX_MENDED / 50 + 1]));
  });

  it("knows the ids it gave, and refuses a block that takes one; and counts all a change's tables together", () => {
    const on = setup(AB);
    atOnce(on, addRow(1, ["x", "y"]), addColumn(2));
    const made = ids(on.live).find((id) => id?.startsWith("b_"))!;
    refuse(on, edit(copyDoc(on.live), (body) => {
      const p = new Y.XmlElement("paragraph");
      p.setAttribute("id", made);
      body.insert(0, [p]);
    }), /duplicate block id/);

    const live = jsonToYDoc({ type: "doc", content: [1, 2].map(() => json(Array.from({ length: 11 }, () => ["x"]))) });
    const gate = new UpdateGate(live);
    gates.push(gate);
    const widen = (cells: number) => edit(copyDoc(live), (body) => elements(body, "table").forEach((t) => (t.get(0) as Y.XmlElement).insert(0, Array.from({ length: cells }, () => tableCell("w")))));
    refuse({ ...on, live, gate }, widen(60), /same width/);
    gate.check(widen(50));
    fullCheck(live);
  });

  it("refuses at once a change that would have it take out or put in far more", () => {
    for (const rows of [3, 2_000]) {
      const on = setup(Array.from({ length: rows }, () => ["x"]));
      const update = edit(copyDoc(on.live), (body) => elements(body, "tableRow")[0]!.insert(0, Array.from({ length: 20_000 / (rows === 3 ? 1 : 10) }, () => tableCell(""))));
      refuse(on, update, /same width/);
    }
  });

  it("takes no longer for what a few bytes delete than for what the page holds", () => {
    const many = (count: number, text = "") => Array.from({ length: count }, () => tableCell(text));
    /** What the gate takes for the two changes, in times what it takes to put the cells in: machines differ several times over. */
    const measure = (): number => {
      const live = jsonToYDoc({ type: "doc", content: [json([[""]]), json([[""]])] });
      const gate = new UpdateGate(live);
      gates.push(gate);
      const person = copyDoc(live);
      const wide = (at: number) => rowsOf2(person, at)[0]!;
      const check = (update: Uint8Array): number => {
        const started = performance.now();
        gate.check(update);
        return performance.now() - started;
      };
      const putIn = check(edit(person, () => [0, 1].forEach((at) => wide(at).insert(0, many(8_000)))));
      // One of an even table, and one that rows come to in the same change: 8,000 columns gone, and 5,000 rows.
      const even = check(edit(person, () => wide(0).delete(0, 8_000)));
      const withRows = check(edit(person, (body) => {
        wide(1).delete(0, 8_000);
        (body.get(1) as Y.XmlElement).insert(0, Array.from({ length: 5_000 }, (_, r) => {
          const row = new Y.XmlElement("tableRow");
          row.insert(0, many(r === 0 ? 2 : 1));
          return row;
        }));
      }));
      fullCheck(live);
      const { columns } = gate as unknown as { columns: Map<string, unknown[]> };
      expect(Math.max(...[...columns.values()].map((each) => each.length))).toBeLessThanOrEqual(MAX_GONE + 2);
      return (even + withRows) / putIn;
    };
    // Something done for every column in every row would be forty million: 18 times or more. It is 2 to 9 times, more
    // after other tests than alone. A limit in seconds failed on a slow machine.
    expect(measure()).toBeLessThan(13);
  }, 30_000);

  it("counts what it adds towards the page's size", () => {
    const rows = Array.from({ length: 201 }, () => ["x"]);
    const size = Y.encodeStateAsUpdate(setup(rows).live).length;
    const on = setup(rows, { maxPageBytes: size + 4_000 });
    on.gate.check(edit(copyDoc(on.live), (body) => elements(body, "tableRow")[0]!.insert(0, [tableCell("w")])));
    refuse(on, edit(copyDoc(on.live), (body) => firstText(body).insert(0, "more")), /page larger/, PAGE_FULL);
  });
});

describe("edge cases", () => {
  it("never takes out anything written: the other rows grow instead", () => {
    expect(atOnce(setup(AB), removeColumn(1), addRow(3, ["x", "y"]))).toEqual([["a", ""], ["c", ""], ["e", ""], ["x", "y"]]);
    expect(atOnce(setup(AB), removeColumn(1), addRow(3, ["", "y"]))).toEqual([["a", ""], ["c", ""], ["e", ""], ["", "y"]]);
  });

  it("keeps a cell with only a line break or a mention in it", () => {
    for (const name of ["hardBreak", "mention"]) {
      const on = setup(AB);
      const [one, two] = on.people;
      const first = edit(one, () => removeColumn(1)(one));
      const second = edit(two, () => {
        addRow(3, ["x", ""])(two);
        const atom = new Y.XmlElement(name);
        if (name === "mention") for (const [key, value] of Object.entries({ kind: "user", targetId: "u_1" })) atom.setAttribute(key, value);
        ((rowsOf(two)[3]!.get(1) as Y.XmlElement).get(0) as Y.XmlElement).insert(0, [atom]);
      });
      on.gate.check(first);
      on.gate.check(second);
      fullCheck(on.live);
      expect(grid(on.live).map((row) => row.length), name).toEqual([2, 2, 2, 2]);
    }
  });

  it("keeps one empty cell when each takes out what the other leaves", () => {
    expect(atOnce(setup([["a", "b"]]), removeColumn(0), removeColumn(1))).toEqual([[""]]);
    expect(atOnce(setup([["a"], ["b"]]), removeRow(0), removeRow(1))).toEqual([[""]]);
    expect(atOnce(setup([["a", "b"], ["c", "d"]]), removeColumn(0), removeColumn(1))).toEqual([[""], [""]]);
  });

  it("keeps a column added to a table of one row while another adds a row", () => {
    expect(atOnce(setup([["a"]]), addRow(1, [""]), addColumn(1))).toEqual([["a", ""], ["", ""]]);
  });

  it("mends two tables in one change, one in a quote, and leaves an even one as it is", () => {
    const live = jsonToYDoc({ type: "doc", content: [json(AB), { type: "quote", attrs: { id: "q" }, content: [{ type: "paragraph", attrs: { id: "qp" } }, json(AB)] }, json(AB)] });
    const gate = new UpdateGate(live);
    gates.push(gate);
    gate.check(edit(copyDoc(live), (body) => {
      const tables = elements(body, "table");
      for (const table of tables.slice(0, 2)) (table.get(0) as Y.XmlElement).insert(0, [tableCell("w")]);
    }));
    fullCheck(live);
    const widths = elements(live.getXmlFragment(BODY), "table").map((table) => (table.toArray() as Y.XmlElement[]).map((row) => row.length));
    expect(widths).toEqual([[3, 3, 3], [3, 3, 3], [2, 2, 2]]);
  });

  it("leaves a table alone that the same change takes out, and goes on after a refusal", () => {
    const on = setup(AB);
    // In two steps sent as one, as from someone who was offline: a cell put in and taken out in one step isn't sent.
    const widened = edit(on.people[0], (body) => elements(body, "tableRow")[0]!.insert(0, [tableCell("w")]));
    on.gate.check(Y.mergeUpdates([widened, edit(on.people[0], (body) => body.delete(0, 1))]));
    expect(elements(on.live.getXmlFragment(BODY), "table")).toHaveLength(0);
    // Nothing was made for it: only the page's first author and the person are in it.
    expect(on.live.store.clients.size).toBe(2);
    const again = setup(AB);
    const bad = edit(copyDoc(again.live), (body) => {
      elements(body, "tableRow")[0]!.insert(0, [tableCell("w")]);
      body.insert(0, [new Y.XmlElement("script")]);
    });
    expect(() => again.gate.check(bad)).toThrow(GateRejection);
    expect(atOnce(again, addRow(0, ["", ""]), addColumn(2))).toEqual([["", "", ""], ["a", "b", ""], ["c", "d", ""], ["e", "f", ""]]);
  });

  it("keeps what is typed in the column it was typed in, through 1,200 changes by three people who are behind each other", () => {
    let [words, mended] = [0, 0];
    for (let seed = 1; seed <= 12; seed++) {
      const r = rand(seed);
      // The first row names the columns, and what is typed says which it was typed in.
      // Columns only come, or only go: a row by someone who has missed one of each looks whole (decision 0205).
      const grows = seed % 2 === 0;
      const on = setup(grows ? [["A", "B"], ["", ""]] : [[..."ABCDEFGHIJKLMN"], Array.from({ length: 14 }, () => "")]);
      const people = [0, 1, 2].map(() => ({ doc: copyDoc(on.live), seen: 0, out: [] as Uint8Array[], turn: false }));
      const send = (person: (typeof people)[number]) => {
        person.out.splice(0).forEach((update) => on.gate.check(update));
        person.turn = false;
      };
      const read = (person: (typeof people)[number]) => {
        for (; person.seen < on.sent.length; person.seen++) Y.applyUpdate(person.doc, on.sent[person.seen]!);
      };
      for (let i = 0; i < 100; i++) {
        const person = r.pick(people);
        const { doc } = person;
        send(person);
        // One person's at a time: which of two changes a row's author had seen can't be told (decision 0205).
        const change = r.pick(["row", "column", "type", "type", "type", grows ? "row" : "remove column"]);
        const turn = change === (grows ? "column" : "remove column") && people.every((other) => !other.turn);
        if (r.chance(0.4) || turn) read(person);
        const cells = grid(doc);
        if (cells.some((row) => row.length !== cells[0]!.length)) read(person);
        const [height, width] = [cells.length, cells[0]!.length];
        const [row, column] = [1 + Math.floor(r.int(height - 1)), Math.floor(r.int(width))];
        person.turn = turn;
        person.out.push(edit(doc, () => {
          if (change === "row" || height === 1) addRow(1 + Math.floor(r.int(height)), Array.from({ length: width }, () => ""))(doc);
          else if (turn && grows) rowsOf(doc).forEach((element, at) => element.insert(column, [tableCell(at === 0 ? `K${i}` : "")]));
          else if (turn && width > 1 && cells.slice(1).every((each) => each[column] === "")) removeColumn(column)(doc);
          else if (cells[0]![column] !== "") ((rowsOf(doc)[row]!.get(column) as Y.XmlElement).get(0) as Y.XmlElement).push([new Y.XmlText(`${cells[0]![column]!};`)]);
        }));
      }
      people.forEach(send);
      people.forEach(read);
      fullCheck(on.live);
      const after = grid(on.live);
      after[0]!.forEach((name, c) => {
        const typed = new Set(after.slice(1).flatMap((row) => row[c]!.split(";").filter(Boolean)));
        words += typed.size;
        expect(typed.size, `${seed}: ${JSON.stringify(after)}`).toBeLessThanOrEqual(1);
        // A column one person took out and another typed in has lost its name.
        if (name !== "" && typed.size === 1) expect([...typed]).toEqual([name]);
      });
      mended += ids(on.live).filter((id) => id?.startsWith("b_")).length;
      for (const person of people) expect(grid(person.doc)).toEqual(after);
    }
    expect(words).toBeGreaterThan(30);
    expect(mended).toBeGreaterThan(20);
  });

  it("keeps the table even and everyone's text through 400 changes by three people who are behind each other", () => {
    for (let seed = 1; seed <= 4; seed++) {
      const r = rand(seed);
      const on = setup(AB);
      const people = [0, 1, 2].map(() => ({ doc: copyDoc(on.live), seen: 0, out: [] as Uint8Array[] }));
      let typed = 0;
      for (let i = 0; i < 100; i++) {
        const person = r.pick(people);
        const { doc } = person;
        const [height, width] = [rowsOf(doc).length, Math.min(...rowsOf(doc).map((row) => row.length))];
        const even = rowsOf(doc).every((row) => row.length === width);
        const blankColumn = (at: number) => grid(doc).every((row) => row[at] === "");
        const change = r.pick(["row", "column", "type", "type", "remove row", "remove column"]);
        const words = `w${seed}_${typed}`;
        person.out.push(edit(doc, () => {
          const [row, column] = [Math.floor(r.int(height)), Math.floor(r.int(Math.max(width, 1)))];
          if (change === "row") addRow(row, Array.from({ length: width }, () => ""))(doc);
          else if (change === "column") addColumn(column)(doc);
          // Only what has no words in it, so that all words should be there at the end.
          else if (change === "remove row" && height > 1 && grid(doc)[row]!.every((text) => text === "")) removeRow(row)(doc);
          else if (change === "remove column" && even && width > 1 && blankColumn(column)) removeColumn(column)(doc);
          else {
            typed++;
            ((rowsOf(doc)[0]!.get(0) as Y.XmlElement).get(0) as Y.XmlElement).push([new Y.XmlText(words)]);
          }
        }));
        // Some send and read at once, and some are far behind.
        if (r.chance(0.5)) {
          for (const update of person.out.splice(0)) on.gate.check(update);
          fullCheck(on.live);
          // What the gate takes the page's size to be is never less than it is.
          expect((on.gate as unknown as { size: number }).size).toBeGreaterThanOrEqual(Y.encodeStateAsUpdate(on.live).length);
          for (; person.seen < on.sent.length; person.seen++) Y.applyUpdate(doc, on.sent[person.seen]!);
        }
      }
      for (const person of people) for (const update of person.out) on.gate.check(update);
      fullCheck(on.live);
      expect(on.gate.inSync()).toBe(true);
      for (const person of people) {
        for (; person.seen < on.sent.length; person.seen++) Y.applyUpdate(person.doc, on.sent[person.seen]!);
        expect(grid(person.doc)).toEqual(grid(on.live));
      }
      const all = grid(on.live).flat().join(" ");
      const lost = Array.from({ length: typed }, (_, i) => `w${seed}_${i}`).filter((word) => !all.includes(word));
      expect(typed).toBeGreaterThan(20);
      // Words typed in a row or column that another was taking out as empty go with it.
      expect(lost.length, lost.join()).toBeLessThan(typed / 2);
    }
  });
});
