// @vitest-environment happy-dom
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { jsonToYDoc, schema } from "../index.ts";
import { acceptAnswer, ASSIST_CONTEXT, assistRange, findHeld, holdRange, NOTES, paragraphsOf, PLACEMENT, rangeAbove, separateUndo } from "./assist.ts";
import { editingExtensions } from "./editing.ts";
import { mountEditor } from "./mount.ts";

/** Inline assist in the editor (M6 PR 1): what a selection sends, holding it while the answer streams, and Accept. */
const para = (text: string, id: string | null = null) => ({ type: "paragraph", attrs: { id }, content: text === "" ? [] : [{ type: "text", text }] });
const heading = (text: string) => ({ type: "heading", attrs: { id: null, level: 2 }, content: [{ type: "text", text }] });
const code = (text: string) => ({ type: "code", attrs: { id: null }, content: [{ type: "text", text }] });
const cell = (text: string) => ({ type: "tableCell", content: [para(text)] });
const table = (...rows: string[][]) => ({ type: "table", attrs: { id: null }, content: rows.map((r) => ({ type: "tableRow", content: r.map(cell) })) });
const toggle = (summary: string, body: string) => ({ type: "toggle", attrs: { id: null }, content: [para(summary), para(body)] });

function stateOf(...blocks: object[]): EditorState {
  return EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content: blocks }) });
}
/** The position just before `text`. */
function at(state: EditorState, text: string): number {
  let found = -1;
  state.doc.descendants((node, pos) => {
    if (found === -1 && node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text);
    return found === -1;
  });
  if (found === -1) throw new Error(`no "${text}"`);
  return found;
}
const select = (state: EditorState, from: number, to: number) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
const selectText = (state: EditorState, text: string) => select(state, at(state, text), at(state, text) + text.length);
/** The page's blocks as type and text, for comparing. */
const blocksOf = (state: EditorState) => {
  const out: string[] = [];
  state.doc.descendants((node) => {
    if (node.isTextblock) out.push(`${node.type.name}:${node.textContent}`);
    return true;
  });
  return out;
};
const accept = (state: EditorState, placement: "replace" | "below", answer: string) => {
  const range = assistRange(state)!;
  const done = acceptAnswer(state, range, range, placement, answer)!;
  return { after: state.apply(done.tr), note: done.note };
};

const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});
function mount(ydoc: Y.Doc) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc, extensions: editingExtensions({}) });
  editors.push(editor);
  return editor;
}
function pair() {
  const a = jsonToYDoc({ type: "doc", content: [para("The quick brown fox", "b_one"), para("jumps over the lazy dog", "b_two")] });
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sync = () => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  return { first: mount(a), second: mount(b), sync };
}

describe("positive", () => {
  it("sends the selection with the text around it, blocks parted by blank lines", () => {
    const state = stateOf(para("Before it."), para("The middle bit"), para("After it."));
    const s = select(state, at(state, "middle"), at(state, "After") + 5);
    expect(assistRange(s)).toEqual({ from: at(state, "middle"), to: at(state, "After") + 5, text: "middle bit\n\nAfter", before: "Before it.\n\nThe ", after: " it.", widened: false });
  });

  it("replaces the selection with a one-paragraph answer, inside its block", () => {
    const { after, note } = accept(selectText(stateOf(para("Teh fox jumps.")), "Teh fox"), "replace", "The fox");
    expect([blocksOf(after), note]).toEqual([["paragraph:The fox jumps."], null]);
  });

  it("splits the block for an answer of several paragraphs, as a paste would", () => {
    const { after } = accept(selectText(stateOf(para("Start. Middle. End.")), "Middle."), "replace", "One.\n\nTwo.");
    expect(blocksOf(after)).toEqual(["paragraph:Start. One.", "paragraph:Two. End."]);
  });

  it("puts a summary or a continuation below the selection's block", () => {
    const state = selectText(stateOf(para("A long paragraph."), para("Next one.")), "long");
    const { after, note } = accept(state, "below", "Short.");
    expect([blocksOf(after), note]).toEqual([["paragraph:A long paragraph.", "paragraph:Short.", "paragraph:Next one."], "below"]);
    expect(PLACEMENT["summarize"]).toBe("below");
    expect(PLACEMENT["continue"]).toBe("below");
    expect(PLACEMENT["improve"]).toBe("replace");
  });

  it("holds the selection across someone else's edits, and Accept lands in the right place", () => {
    const { first, second, sync } = pair();
    first.commands.setTextSelection({ from: 5, to: 10 });
    const range = assistRange(first.state)!;
    expect(range.text).toBe("quick");
    const held = holdRange(first.state, range)!;
    // Someone else adds text before the selection while the answer streams.
    second.commands.insertContentAt(1, "Look: ");
    sync();
    const now = findHeld(first.state, held)!;
    expect(first.state.doc.textBetween(now.from, now.to)).toBe("quick");
    first.view.dispatch(acceptAnswer(first.state, held, now, "replace", "slow")!.tr);
    sync();
    expect(second.state.doc.textContent).toBe("Look: The slow brown foxjumps over the lazy dog");
  });

  it("an accepted answer is one step to undo, apart from the typing just before and after it", () => {
    const { first } = pair();
    const page = () => Array.from({ length: first.state.doc.childCount }, (_, i) => first.state.doc.child(i).textContent);
    // Typing just before, which the undo manager would otherwise gather into the same step.
    first.commands.insertContentAt(first.state.doc.child(0).nodeSize - 1, "!");
    const typed = page();
    first.commands.setTextSelection({ from: 5, to: 10 });
    const range = assistRange(first.state)!;
    separateUndo(first.state);
    first.view.dispatch(acceptAnswer(first.state, range, range, "replace", "slow\n\nAnd more.")!.tr);
    separateUndo(first.state);
    first.commands.insertContentAt(first.state.doc.content.size - 1, "?");
    expect(page()).toEqual(["The slow", "And more. brown fox!", "jumps over the lazy dog?"]);
    first.commands.undo();
    expect(page()).toEqual(["The slow", "And more. brown fox!", "jumps over the lazy dog"]);
    first.commands.undo();
    expect(page()).toEqual(typed);
    first.commands.undo();
    expect(page()).toEqual(["The quick brown fox", "jumps over the lazy dog"]);
  });

  it("a selection dragged to the start of the next block ends where its text does", () => {
    const state = stateOf(para("First block."), para("Second block."), para("Third."));
    // From "block." in the first to the very start of the second: the second has none of it.
    const s = select(state, at(state, "block."), at(state, "Second"));
    const range = assistRange(s)!;
    expect([range.text, range.to]).toEqual(["block.", at(state, "block.") + 6]);
    const replaced = state.apply(acceptAnswer(s, range, range, "replace", "part.")!.tr);
    expect(blocksOf(replaced)).toEqual(["paragraph:First part.", "paragraph:Second block.", "paragraph:Third."]);
    const below = state.apply(acceptAnswer(s, range, range, "below", "Summary.")!.tr);
    expect(blocksOf(below)).toEqual(["paragraph:First block.", "paragraph:Summary.", "paragraph:Second block.", "paragraph:Third."]);
    // And one from the very end of a block starts at the next one's text.
    const late = select(state, at(state, "First") + 12, at(state, "Second") + 6);
    expect(assistRange(late)!).toMatchObject({ from: at(state, "Second"), text: "Second" });
  });
});

describe("negative", () => {
  it("has nothing to send for an empty or blank selection", () => {
    const state = stateOf(para("Text"), para(" "));
    expect(assistRange(select(state, 2, 2))).toBeNull();
    expect(assistRange(select(state, at(state, " "), at(state, " ") + 1))).toBeNull();
  });

  it("an answer with no text puts nothing in", () => {
    const state = selectText(stateOf(para("Text")), "Text");
    const range = assistRange(state)!;
    expect(acceptAnswer(state, range, range, "replace", " \n\n \n")).toBeNull();
  });

  it("goes in below, not over someone else's words, when the selected text changed", () => {
    const { first, second, sync } = pair();
    first.commands.setTextSelection({ from: 5, to: 10 });
    const held = holdRange(first.state, assistRange(first.state)!)!;
    second.commands.insertContentAt(8, "XX");
    sync();
    const now = findHeld(first.state, held)!;
    const done = acceptAnswer(first.state, held, now, "replace", "slow")!;
    first.view.dispatch(done.tr);
    expect(done.note).toBe("changed");
    expect(first.state.doc.child(0).textContent).toBe("The quiXXck brown fox");
    expect(first.state.doc.child(1).textContent).toBe("slow");
  });

  it("goes in below a table rather than replacing it, and at the end when the text was deleted", () => {
    const state = stateOf(para("Above"), table(["a1", "b1"], ["a2", "b2"]), para("Below"));
    const s = select(state, at(state, "Above") + 2, at(state, "b1") + 1);
    const { after, note } = accept(s, "replace", "Answer");
    expect(note).toBe("structure");
    expect(blocksOf(after)).toEqual(["paragraph:Above", "paragraph:a1", "paragraph:b1", "paragraph:a2", "paragraph:b2", "paragraph:Answer", "paragraph:Below"]);
    const gone = acceptAnswer(state, { text: "anything" }, null, "replace", "Answer")!;
    expect(gone.note).toBe("changed");
    expect(blocksOf(state.apply(gone.tr)).at(-1)).toBe("paragraph:Answer");
  });

  it("isn't bound before the page has its Yjs body", () => {
    const state = selectText(stateOf(para("Text")), "Text");
    expect(holdRange(state, assistRange(state)!)).toBeNull();
    expect(findHeld(state, { from: "AA==", to: "AA==", text: "Text" })).toBeNull();
  });

  it("a held position that can't be read isn't found", () => {
    const { first } = pair();
    expect(findHeld(first.state, { from: "not base64!", to: "AA==", text: "x" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("a selection half across a table or a toggle takes it whole", () => {
    const state = stateOf(para("Intro"), table(["a1", "b1"]), toggle("Summary", "Hidden"), para("Outro"));
    const intoTable = assistRange(select(state, at(state, "Intro") + 1, at(state, "a1") + 1))!;
    expect(intoTable.widened).toBe(true);
    expect(intoTable.text).toBe("ntro\n\na1\n\nb1");
    const fromToggle = assistRange(select(state, at(state, "Hidden") + 2, at(state, "Outro") + 2))!;
    expect(fromToggle.text).toBe("Summary\n\nHidden\n\nOu");
    // Within one cell, nothing is widened.
    expect(assistRange(select(state, at(state, "a1"), at(state, "a1") + 2))).toMatchObject({ text: "a1", widened: false });
  });

  it("joins paragraphs into one line in a heading, and keeps line breaks in a code block", () => {
    const h = accept(selectText(stateOf(heading("Old title")), "Old title"), "replace", "New title.\n\nWith more.");
    expect([blocksOf(h.after), h.note]).toEqual([["heading:New title. With more."], "joined"]);
    const c = accept(selectText(stateOf(code("let a = 1")), "let a = 1"), "replace", "\nlet a = 1;\nlet b = 2;\n");
    expect([blocksOf(c.after), c.note]).toEqual([["code:let a = 1;\nlet b = 2;"], null]);
  });

  it("puts paragraphs below a list, not inside its item", () => {
    const list = { type: "bulletList", attrs: { id: null }, content: [{ type: "listItem", attrs: { id: null }, content: [para("ship it")] }, { type: "listItem", attrs: { id: null }, content: [para("then rest")] }] };
    const { after } = accept(selectText(stateOf(list, para("After")), "ship it"), "below", "More.");
    expect(after.doc.child(0).type.name).toBe("bulletList");
    expect(after.doc.child(0).childCount).toBe(2);
    expect(blocksOf(after)).toEqual(["paragraph:ship it", "paragraph:then rest", "paragraph:More.", "paragraph:After"]);
    expect(after.doc.child(1).textContent).toBe("More.");
  });

  it("an answer of several paragraphs fits a table cell, which holds paragraphs", () => {
    const { after, note } = accept(selectText(stateOf(table(["cell text", "b"])), "cell text"), "replace", "One.\n\nTwo.");
    expect([blocksOf(after), note]).toEqual([["paragraph:One.", "paragraph:Two.", "paragraph:b"], null]);
  });

  it("reads paragraphs from any line endings, and single line breaks as spaces", () => {
    expect(paragraphsOf("One\r\nline\r\n\r\nTwo\n \nThree\n\n\n")).toEqual(["One line", "Two", "Three"]);
    expect(paragraphsOf("")).toEqual([]);
    expect(paragraphsOf("  Ünïcødé ✓  ")).toEqual(["Ünïcødé ✓"]);
  });

  it("sends at most a thousand characters from either side", () => {
    const long = "x".repeat(ASSIST_CONTEXT + 50);
    const state = stateOf(para(long), para("chosen"), para(long));
    const r = assistRange(selectText(state, "chosen"))!;
    expect([r.before.length, r.after.length]).toEqual([ASSIST_CONTEXT, ASSIST_CONTEXT]);
  });

  it("/ai on an empty line works on the text above it, skipping blank blocks", () => {
    const state = stateOf(para("First"), para("Second"), para(" "), para(""));
    const empty = state.doc.content.size - 1;
    expect(rangeAbove(select(state, empty, empty))).toEqual({ from: at(state, "Second"), to: at(state, "Second") + 6 });
    expect(rangeAbove(select(state, 2, 2))).toBeNull();
    expect(rangeAbove(select(state, 1, 3))).toBeNull();
    const nothing = stateOf(para(""));
    expect(rangeAbove(select(nothing, 1, 1))).toBeNull();
  });

  it("words typed just after the selection aren't part of it; words typed just before it count as a change", () => {
    const { first, second, sync } = pair();
    first.commands.setTextSelection({ from: 5, to: 10 });
    const held = holdRange(first.state, assistRange(first.state)!)!;
    // Someone types right after "quick" while the answer streams: only "quick" is replaced.
    second.commands.insertContentAt(10, "est");
    sync();
    const after = findHeld(first.state, held)!;
    expect(first.state.doc.textBetween(after.from, after.to)).toBe("quick");
    first.view.dispatch(acceptAnswer(first.state, held, after, "replace", "slow")!.tr);
    sync();
    expect(first.state.doc.child(0).textContent).toBe("The slowest brown fox");
    // Typed right before the selection, the words join the held range, so the answer goes below and overwrites nobody.
    first.commands.setTextSelection({ from: 5, to: 9 });
    const again = holdRange(first.state, assistRange(first.state)!)!;
    second.commands.insertContentAt(5, "very ");
    sync();
    const before = findHeld(first.state, again)!;
    const done = acceptAnswer(first.state, again, before, "replace", "fast")!;
    first.view.dispatch(done.tr);
    expect(done.note).toBe("changed");
    expect([first.state.doc.child(0).textContent, first.state.doc.child(1).textContent]).toEqual(["The very slowest brown fox", "fast"]);
  });

  it("a selection dragged over a table, or from before it into a cell, takes the table whole and never breaks its cells", () => {
    const state = stateOf(para("Intro"), table(["a1", "b1"], ["a2", "b2"]), para("Out"));
    const tableAt = state.doc.child(0).nodeSize;
    const tableEnd = tableAt + state.doc.child(1).nodeSize;
    // From the end of "Intro" to the very start of "Out": the whole table, which an answer goes below.
    const over = select(state, at(state, "Intro") + 5, at(state, "Out"));
    const range = assistRange(over)!;
    expect([range.from, range.to, range.widened]).toEqual([tableAt, tableEnd, true]);
    const replaced = acceptAnswer(over, range, range, "replace", "X.")!;
    expect(replaced.note).toBe("structure");
    expect(blocksOf(state.apply(replaced.tr))).toEqual(["paragraph:Intro", "paragraph:a1", "paragraph:b1", "paragraph:a2", "paragraph:b2", "paragraph:X.", "paragraph:Out"]);
    // From the end of "Intro" into "b1".
    const into = assistRange(select(state, at(state, "Intro") + 5, at(state, "b1") + 1))!;
    expect([into.from, into.to, into.widened]).toEqual([tableAt, tableEnd, true]);
    // From one cell into another, inside the table.
    const cells = assistRange(select(state, at(state, "a1") + 1, at(state, "b1") + 1))!;
    expect([cells.from, cells.to, cells.widened]).toEqual([tableAt, tableEnd, true]);
    // Inside one cell, the selection stays as it is.
    const one = assistRange(select(state, at(state, "a2"), at(state, "a2") + 2))!;
    expect([one.text, one.widened]).toEqual(["a2", false]);
  });

  it("trimming a selection into a toggle, from either side, takes the toggle whole", () => {
    const state = stateOf(para("Intro"), toggle("Summary", "Inside"), para("Out"));
    const toggleAt = state.doc.child(0).nodeSize;
    const toggleEnd = toggleAt + state.doc.child(1).nodeSize;
    // From the end of "Intro" into the toggle's body: trimmed to start in its summary, so the toggle is taken whole.
    const into = assistRange(select(state, at(state, "Intro") + 5, at(state, "Inside") + 3))!;
    expect([into.from, into.to, into.widened]).toEqual([toggleAt, toggleEnd, true]);
    // From inside the summary to the very start of "Out": trimmed to end in its body, so the same.
    const out = assistRange(select(state, at(state, "Summary") + 2, at(state, "Out")))!;
    expect([out.from, out.to, out.widened]).toEqual([toggleAt, toggleEnd, true]);
  });

  it("a selection across whole blocks, from before the first to after the last, is trimmed to their text", () => {
    const state = stateOf(para("One."), para("Two."));
    const s = select(state, 1, state.doc.content.size - 1);
    expect(assistRange(s)).toMatchObject({ from: 1, to: state.doc.content.size - 1, text: "One.\n\nTwo." });
    // An empty block at either end has no text, so the range starts and ends in the blocks that do.
    const padded = stateOf(para(""), para("Middle."), para(""));
    const p = select(padded, 1, padded.doc.content.size - 1);
    expect(assistRange(p)).toMatchObject({ from: at(padded, "Middle."), to: at(padded, "Middle.") + 7, text: "Middle." });
  });

  it("/ai in an empty list item works on the item above; in an empty table cell, on the cell before it", () => {
    const item = (text: string) => ({ type: "listItem", attrs: { id: null }, content: [para(text)] });
    const list = stateOf({ type: "bulletList", attrs: { id: null }, content: [item("Buy milk"), item("")] });
    let empty = -1;
    list.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.content.size === 0) empty = pos + 1;
      return true;
    });
    const inList = list.apply(list.tr.setSelection(TextSelection.create(list.doc, empty)));
    const above = rangeAbove(inList)!;
    expect(inList.doc.textBetween(above.from, above.to)).toBe("Buy milk");
    // The answer for a summary goes below the list, not into its item.
    const range = assistRange(inList, above)!;
    const done = list.apply(acceptAnswer(inList, range, range, "below", "Groceries.")!.tr);
    expect(blocksOf(done)).toEqual(["paragraph:Buy milk", "paragraph:", "paragraph:Groceries."]);
    const grid = stateOf(table(["Left", ""]));
    let cellPos = -1;
    grid.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph" && node.content.size === 0) cellPos = pos + 1;
      return true;
    });
    const inCell = grid.apply(grid.tr.setSelection(TextSelection.create(grid.doc, cellPos)));
    const cellAbove = rangeAbove(inCell)!;
    expect(inCell.doc.textBetween(cellAbove.from, cellAbove.to)).toBe("Left");
  });

  it("a held range whose ends crossed isn't found", () => {
    const { first } = pair();
    const later = holdRange(first.state, { from: 10, to: 10, text: "" })!;
    const earlier = holdRange(first.state, { from: 5, to: 5, text: "" })!;
    expect(findHeld(first.state, { from: later.from, to: earlier.to, text: "" })).toBeNull();
  });

  it("every note is written out", () => {
    expect(Object.keys(NOTES).sort()).toEqual(["below", "changed", "joined", "structure"]);
  });
});
