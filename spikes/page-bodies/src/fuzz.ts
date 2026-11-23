import { BODY } from "@workspace/editor";
import { rng } from "@workspace/editor/fixtures";
import * as Y from "yjs";
import { copyDoc } from "./gate.ts";
import { edit, paragraph } from "./testkit.ts";

/**
 * Random edits for the gate's property test: editor-style operations, valid and invalid, plus raw Yjs-level
 * attacks no editor would produce. Seeded, and client ids are fixed, so a failing case reproduces.
 */

export type Edit = { name: string; update: Uint8Array };

type Op = { name: string; weight: number; run: (doc: Y.Doc, r: Rand) => void };

export type Rand = {
  next: () => number;
  int: (n: number) => number;
  pick: <T>(items: readonly T[]) => T;
  chance: (p: number) => boolean;
};

export function rand(seed: number): Rand {
  const next = rng(seed);
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: (items) => items[int(items.length)]!, chance: (p) => next() < p };
}

const NODE_NAMES = [
  "paragraph", "heading", "bulletList", "orderedList", "listItem", "todo", "toggle", "quote", "code", "callout",
  "divider", "image", "file", "table", "tableRow", "tableCell", "pageLink", "linkCard", "mention", "hardBreak", "bogus", "doc", "text",
] as const;

/** All live types under the body, including the body. */
function types(doc: Y.Doc): Y.AbstractType<any>[] {
  const out: Y.AbstractType<any>[] = [];
  const stack: Y.AbstractType<any>[] = [doc.getXmlFragment(BODY)];
  while (stack.length > 0) {
    const t = stack.pop()!;
    out.push(t);
    if (t instanceof Y.XmlText) continue;
    for (const child of (t as Y.XmlFragment).toArray() as unknown[]) if (child instanceof Y.XmlElement || child instanceof Y.XmlText) stack.push(child);
  }
  return out;
}

const containers = (doc: Y.Doc) => types(doc).filter((t): t is Y.XmlElement | Y.XmlFragment => !(t instanceof Y.XmlText));
const texts = (doc: Y.Doc) => types(doc).filter((t): t is Y.XmlText => t instanceof Y.XmlText);
const elementsOf = (doc: Y.Doc) => types(doc).filter((t): t is Y.XmlElement => t instanceof Y.XmlElement);
const existingIds = (doc: Y.Doc) => elementsOf(doc).map((e) => e.getAttribute("id")).filter((id): id is string => typeof id === "string");

let fresh = 0;
const freshId = () => `fz-${fresh++}`;

function randomId(doc: Y.Doc, r: Rand): string {
  const ids = existingIds(doc);
  return ids.length > 0 && r.chance(0.25) ? r.pick(ids) : r.chance(0.05) ? "  " : freshId();
}

/** A random element, sometimes valid for its type, sometimes not. */
function randomElement(doc: Y.Doc, r: Rand, depth = 0): Y.XmlElement {
  const name = r.chance(0.6) ? "paragraph" : r.pick(NODE_NAMES);
  const el = new Y.XmlElement(name);
  if (r.chance(0.7) && !["listItem", "tableRow", "tableCell", "text", "mention", "hardBreak"].includes(name)) el.setAttribute("id", randomId(doc, r));
  if (name === "heading") el.setAttribute("level", (r.chance(0.8) ? 1 + r.int(3) : 9) as never);
  if (name === "mention") {
    el.setAttribute("kind", r.chance(0.8) ? "user" : "team");
    el.setAttribute("targetId", "u1");
  }
  if (name === "image" || name === "file") el.setAttribute("attachmentId", r.chance(0.8) ? "att" : "");
  if (name === "file") el.setAttribute("name", "f.pdf");
  if (name === "linkCard") el.setAttribute("url", r.chance(0.8) ? "https://example.com" : "javascript:x");
  if (name === "pageLink") el.setAttribute("pageId", "p1");
  if (["paragraph", "heading", "code"].includes(name) && r.chance(0.7)) el.insert(0, [new Y.XmlText(r.chance(0.05) ? "bad\uD800" : "abc")]);
  if (["listItem", "todo", "toggle", "quote", "callout", "tableCell"].includes(name) && depth < 3) {
    el.insert(0, [r.chance(0.85) ? paragraph(r.chance(0.7) ? null : randomId(doc, r), "x") : randomElement(doc, r, depth + 1)]);
  }
  if ((name === "bulletList" || name === "orderedList") && depth < 3) {
    const item = new Y.XmlElement("listItem");
    item.insert(0, [paragraph(null, "item")]);
    el.insert(0, [item]);
  }
  return el;
}

const OPS: Op[] = [
  {
    name: "type text",
    weight: 20,
    run: (doc, r) => {
      const t = texts(doc);
      if (t.length === 0) return;
      const text = r.pick(t);
      text.insert(r.int(text.length + 1), r.chance(0.02) ? "\uDC00" : r.pick(["a", "hello ", "é", "😀"]));
    },
  },
  {
    name: "delete text",
    weight: 6,
    run: (doc, r) => {
      const t = texts(doc).filter((x) => x.length > 0);
      if (t.length === 0) return;
      const text = r.pick(t);
      const at = r.int(text.length);
      text.delete(at, 1 + r.int(text.length - at));
    },
  },
  {
    name: "format text",
    weight: 6,
    run: (doc, r) => {
      const t = texts(doc).filter((x) => x.length > 0);
      if (t.length === 0) return;
      const text = r.pick(t);
      const mark = r.pick([
        ["bold", {}],
        ["italic", {}],
        ["link", { href: "https://example.com" }],
        ["link", { href: "javascript:alert(1)" }],
        ["link", { href: "https://e.com", target: "_blank" }],
        ["shout", {}],
        ["bold", null],
      ] as const);
      text.format(0, 1 + r.int(text.length), { [mark[0]]: mark[1] });
    },
  },
  {
    name: "overlapping marks",
    weight: 2,
    run: (doc, r) => {
      const t = texts(doc).filter((x) => x.length > 0);
      if (t.length === 0) return;
      const marks = r.chance(0.5) ? { bold: {}, "bold--AAAAAAAA": {} } : { link: { href: "https://a.example" }, "link--BBBBBBBB": { href: "https://b.example" } };
      r.pick(t).format(0, 1, marks);
    },
  },
  {
    name: "insert element",
    weight: 14,
    run: (doc, r) => {
      const parent = r.pick(containers(doc));
      parent.insert(r.int(parent.length + 1), [randomElement(doc, r)]);
    },
  },
  {
    name: "delete element",
    weight: 8,
    run: (doc, r) => {
      const parent = r.pick(containers(doc).filter((c) => c.length > 0));
      if (parent === undefined) return;
      const at = r.int(parent.length);
      parent.delete(at, r.chance(0.8) ? 1 : parent.length - at);
    },
  },
  {
    name: "set attribute",
    weight: 8,
    run: (doc, r) => {
      const els = elementsOf(doc);
      if (els.length === 0) return;
      const el = r.pick(els);
      const choice = r.int(6);
      if (choice === 0) el.setAttribute("id", randomId(doc, r));
      else if (choice === 1) el.setAttribute("level", r.pick([1, 2, 3, 0, "2"]) as never);
      else if (choice === 2) el.setAttribute("checked", r.pick([true, false, "yes"]) as never);
      else if (choice === 3) el.setAttribute("onclick", "x");
      else if (choice === 4) el.removeAttribute("id");
      else el.setAttribute("start", r.pick([1, 5, -1]) as never);
    },
  },
  {
    name: "move block",
    weight: 3,
    run: (doc, r) => {
      const body = doc.getXmlFragment(BODY);
      if (body.length < 2) return;
      const from = r.int(body.length);
      const el = body.get(from) as Y.XmlElement;
      const copy = el.clone();
      body.delete(from, 1);
      body.insert(r.int(body.length + 1), [copy]);
    },
  },
  {
    name: "add table cell",
    weight: 3,
    run: (doc, r) => {
      const rows = elementsOf(doc).filter((e) => e.nodeName === "tableRow");
      if (rows.length === 0) return;
      const cell = new Y.XmlElement("tableCell");
      cell.insert(0, [paragraph(null, "")]);
      const row = r.pick(rows);
      if (r.chance(0.5)) row.insert(row.length, [cell]);
      else {
        // Add a cell to every row of the table: keeps the widths equal.
        const table = row.parent as Y.XmlElement;
        for (const each of table.toArray() as Y.XmlElement[]) {
          const c = new Y.XmlElement("tableCell");
          c.insert(0, [paragraph(null, "")]);
          each.insert(each.length, [c]);
        }
      }
    },
  },
  {
    name: "deep nesting",
    weight: 1,
    run: (doc, r) => {
      let inner: Y.XmlElement = paragraph(null, "deep");
      for (let i = 0; i < 95 + r.int(10); i++) {
        const q = new Y.XmlElement("quote");
        q.insert(0, [inner]);
        inner = q;
      }
      doc.getXmlFragment(BODY).insert(0, [inner]);
    },
  },
  // Raw attacks below: shapes the editor never produces.
  { name: "foreign root", weight: 1, run: (doc) => doc.getMap("evil").set("x", 1) },
  { name: "map entry on body", weight: 1, run: (doc) => Y.XmlElement.prototype.setAttribute.call(doc.getXmlFragment(BODY), "x", "y") },
  {
    name: "format item in element",
    weight: 1,
    run: (doc, r) => {
      const el = r.pick(containers(doc));
      Y.XmlText.prototype.insert.call(el as unknown as Y.XmlText, 0, "abc", { bold: {} });
    },
  },
  { name: "plain value in element", weight: 1, run: (doc, r) => Y.Array.prototype.insert.call(r.pick(containers(doc)) as unknown as Y.Array<unknown>, 0, [42]) },
  { name: "subdocument", weight: 1, run: (doc, r) => Y.Array.prototype.insert.call(r.pick(containers(doc)) as unknown as Y.Array<unknown>, 0, [new Y.Doc()]) },
  {
    name: "Y type as attribute",
    weight: 1,
    run: (doc, r) => {
      const els = elementsOf(doc);
      if (els.length > 0) r.pick(els).setAttribute("id", new Y.Map() as never);
    },
  },
  {
    name: "object attribute",
    weight: 1,
    run: (doc, r) => {
      const els = elementsOf(doc);
      if (els.length > 0) r.pick(els).setAttribute("id", { nested: true } as never);
    },
  },
  {
    name: "embed in text",
    weight: 1,
    run: (doc, r) => {
      const t = texts(doc);
      if (t.length > 0) r.pick(t).insertEmbed(0, { image: "x" });
    },
  },
  {
    name: "attribute on text",
    weight: 1,
    run: (doc, r) => {
      const t = texts(doc);
      if (t.length > 0) r.pick(t).setAttribute("x", "y");
    },
  },
  {
    name: "text where text isn't allowed",
    weight: 2,
    run: (doc, r) => {
      const parent = r.pick(containers(doc));
      parent.insert(r.int(parent.length + 1), [new Y.XmlText(r.chance(0.5) ? "" : "stray")]);
    },
  },
];

const TOTAL = OPS.reduce((sum, op) => sum + op.weight, 0);

function pickOp(r: Rand): Op {
  let n = r.next() * TOTAL;
  for (const op of OPS) {
    n -= op.weight;
    if (n < 0) return op;
  }
  return OPS[0]!;
}

/** Make one random edit on a client copy of `base` and return the update. One to three operations per update. */
export function randomEdit(base: Y.Doc, r: Rand, clientId: number): Edit {
  const client = copyDoc(base);
  client.clientID = clientId;
  const ops = Array.from({ length: r.chance(0.8) ? 1 : 2 + r.int(2) }, () => pickOp(r));
  try {
    const update = edit(client, (_body, doc) => {
      for (const op of ops) op.run(doc, r);
    });
    return { name: ops.map((o) => o.name).join(" + "), update };
  } finally {
    client.destroy();
  }
}

export const OP_NAMES = OPS.map((o) => o.name);
