import { describe, expect, it } from "vitest";
import { EARLIER_CHARS, EARLIER_ITEMS, EARLIER_STATES, EARLIER_TEXT, earlierCall, shortInput, type EarlierProposal } from "./earlier.ts";

/** Earlier proposals given back to the model as the calls it made (decision 0138). */
const proposal = (tool: EarlierProposal["tool"], input: Record<string, unknown>, state: EarlierProposal["state"] = "applied"): EarlierProposal => ({ tool, input, state });
const short = (input: Record<string, unknown>) => shortInput(input)!.input;
const callOf = (p: EarlierProposal) => earlierCall(p, "e_1")?.call;

describe("positive", () => {
  it("is the call the model made, by its own tool's name and fields", () => {
    expect(callOf(proposal("rename_page", { pageId: "p", title: "Bob's Page", was: "Bob" }))).toEqual({ id: "e_1", name: "rename_page", input: { pageId: "p", title: "Bob's Page" } });
    expect(callOf(proposal("edit_page", { pageId: "p", place: "end", markdown: "x" }))).toEqual({ id: "e_1", name: "append_to_page", input: { pageId: "p", markdown: "x" } });
    expect(callOf(proposal("edit_page", { pageId: "p", place: { after: "b", hashes: ["h"] }, markdown: "x" }))).toEqual({ id: "e_1", name: "append_to_page", input: { pageId: "p", markdown: "x", after: "b", hash: "h" } });
    expect(callOf(proposal("edit_page", { pageId: "p", place: { from: "a", to: "b", hashes: ["h", "i"] }, markdown: "" }))).toEqual({ id: "e_1", name: "update_page", input: { pageId: "p", from: "a", to: "b", hashes: ["h", "i"], markdown: "" } });
    for (const tool of ["create_page", "create_row", "update_row"] as const) expect(callOf(proposal(tool, { title: "T" }))).toEqual({ id: "e_1", name: tool, input: { title: "T" } });
  });

  it("says what became of it, and only an applied one was made", () => {
    const results = EARLIER_STATES.map((state) => earlierCall(proposal("rename_page", {}, state), "e")!.result);
    expect(new Set(results).size).toBe(EARLIER_STATES.length);
    expect(EARLIER_STATES.filter((_, i) => results[i]!.includes("the change was made"))).toEqual(["applied"]);
    expect(EARLIER_STATES.filter((_, i) => /nothing (has|was) changed/.test(results[i]!))).toEqual(["open", "discarded", "changed"]);
  });
});

describe("negative", () => {
  it("is nothing for a place no tool of ours takes", () => {
    for (const place of [undefined, null, "start", 3, {}, { hashes: ["h"] }]) expect(earlierCall(proposal("edit_page", { pageId: "p", place, markdown: "x" }), "e")).toBeNull();
  });

  it("leaves out one that is still too long with its texts cut", () => {
    const cells = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`c${i}`, "x".repeat(5_000)]));
    expect(shortInput({ cells })).toBeNull();
    expect(earlierCall(proposal("update_row", { cells }), "e")).toBeNull();
  });
});

describe("edge cases", () => {
  it("cuts a long text on a whole character, keeps one at the limit, and cuts nothing twice", () => {
    expect(shortInput({ markdown: "x".repeat(EARLIER_TEXT) })).toEqual({ input: { markdown: "x".repeat(EARLIER_TEXT) }, cut: false });
    const cut = short({ markdown: `${"x".repeat(EARLIER_TEXT - 2)}😀😀` });
    expect(cut["markdown"]).toBe(`${"x".repeat(EARLIER_TEXT - 2)}…`);
    expect((cut["markdown"] as string).isWellFormed()).toBe(true);
    expect(shortInput(cut)).toEqual({ input: cut, cut: false });
  });

  it("cuts long lists and wide objects, and stops in something nested without end", () => {
    const many = Array.from({ length: EARLIER_ITEMS + 5 }, (_, i) => `h${i}`);
    expect(short({ hashes: many })["hashes"]).toHaveLength(EARLIER_ITEMS);
    expect(Object.keys(short(Object.fromEntries(many.map((k) => [k, 1]))))).toHaveLength(EARLIER_ITEMS);
    let deep: unknown = "end";
    for (let i = 0; i < 50_000; i++) deep = [deep];
    expect(JSON.stringify(shortInput({ deep })).length).toBeLessThan(EARLIER_CHARS);
  });

  it("says when it isn't all there, whether it was cut here or by the tab, and not otherwise", () => {
    const result = (input: Record<string, unknown>, cut?: boolean) => earlierCall({ ...proposal("create_page", input), ...(cut === undefined ? {} : { cut }) }, "e")!.result;
    const many = Array.from({ length: EARLIER_ITEMS + 1 }, () => 1);
    for (const input of [{ markdown: "x".repeat(EARLIER_TEXT + 1) }, { many }, { cells: Object.fromEntries(many.map((v, i) => [`c${i}`, v])) }]) expect(result(input)).toContain("shortened here");
    expect(result({ title: "T" }, true)).toContain("shortened here");
    expect(result({ title: "T", many: many.slice(1) })).not.toContain("shortened");
  });

  it("drops names that a guarded JSON parser refuses, at any depth", () => {
    const input = JSON.parse('{"title":"T","__proto__":{"a":1},"cells":{"constructor":{"prototype":1},"ok":2}}') as Record<string, unknown>;
    expect(JSON.stringify(short(input))).toBe('{"title":"T","cells":{"ok":2}}');
  });

  it("keeps an empty input, other scripts, and values that aren't texts", () => {
    expect(short({})).toEqual({});
    expect(short({ title: "首页 🏠", private: false, n: 0, none: null })).toEqual({ title: "首页 🏠", private: false, n: 0, none: null });
  });
});

describe("edge cases: a page moved on its card", () => {
  it("doesn't tell the model where the person moved it from, which its tool doesn't take", () => {
    const { call } = earlierCall({ tool: "create_page", state: "applied", input: { parentId: null, title: "T", markdown: "x", private: false, from: "p_1" } }, "c1")!;
    expect(call.input).toEqual({ parentId: null, title: "T", markdown: "x", private: false });
  });
});

describe("edge cases: the id of what was made", () => {
  it("is told for a page or a row once made, and for nothing else", () => {
    const result = (over: Partial<EarlierProposal>) => earlierCall({ tool: "create_page", state: "applied", made: "p_new", input: { title: "T" }, ...over }, "c1")!.result;
    for (const tool of ["create_page", "create_database", "create_row"] as const) expect(result({ tool })).toMatch(/the change was made\. Its id: p_new\.$/);
    for (const state of EARLIER_STATES.filter((s) => s !== "applied")) expect(result({ state })).not.toContain("p_new");
    expect(result({ tool: "rename_page", input: { pageId: "p_1", title: "T" } })).not.toContain("p_new");
    const { made: _, ...without } = { tool: "create_page" as const, state: "applied" as const, made: "x", input: { title: "T" } };
    expect(earlierCall(without, "c1")!.result).not.toContain("id");
  });
});

describe("edge cases: a database made on its card", () => {
  it("goes back as the call was made: its table, cut where it is long, and not the hash the card keeps", () => {
    const csv = `Name,N\n${"Ada,1\n".repeat(20_000)}`;
    const { call } = earlierCall({ tool: "create_database", state: "open", input: { parentId: null, title: "T", csv, private: true, from: "p_1", hash: "abc" } }, "c1")!;
    expect(call.name).toBe("create_database");
    expect(call.input).toMatchObject({ parentId: null, title: "T", private: true, csv: expect.stringMatching(/^Name,N\nAda,1\n/) });
    expect(Object.keys(call.input as object).sort()).toEqual(["csv", "parentId", "private", "title"]);
    expect((call.input as { csv: string }).csv.length).toBeLessThan(csv.length);
  });
});

describe("negative: a database that wasn't made", () => {
  it("isn't said to be a page that changed, and a failed one is looked for in the list", () => {
    const result = (tool: "create_database" | "edit_page", state: "changed" | "failed") => earlierCall({ tool, state, input: tool === "edit_page" ? { pageId: "p", place: "end", markdown: "x" } : { title: "T", csv: "A,B" } }, "c")!.result;
    expect(result("create_database", "changed")).toMatch(/couldn't be made as the card showed it: nothing was made\./);
    expect(result("create_database", "failed")).toContain("list the pages to see");
    expect(result("edit_page", "changed")).toContain("the page had changed since");
  });
});

describe("edge cases: a page proposed inside another", () => {
  const input = { parentId: null, under: "pr_1", title: "Cats", markdown: "x" };
  it("is told so, without the other's card id, which a later answer couldn't use", () => {
    const { call, result } = earlierCall({ tool: "create_page", state: "open", input }, "c1")!;
    expect(call.input).toEqual({ parentId: null, title: "Cats", markdown: "x" });
    expect(result).toMatch(/inside another page proposed in the same answer\.$/);
    expect(result).not.toContain("pr_1");
  });
  it("isn't told of one that went under a page already made", () => {
    expect(earlierCall({ tool: "create_page", state: "applied", made: "p_2", input: { parentId: "p_1", title: "Cats", markdown: "x" } }, "c1")!.result).not.toContain("same answer");
  });
});
