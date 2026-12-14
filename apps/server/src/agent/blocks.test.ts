import { describe, expect, it } from "vitest";
import { blockHash, MAX_EDIT_BLOCKS, place, type Block } from "./blocks.ts";

/** Where an agent's change goes (M6 PR 2b; decision 0081): blocks named by id, checked against their hashes as read. */
const p = (id: string, text = id): Block => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
const page = [p("a"), p("b"), p("c")];
const h = (...blocks: Block[]) => blocks.map(blockHash);
const ids = (placed: ReturnType<typeof place>) => ("content" in placed ? placed.content.map((b) => b.attrs?.["id"]) : placed.refused);

describe("positive", () => {
  it("replaces a run of blocks, one block, or adds after one, or at the end", () => {
    expect(ids(place(page, { replace: { from: "a", to: "b" }, hashes: h(page[0]!, page[1]!) }, [p("x")]))).toEqual(["x", "c"]);
    expect(ids(place(page, { replace: { from: "b", to: "b" }, hashes: h(page[1]!) }, [p("x"), p("y")]))).toEqual(["a", "x", "y", "c"]);
    expect(ids(place(page, { after: "c", hashes: h(page[2]!) }, [p("x")]))).toEqual(["a", "b", "c", "x"]);
    expect(ids(place(page, { after: "a", hashes: h(page[0]!) }, [p("x")]))).toEqual(["a", "x", "b", "c"]);
    expect(ids(place(page, { end: true }, [p("x")]))).toEqual(["a", "b", "c", "x"]);
  });

  it("hashes a block by its content, whatever order its keys come in", () => {
    expect(blockHash({ type: "paragraph", attrs: { id: "a" } })).toBe(blockHash({ attrs: { id: "a" }, type: "paragraph" }));
    expect(blockHash(p("a"))).toMatch(/^[0-9a-f]{16}$/);
    expect(blockHash(p("a", "one"))).not.toBe(blockHash(p("a", "two")));
  });
});

describe("negative", () => {
  it("refuses blocks that changed since they were read, in any position, and hashes in another order", () => {
    expect(ids(place(page, { replace: { from: "a", to: "c" }, hashes: [...h(page[0]!, page[1]!), blockHash(p("c", "old"))] }, []))).toBe("changed");
    expect(ids(place(page, { replace: { from: "a", to: "b" }, hashes: h(page[1]!, page[0]!) }, []))).toBe("changed");
    expect(ids(place(page, { after: "b", hashes: h(page[0]!) }, [p("x")]))).toBe("changed");
  });

  it("refuses a hash count that isn't the run's", () => {
    expect(ids(place(page, { replace: { from: "a", to: "b" }, hashes: h(page[0]!) }, []))).toBe("changed");
    expect(ids(place(page, { replace: { from: "a", to: "a" }, hashes: h(page[0]!, page[0]!) }, []))).toBe("changed");
  });

  it("refuses blocks that aren't on the page, and a run that ends before it starts", () => {
    expect(ids(place(page, { after: "z", hashes: h(page[0]!) }, []))).toBe("missing");
    expect(ids(place(page, { replace: { from: "a", to: "z" }, hashes: [] }, []))).toBe("missing");
    expect(ids(place(page, { replace: { from: "c", to: "a" }, hashes: h(...page) }, []))).toBe("missing");
  });

  it("refuses more blocks than one change holds", () => {
    const many = Array.from({ length: MAX_EDIT_BLOCKS + 1 }, (_, i) => p(`n${i}`));
    expect(ids(place(page, { end: true }, many))).toBe("too-many");
    const long = Array.from({ length: MAX_EDIT_BLOCKS + 1 }, (_, i) => p(`n${i}`));
    expect(ids(place(long, { replace: { from: "n0", to: `n${MAX_EDIT_BLOCKS}` }, hashes: h(...long) }, []))).toBe("too-many");
  });
});

describe("edge cases", () => {
  it("adding at the end of a page that is one empty paragraph takes its place", () => {
    expect(ids(place([{ type: "paragraph", attrs: { id: "e" } }], { end: true }, [p("x")]))).toEqual(["x"]);
    // An empty paragraph with others around it stays.
    expect(ids(place([p("a"), { type: "paragraph", attrs: { id: "e" } }], { end: true }, [p("x")]))).toEqual(["a", "e", "x"]);
  });

  it("replacing every block with nothing leaves nothing, for the page service to fill", () => {
    expect(ids(place(page, { replace: { from: "a", to: "c" }, hashes: h(...page) }, []))).toEqual([]);
  });

  it("takes exactly the maximum, and blocks without ids can't be named", () => {
    const many = Array.from({ length: MAX_EDIT_BLOCKS }, (_, i) => p(`n${i}`));
    expect(ids(place([], { end: true }, many))).toHaveLength(MAX_EDIT_BLOCKS);
    expect(ids(place([{ type: "paragraph" }], { after: "null", hashes: h({ type: "paragraph" }) }, []))).toBe("missing");
  });

  it("finds the first block with an id when two share it", () => {
    const twice = [p("a", "one"), p("a", "two")];
    expect(ids(place(twice, { replace: { from: "a", to: "a" }, hashes: h(twice[0]!) }, [p("x")]))).toEqual(["x", "a"]);
  });
});
