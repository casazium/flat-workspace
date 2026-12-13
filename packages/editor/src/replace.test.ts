import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { generateDocument, rng } from "./fixtures.ts";
import { replaceBody, type PairBy } from "./replace.ts";
import { DocumentError, parseDoc } from "./validate.ts";
import { BODY, decodeDoc, encodeDoc, jsonToYDoc, yDocToDoc } from "./yjs.ts";

/**
 * What a restore or a re-import does to writing it meets (decision 0070): someone offline, or typing at that moment, has
 * a copy of the page from before, and their words are merged in after.
 */
type J = { type: string; attrs?: Record<string, unknown>; content?: J[]; text?: string };
const p = (id: string | null, text = ""): J => ({ type: "paragraph", attrs: { id }, ...(text === "" ? {} : { content: [{ type: "text", text }] }) });
const h = (id: string, text: string): J => ({ type: "heading", attrs: { id, level: 1 }, content: [{ type: "text", text }] });
const holder = (type: string, id: string, ...content: J[]): J => ({ type, attrs: { id }, content });
const row = (...cells: string[]): J => ({ type: "tableRow", content: cells.map((c) => ({ type: "tableCell", content: [p(null, c)] })) });
const doc = (...content: J[]): J => ({ type: "doc", content });

/** Each top block as `id:text`. */
const shown = (ydoc: Y.Doc): string[] => {
  const read = yDocToDoc(ydoc);
  return Array.from({ length: read.childCount }, (_, i) => `${read.child(i).attrs["id"]}:${read.child(i).textContent}`);
};

/** The element with this id, anywhere in the body. */
function block(ydoc: Y.Doc, id: string): Y.XmlElement {
  for (const node of ydoc.getXmlFragment(BODY).createTreeWalker(() => true)) if (node instanceof Y.XmlElement && node.getAttribute("id") === id) return node;
  throw new Error(`no block ${id}`);
}
function type(ydoc: Y.Doc, id: string, words: string): void {
  const text = block(ydoc, id).get(0) as Y.XmlText;
  text.insert(text.length, words);
}

/** Someone with a copy of `from` does `offline` to it while the page is made to read as `to`; both then meet. */
function meet(from: J, to: J, offline: (copy: Y.Doc) => void, by?: PairBy): Y.Doc {
  const page = jsonToYDoc(from);
  const copy = decodeDoc(encodeDoc(page));
  offline(copy);
  if (by === undefined) replaceBody(page, to);
  else replaceBody(page, to, null, by);
  expect(yDocToDoc(page).eq(parseDoc(to))).toBe(true);
  Y.applyUpdate(page, Y.encodeStateAsUpdate(copy));
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(page));
  expect(yDocToDoc(copy).eq(yDocToDoc(page))).toBe(true);
  return page;
}

describe("positive", () => {
  const is = doc(p("new", "added since"), p("a", "Alpha"), p("b", "Beta"), p("c", "Gamma, changed"));
  const was = doc(p("a", "Alpha"), p("b", "Beta"), p("c", "Gamma"));

  it.each(["a", "b", "c"])("keeps words written offline in block %s, in that block, when a block above it goes", (id) => {
    const texts: Record<string, string> = { a: "Alpha", b: "Beta", c: "Gamma" };
    expect(shown(meet(is, was, (copy) => type(copy, id, " offline")))).toEqual(Object.entries(texts).map(([k, text]) => `${k}:${text}${k === id ? " offline" : ""}`));
  });

  it("keeps them when a block comes back above it, and among moved blocks that keep their order", () => {
    expect(shown(meet(was, is, (copy) => type(copy, "b", " offline")))).toEqual(["new:added since", "a:Alpha", "b:Beta offline", "c:Gamma, changed"]);
    const turned = doc(p("c", "Gamma"), p("a", "Alpha"), p("b", "Beta"));
    expect(shown(meet(was, turned, (copy) => type(copy, "b", " offline")))).toEqual(["c:Gamma", "a:Alpha", "b:Beta offline"]);
  });

  it("takes someone's own move of a block made offline, which y-prosemirror sends as a new copy of it", () => {
    const page = meet(is, was, (copy) => {
      const body = copy.getXmlFragment(BODY);
      copy.transact(() => {
        body.delete(3, 1);
        const moved = new Y.XmlElement("paragraph");
        moved.setAttribute("id", "c");
        moved.insert(0, [new Y.XmlText("Gamma, moved up")]);
        body.insert(0, [moved]);
      });
    });
    expect(shown(page)).toEqual(["c:Gamma, moved up", "a:Alpha", "b:Beta"]);
  });

  it("does the same inside toggles and lists, whose own block changed too", () => {
    const item = (id: string, text: string) => holder("listItem", `i${id}`, p(id, text));
    const from = doc(holder("toggle", "t", p("t0", "open me"), p("x", "added since"), p("y", "in")), holder("bulletList", "l", item("1", "zero"), item("2", "one"), item("3", "two!")));
    const to = doc(holder("toggle", "t", p("t0", "open"), p("y", "in")), holder("bulletList", "l", item("2", "one"), item("3", "two")));
    const page = yDocToDoc(
      meet(from, to, (copy) => {
        type(copy, "y", " offline");
        type(copy, "3", " offline");
      }),
    );
    expect(page.child(0).textContent).toBe("openin offline");
    expect(page.child(1).child(0).textContent).toBe("one");
    // "two!" became "two" as "two! offline" was written: both are kept.
    expect(page.child(1).child(1).textContent).toBe("two offline");
  });

  it("pairs an imported page's blocks by what they say, since its ids only count them", () => {
    const from = doc(p("b1", "Alpha"), p("b2", "Beta"), p("b3", "Beta"));
    const to = doc(p("b1", "A new first line"), p("b2", "Alpha"), p("b3", "Beta"), p("b4", "Beta"));
    expect(shown(meet(from, to, (copy) => type(copy, "b1", " offline"), "content"))).toEqual(["b1:A new first line", "b2:Alpha offline", "b3:Beta", "b4:Beta"]);
    expect(shown(meet(from, to, (copy) => type(copy, "b3", " offline"), "content"))).toEqual(["b1:A new first line", "b2:Alpha", "b3:Beta", "b4:Beta offline"]);
  });

  it("pairs what an imported page says again and again with the one among the same blocks", () => {
    const rule: J = { type: "divider", attrs: { id: null } };
    const from = doc(p("b1", "Alpha"), rule, p("b3", "Beta"), rule, p("b5", "Gamma"));
    const to = doc(p("b1", "New"), rule, p("b3", "Alpha"), rule, p("b5", "Beta"), rule, p("b7", "Gamma"));
    const page = meet(from, to, (copy) => (type(copy, "b1", " one"), type(copy, "b3", " two"), type(copy, "b5", " three")), "content");
    expect(yDocToDoc(page).textContent).toBe("NewAlpha oneBeta twoGamma three");
    // A log with its newest entry on top, each under the same heading.
    const entry = (n: number, text: string) => [h(`b${n}`, "Tasks"), p(`b${n + 1}`, text)];
    const log = meet(doc(...entry(1, "Monday")), doc(...entry(1, "Tuesday"), ...entry(3, "Monday")), (copy) => (type(copy, "b1", " left"), type(copy, "b2", " ran")), "content");
    expect(yDocToDoc(log).textContent).toBe("TasksTuesdayTasks leftMonday ran");
  });

  it("keeps as many blocks as it can where they all come again and again, on a short page and a long one", () => {
    const kept = (from: string[], to: string[]) => {
      const many = (texts: string[]) => doc(...texts.map((t, i) => p(`b${i}`, t)));
      const body = jsonToYDoc(many(from));
      const said = new Map(body.getXmlFragment(BODY).toArray().map((e, i) => [e, from[i]]));
      replaceBody(body, many(to), null, "content");
      return body.getXmlFragment(BODY).toArray().filter((e, i) => said.get(e) === to[i]).length;
    };
    // "yxxy" is in both: taking each letter's first with its first finds three.
    expect(kept([..."xyxxyx"], [..."yxxyyy"])).toBe(4);
    // Past what's worth comparing one by one: what's the same from either end, and then each with the next like it.
    const cycle = Array.from({ length: 2_400 }, (_, i) => `${i % 7}`);
    expect(kept(cycle, [...cycle.slice(0, 1_200), "0", "0", ...cycle.slice(1_200)])).toBe(2_400);
    expect(kept(cycle, ["1", "1", ...cycle.map((c, i) => (i % 400 === 0 ? "x" : c)), "0", "0"])).toBeGreaterThan(2_000);
    // Sections told apart by a line that comes once, among headings and dividers that don't: the 200 in both, and all but the
    // note of the others.
    const section = (n: number) => ["Tasks", `note ${n}`, "---", "Done", "---"];
    const log = Array.from({ length: 600 }, (_, n) => section(n));
    expect(kept(log.filter((_, n) => n % 3 !== 0).flat(), [...log.filter((_, n) => n % 3 !== 1).flat(), "---"])).toBe(200 * 5 + 200 * 4);
    // And with fifty more on top: each heading goes with its own note, not with the first heading there is.
    expect(kept([...log.slice(50).flat(), "end"], [...log.flat(), "the end"])).toBeGreaterThanOrEqual(550 * 5);
    // Not a timing test: it checks what's kept on long pages, which a busy CI runner under coverage can take past 5 s.
  }, 60_000);

  it("finds an imported paragraph that was edited, below one added", () => {
    const from = doc(p("b1", "Plan"), p("b2", "Ship it on Friday."), p("b3", "Then rest."));
    const to = doc(p("b1", "Plan"), p("b2", "Nothing like the others"), p("b3", "Ship it."), p("b4", "Ship it on Monday."), p("b5", "Then we rest."));
    const page = meet(from, to, (copy) => (type(copy, "b2", " OK?"), type(copy, "b3", " Yes.")), "content");
    expect(shown(page)).toEqual(["b1:Plan", "b2:Nothing like the others", "b3:Ship it.", "b4:Ship it on Monday. OK?", "b5:Then we rest. Yes."]);
  });

  it("takes the block most like it, not the first one a little like it", () => {
    const page = meet(doc(p("b1", "Call Ada and Grace about the plan on Monday morning")), doc(p("b1", "Call Ada and Grace about the plan on Friday evenings"), p("b2", "Call Ada and Grace about the plan on Monday mornings")), (copy) => type(copy, "b1", "!"), "content");
    expect(shown(page)).toEqual(["b1:Call Ada and Grace about the plan on Friday evenings", expect.stringMatching(/^b2:Call Ada and Grace about the plan on Monday morning(!s|s!)$/)]);
  });

  it("changes an imported paragraph that was rewritten in place", () => {
    const from = doc(p("b1", "Alpha"), p("b2", "Beta"), p("b3", "Gamma"));
    const to = doc(p("b1", "Alpha"), p("b2", "Beta, better"), p("b3", "Gamma"));
    expect(shown(meet(from, to, (copy) => type(copy, "b2", "!"), "content"))[1]).toMatch(/^b2:Beta(, better!|!, better)$/);
  });
});

describe("negative", () => {
  it("leaves the body as it was when the new one isn't valid", () => {
    const page = jsonToYDoc(doc(p("a", "Alpha")));
    const before = encodeDoc(page);
    expect(() => replaceBody(page, doc(p("b", "x"), p("b", "y")))).toThrow(DocumentError);
    expect(() => replaceBody(page, { type: "doc", content: [] })).toThrow(DocumentError);
    expect(encodeDoc(page)).toEqual(before);
  });

  it("never gives one block's element to another: a block that isn't in the new page takes its words with it", () => {
    expect(shown(meet(doc(p("a", "Alpha"), p("gone", "Gone")), doc(p("a", "Alpha"), p("other", "Other")), (copy) => type(copy, "gone", " offline")))).toEqual(["a:Alpha", "other:Other"]);
    // Not even one that says the same.
    expect(shown(meet(doc(p("a", "Alpha"), p("gone", "Yes")), doc(p("a", "Alpha"), p("other", "Yes")), (copy) => type(copy, "gone", " offline")))).toEqual(["a:Alpha", "other:Yes"]);
  });

  it("writes a block again when it became another type, as the editor does", () => {
    expect(shown(meet(doc(p("a", "Alpha"), p("b", "Beta")), doc(h("a", "Alpha"), p("b", "Beta")), (copy) => type(copy, "b", "!")))).toEqual(["a:Alpha", "b:Beta!"]);
  });
});

describe("edge cases", () => {
  it("changes nothing for the same page, and only the one block that differs", () => {
    const page = jsonToYDoc(generateDocument({ blocks: 60, seed: 4 }));
    const same = encodeDoc(page);
    replaceBody(page, yDocToDoc(page).toJSON());
    expect(encodeDoc(page)).toEqual(same);
    const next = doc(p("zz", "one more"), ...(yDocToDoc(page).toJSON() as { content: J[] }).content);
    const sizes: number[] = [];
    page.on("update", (u: Uint8Array) => sizes.push(u.length));
    replaceBody(page, next);
    expect(sizes).toHaveLength(1);
    expect(sizes[0]).toBeLessThan(200);
  });

  it("pairs blocks without ids by position: table rows, and pages from before ids", () => {
    const table = (...rows: J[]) => doc(p("a", "Alpha"), holder("table", "t", ...rows));
    const page = yDocToDoc(
      meet(table(row("1", "2"), row("3", "4"), row("5", "6")), table(row("1", "2"), row("5", "6")), (copy) => {
        const cell = (copy.getXmlFragment(BODY).get(1) as Y.XmlElement).get(2) as Y.XmlElement;
        (((cell.get(1) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, " offline");
      }),
    );
    expect(page.child(1).child(1).textContent).toBe("56 offline");
    const typed = (copy: Y.Doc) => ((copy.getXmlFragment(BODY).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "still ");
    expect(shown(meet(doc(p(null, "one"), p(null, "two")), doc(p(null, "zero"), p(null, "two")), typed))).toEqual(["null:zero", "null:still two"]);
    expect(shown(meet(doc(p("a", "one"), p("b", "two")), doc(p(null, "one"), p(null, "two")), typed))).toEqual(["null:one", "null:still two"]);
  });

  it("pairs a table's rows and cells by the blocks in them, so a row taken out above leaves the others alone", () => {
    const tr = (r: string, ...cells: string[]): J => ({ type: "tableRow", content: cells.map((c, i) => ({ type: "tableCell", content: [p(`${r}${i}`, c)] })) });
    const table = (...rows: J[]) => doc(holder("table", "t", ...rows));
    const from = table(tr("h", "H", "I"), tr("new", "n", "n"), tr("a", "1", "2"), tr("b", "3", "4"), tr("c", "5!", "6"));
    const to = table(tr("h", "H", "I"), tr("a", "1", "2"), tr("b", "3", "4"), tr("c", "5", "6"));
    const page = yDocToDoc(meet(from, to, (copy) => (type(copy, "a0", "!"), type(copy, "b1", "!"), type(copy, "c1", "!"))));
    expect(page.textBetween(0, page.content.size, " ").trim().split(/\s+/)).toEqual(["H", "I", "1!", "2", "3", "4!", "5", "6!"]);
    // Every row said something else too: their blocks still tell them apart.
    const reworded = yDocToDoc(meet(table(tr("new", "n"), tr("a", "1?"), tr("b", "3?")), table(tr("a", "1"), tr("b", "3")), (copy) => (type(copy, "a0", "!"), type(copy, "b0", "!"))));
    expect(reworded.textContent).toBe("1!3!");
    // A column added at the front: each cell stays the one it was.
    const wider = yDocToDoc(meet(table(tr("a", "1", "2")), table({ type: "tableRow", content: [{ type: "tableCell", content: [p("z", "0")] }, ...tr("a", "1", "2").content!] }), (copy) => type(copy, "a1", "!")));
    expect(wider.textContent).toBe("012!");
  });

  it("fills a body that is empty, and replaces one that can't be read", () => {
    const empty = new Y.Doc();
    replaceBody(empty, doc(p("a", "Alpha"), p("b", "Beta")));
    expect(shown(empty)).toEqual(["a:Alpha", "b:Beta"]);
    const broken = new Y.Doc();
    broken.getXmlFragment(BODY).insert(0, [new Y.XmlElement("nonsense")]);
    replaceBody(broken, doc(p("a", "Alpha")));
    expect(shown(broken)).toEqual(["a:Alpha"]);
  });

  it("drops an attribute the new page doesn't have, and one our schema doesn't", () => {
    const callout = (icon: string | null): J => ({ type: "callout", attrs: { id: "c", icon }, content: [p("x", "in")] });
    const page = jsonToYDoc(doc(callout("💡")));
    block(page, "c").setAttribute("stray", "1");
    replaceBody(page, doc(callout(null), p("z", "end")));
    expect(Object.keys(block(page, "c").getAttributes())).toEqual(["id"]);
  });

  /** A page of 1 to 8 blocks from ten possible, some holding others, in any order. */
  function anyPage(random: () => number): J {
    const ids = Array.from({ length: 10 }, (_, i) => `b${i}`).sort(() => random() - 0.5).slice(0, 1 + Math.floor(random() * 8));
    const says = (id: string) => `${id} ${["one", "two", "three"][Math.floor(random() * 3)]}`;
    return doc(...ids.map((id) => (Number(id.slice(1)) < 3 ? holder("toggle", id, p(`${id}h`, "head"), ...(random() < 0.5 ? [p(`${id}k`, says(id))] : [])) : p(id, says(id)))));
  }
  const idsOf = (page: J): string[] => page.content!.map((b) => String(b.attrs!["id"]));

  it.each(["id", "content"] as const)("makes any page read as any other, pairing by %s, and merges with anything written meanwhile", (by) => {
    const random = rng(71);
    for (let n = 0; n < 300; n++) {
      const [from, to] = [anyPage(random), anyPage(random)];
      const written = idsOf(from).filter((id) => Number(id.slice(1)) >= 3);
      const id = written[Math.floor(random() * written.length)];
      // Every result is a valid page (read with every rule), on both sides the same: meet() checks it.
      const page = meet(from, to, (copy) => id !== undefined && type(copy, id, " OFFLINE"), by);
      if (by === "content" || id === undefined) continue;
      const holding = shown(page).filter((b) => b.includes("OFFLINE"));
      // In its own block or, where that block isn't kept in place, nowhere; never in another.
      for (const b of holding) expect(b).toMatch(new RegExp(`^${id}:`));
      const kept = idsOf(from).filter((other) => idsOf(to).includes(other));
      if (kept.length === 1 && kept[0] === id) expect(holding).toHaveLength(1);
      if (kept.includes(id) && kept.join() === idsOf(to).filter((other) => kept.includes(other)).join()) expect(holding).toHaveLength(1);
    }
    // Not a timing test: 300 random pages each way, which a busy CI runner under coverage can take past 5 s.
  }, 60_000);

  it("pairs the blocks of a long page in a moment: turned around, every other one new, all alike, or none alike", () => {
    const n = 5_000;
    const page = (text: (i: number) => string, ids = true) => doc(...Array.from({ length: n }, (_, i) => p(ids ? text(i) : null, text(i))));
    const lines = page((i) => `line ${i}`);
    const layers = (count: number) => doc(...[1, ...Array.from({ length: count }, (_, i) => i + 1).flatMap((i) => [i + 1, i])].slice(0, count).map((i, at) => p(`b${at}`, `u${i}`)));
    const cases: Array<[string, J, J, PairBy]> = [
      ["turned", lines, page((i) => `line ${n - 1 - i}`), "id"],
      ["every other", doc(...lines.content!.filter((_, i) => i % 2 === 0)), lines, "id"],
      ["every other, imported", doc(...lines.content!.filter((_, i) => i % 2 === 0)), lines, "content"],
      ["alike", page(() => "same", false), doc(...page(() => "same", false).content!.slice(0, n / 2)), "content"],
      ["again and again", page((i) => `${i % 7}`, false), page((i) => `${(i * 3) % 7}`, false), "content"],
      // Every split at what is said once leaves another, inside it: a page made to go as deep as can be.
      ["layered", layers(n), { ...layers(n), content: [...layers(n).content!, p("last", "more")] }, "content"],
      ["long and nearly alike", page((i) => `${"a long paragraph ".repeat(60)}${i}`), page((i) => `${"a long paragraph ".repeat(60)}${i} edited`), "content"],
      ["nearly alike, in many short stretches", ...(["", " edited"].map((end) => page((i) => (i % 140 === 0 ? `stop ${i}` : `${"a long paragraph ".repeat(60)}${i}${end}`))) as [J, J]), "content"],
      ["none alike", page((i) => `a ${i}`, false), page((i) => `b ${i}`, false), "content"],
    ];
    for (const [name, from, to, by] of cases) {
      const built = performance.now();
      const body = jsonToYDoc(from);
      jsonToYDoc(to);
      const started = performance.now();
      const building = started - built;
      replaceBody(body, to, null, by);
      const took = performance.now() - started;
      console.info(`${name}: ${took.toFixed(0)} ms; building both: ${building.toFixed(0)} ms`);
      expect(yDocToDoc(body).eq(parseDoc(to)), name).toBe(true);
      // Against making the same two pages, so that a slow machine is slow at both.
      expect(took, name).toBeLessThan(30 * building);
    }
  }, 120_000);
});
