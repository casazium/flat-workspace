// @vitest-environment happy-dom
import { jsonToYDoc } from "@workspace/editor";
import { editingExtensions, mountEditor, runTableAction, tableActions, type TableActionId } from "@workspace/editor/tiptap";
import { copyDoc, fullCheck, GateRejection, UpdateGate } from "@workspace/sync/gate";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

/** Two people's editors on one table, and what the page service makes of their changes (decision 0205). */
type Editor = ReturnType<typeof mountEditor>;
type Person = { ydoc: Y.Doc; editor: Editor; out: Uint8Array[]; seen: number };
const gates: UpdateGate[] = [];
const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  for (const gate of gates.splice(0)) gate.destroy();
  document.body.innerHTML = "";
});

let n = 0;
const p = (text: string) => ({ type: "paragraph", attrs: { id: `p_${n++}` }, content: text === "" ? [] : [{ type: "text", text }] });
const SERVER = "server";

function setup(rows: string[][]) {
  const table = { type: "table", attrs: { id: `t_${n++}` }, content: rows.map((row) => ({ type: "tableRow", content: row.map((text) => ({ type: "tableCell", attrs: { header: false, align: null }, content: [p(text)] })) })) };
  const live = jsonToYDoc({ type: "doc", content: [p("above"), table, p("below")] });
  const gate = new UpdateGate(live);
  gates.push(gate);
  const sent: Uint8Array[] = [];
  live.on("update", (update: Uint8Array) => void sent.push(update));
  const open = (): Person => {
    const ydoc = copyDoc(live);
    const out: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array, origin: unknown) => origin !== SERVER && out.push(update));
    const element = document.createElement("div");
    document.body.append(element);
    const editor = mountEditor({ element, ydoc, extensions: editingExtensions() });
    editors.push(editor);
    return { ydoc, editor, out, seen: sent.length };
  };
  const read = (person: Person) => {
    for (; person.seen < sent.length; person.seen++) Y.applyUpdate(person.ydoc, sent[person.seen]!, SERVER);
  };
  const send = (person: Person) => person.out.splice(0).forEach((update) => gate.check(update));
  /** Until neither has anything the other hasn't: an editor may answer what it reads with a change of its own. */
  const settle = (people: Person[]) => {
    for (let i = 0; i < 4; i++) for (const person of people) (send(person), read(person));
    for (const person of people) expect(person.out).toEqual([]);
    fullCheck(live);
    expect(gate.inSync()).toBe(true);
  };
  return { live, open, read, send, settle };
}
const grid = ({ editor }: Person) => editor.state.doc.children.find((node) => node.type.name === "table")?.children.map((r) => r.children.map((c) => c.textContent));
function caret({ editor }: Person, row: number, column: number): void {
  const at: number[][] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "tableRow") at.push([]);
    if (node.type.name === "tableCell") at.at(-1)!.push(pos + 2);
  });
  editor.commands.setTextSelection(at[row]![column]!);
}
function act(person: Person, row: number, column: number, id: TableActionId): void {
  caret(person, row, column);
  expect(runTableAction(person.editor, id)).toBe(true);
}
const AB = [["a", "b"], ["c", "d"]];

describe("positive", () => {
  it.each<[TableActionId, TableActionId, string[][]]>([
    ["row-after", "column-after", [["a", "", "b"], ["", "", ""], ["c", "", "d"]]],
    ["row-before", "column-delete", [[""], ["b"], ["d"]]],
    ["row-delete", "column-before", [["", "c", "d"]]],
    ["column-before", "column-after", [["", "a", "", "b"], ["", "c", "", "d"]]],
    ["row-forward", "column-after", [["c", "", "d"], ["a", "", "b"]]],
  ])("leaves both with the same whole table after %s and %s at once", (one, two, after) => {
    for (const first of [0, 1]) {
      const on = setup(AB);
      const people = [on.open(), on.open()];
      act(people[0]!, 0, 0, one);
      act(people[1]!, 0, 0, two);
      on.settle(first === 0 ? people : people.toReversed());
      for (const person of people) expect(grid(person)).toEqual(after);
    }
  });
});

describe("negative", () => {
  it("refuses the second of two who move the same row at once, and the first's stands", () => {
    const on = setup([...AB, ["e", "f"], ["g", "h"]]);
    const [one, two] = [on.open(), on.open()];
    act(one, 1, 0, "row-forward");
    act(two, 1, 0, "row-forward");
    on.send(one);
    expect(() => on.send(two)).toThrow(GateRejection);
    on.settle([one]);
    expect(grid(one)).toEqual([["a", "b"], ["e", "f"], ["c", "d"], ["g", "h"]]);
  });
});

describe("edge cases", () => {
  it("loses nothing when both move the same row of a table of two, though its words are then there twice", () => {
    const on = setup(AB);
    const people = [on.open(), on.open()];
    for (const person of people) act(person, 0, 0, "row-forward");
    on.settle(people);
    expect(grid(people[0]!)).toEqual([["cc", "dd"], ["aa", "bb"]]);
  });

  it("takes the table out when each deletes the column the other leaves", () => {
    const on = setup(AB);
    const people = [on.open(), on.open()];
    act(people[0]!, 0, 0, "column-delete");
    act(people[1]!, 0, 1, "column-delete");
    on.settle(people);
    expect(grid(people[0]!)).toEqual(grid(people[1]!));
    expect((grid(people[0]!) ?? []).flat().join("")).toBe("");
  });

  it("stays whole and the same for both through 400 random changes, refusing none but a block moved twice", () => {
    let [refused, done] = [0, 0];
    for (let seed = 1; seed <= 10; seed++) {
      let state = seed * 7919;
      const pick = (k: number) => (state = (state * 48271) % 2147483647) % k;
      const on = setup(AB);
      const people = [on.open(), on.open()];
      const send = (i: number) => {
        try {
          on.send(people[i]!);
        } catch (e) {
          expect(e).toMatchObject({ reason: expect.stringMatching(/duplicate block id/) });
          // The app then opens the page anew.
          people[i] = on.open();
          refused++;
        }
      };
      for (let step = 0; step < 40; step++) {
        const i = pick(2);
        const person = people[i]!;
        const cells = grid(person);
        if (cells === undefined) break;
        const row = pick(cells.length);
        caret(person, row, pick(cells[row]!.length));
        if (pick(4) === 0) person.editor.commands.insertContent("w");
        else {
          const actions = tableActions(person.editor.state, pick(2) === 0 ? "row" : "column");
          runTableAction(person.editor, actions[pick(actions.length)]!.id);
        }
        done++;
        if (pick(3) === 0) (send(i), on.read(people[i]!));
      }
      for (let round = 0; round < 4; round++) for (const i of [0, 1]) (send(i), on.read(people[i]!));
      on.settle(people);
      expect(grid(people[0]!)).toEqual(grid(people[1]!));
    }
    expect(done).toBeGreaterThan(200);
    expect(refused).toBeLessThan(done / 10);
  });
});
