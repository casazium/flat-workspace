import { describe, expect, it } from "vitest";
import { pageTitle, pageTree, type PageNode } from "./tree.ts";
import { page } from "./testing.ts";

const shape = (nodes: PageNode[]): unknown => nodes.map((n) => (n.children.length === 0 ? n.page.id : { [n.page.id]: shape(n.children) }));

describe("positive", () => {
  it("nests children under parents, siblings by sort key", () => {
    const a = page({ id: "a", sortKey: "a0001" });
    const b = page({ id: "b", sortKey: "a0000" });
    const a1 = page({ id: "a1", parentId: "a", sortKey: "a0001" });
    const a0 = page({ id: "a0", parentId: "a", sortKey: "a0000" });
    expect(shape(pageTree([a1, a, a0, b]))).toEqual(["b", { a: ["a0", "a1"] }]);
  });

  it("names a page without a title Untitled", () => {
    expect(pageTitle({ title: "Plan" })).toBe("Plan");
    expect(pageTitle({ title: "" })).toBe("Untitled");
  });
});

describe("negative", () => {
  it("shows a page whose parent isn't listed at the top level instead of hiding it", () => {
    expect(shape(pageTree([page({ id: "orphan", parentId: "gone" })]))).toEqual(["orphan"]);
  });

  it("breaks a cycle in bad data rather than hiding the pages in it", () => {
    const tree = pageTree([page({ id: "x", parentId: "y", sortKey: "a0" }), page({ id: "y", parentId: "x", sortKey: "a1" })]);
    const all = JSON.stringify(shape(tree));
    expect(all).toContain("x");
    expect(all).toContain("y");
  });
});

describe("edge cases", () => {
  it("handles no pages, one page, and a page that is its own parent", () => {
    expect(pageTree([])).toEqual([]);
    expect(shape(pageTree([page({ id: "solo" })]))).toEqual(["solo"]);
    expect(shape(pageTree([page({ id: "self", parentId: "self" })]))).toEqual(["self"]);
  });

  it("orders equal sort keys by id, and treats whitespace-only titles as untitled", () => {
    expect(shape(pageTree([page({ id: "b", sortKey: "k" }), page({ id: "a", sortKey: "k" })]))).toEqual(["a", "b"]);
    expect(pageTitle({ title: "   " })).toBe("Untitled");
  });

  it("keeps a deep chain nested", () => {
    const chain = Array.from({ length: 50 }, (_, i) => page({ id: `d${i}`, parentId: i === 0 ? null : `d${i - 1}` }));
    let depth = 0;
    for (let nodes = pageTree(chain.reverse()); nodes.length > 0; nodes = nodes[0]!.children) depth++;
    expect(depth).toBe(50);
  });
});
