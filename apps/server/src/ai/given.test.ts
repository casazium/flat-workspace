import { describe, expect, it } from "vitest";
import { given } from "./given.ts";

/** A tool call's input as the model meant it (decision 0140). What chat does with it is in chat.test.ts. */
const P = "p_4f0c2a91d7";

describe("positive", () => {
  it("a title's narrow and unbroken spaces are plain ones, and other text keeps its own", () => {
    expect(given("rename_page", { pageId: P, title: "Popular\u00a0models\u202f2" })).toEqual({ pageId: P, title: "Popular models 2" });
    expect(given("create_page", { title: "\u732b\u3000\u72ac", markdown: "5\u00a0km" })).toEqual({ title: "\u732b\u3000\u72ac", markdown: "5\u00a0km" });
  });

  it("leaves alone a call that fills in only what it means", () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["append_to_page", { pageId: P, markdown: "Text", after: "b_1", hash: "0123456789abcdef" }],
      ["create_page", { title: "Plan", markdown: "", parentId: P, private: true }],
      ["list_pages", { parentId: P, cursor: "WyJhIl0" }],
      ["update_row", { rowId: "r_1", title: "New", cells: { s: "o_done" } }],
    ];
    for (const [tool, input] of calls) expect(given(tool, input)).toEqual(input);
  });

  it.each([
    ["append_to_page", "after"],
    ["create_page", "parentId"],
    ["list_pages", "parentId"],
    ["list_pages", "cursor"],
    ["get_rows", "cursor"],
    ["summarize_rows", "property"],
    ["summarize_rows", "groupBy"],
  ])("%s: a blank %s is one left out", (tool, field) => {
    for (const blank of ["", "  ", "\n", "None", "none", "null", " NULL ", null]) expect(given(tool, { keep: "x", [field]: blank })).toEqual({ keep: "x" });
  });

  it("reads a yes or a no written as text", () => {
    for (const yes of ["true", "True", " TRUE ", "yes", "Yes"]) expect(given("create_page", { private: yes })).toEqual({ private: true });
    for (const no of ["false", "False", " FALSE\n", "no"]) expect(given("create_page", { private: no })).toEqual({ private: false });
  });

  it("takes a blank title beside a row's new values as one left out", () => {
    expect(given("update_row", { rowId: "r_1", title: "", cells: { s: "o_done" } })).toEqual({ rowId: "r_1", cells: { s: "o_done" } });
    for (const blank of ["  ", "None", null]) expect(given("update_row", { rowId: "r_1", title: blank, cells: { s: null } })).toEqual({ rowId: "r_1", cells: { s: null } });
  });

  it("takes blank values beside a row's new title as left out", () => {
    for (const blank of ["", "None", null]) expect(given("update_row", { rowId: "r_1", title: "New", cells: blank })).toEqual({ rowId: "r_1", title: "New" });
  });
});

describe("negative", () => {
  it("keeps anything else said about Private, to be refused rather than guessed at", () => {
    for (const odd of ["", " ", "None", "1", "truefalse", "yes please", 1, 0, {}, []]) expect(given("create_page", { private: odd })).toEqual({ private: odd });
  });

  it("keeps a blank where the tool needs something, so it is refused as before", () => {
    expect(given("append_to_page", { pageId: "", markdown: "" })).toEqual({ pageId: "", markdown: "" });
    expect(given("update_page", { pageId: P, from: "", to: "", hashes: [], markdown: "" })).toEqual({ pageId: P, from: "", to: "", hashes: [], markdown: "" });
    expect(given("rename_page", { pageId: P, title: "" })).toEqual({ pageId: P, title: "" });
    expect(given("get_rows", { databaseId: "None" })).toEqual({ databaseId: "None" });
  });

  it("changes nothing for a tool it doesn't know, whatever its name", () => {
    for (const tool of ["delete_everything", "", "constructor", "__proto__", "toString"]) expect(given(tool, { after: "", parentId: "", private: "true" })).toEqual({ after: "", parentId: "", private: "true" });
  });
});

describe("edge cases", () => {
  it("clears a row's title when that is all that was asked", () => {
    for (const cells of [undefined, null, {}, "", "text"]) expect(given("update_row", { rowId: "r_1", title: "", cells })).toHaveProperty("title", "");
  });

  it("takes only the whole word None or null for a blank", () => {
    for (const id of ["none_1", "p_null", "nonenull", "undefined", "0", "end"]) expect(given("append_to_page", { after: id })).toEqual({ after: id });
    for (const id of [0, false, [], {}]) expect(given("append_to_page", { after: id })).toEqual({ after: id });
  });

  it("keeps titles and text that say None, true or nothing", () => {
    const input = { title: "None", markdown: "true" };
    expect(given("create_page", input)).toEqual(input);
    expect(given("update_row", { title: "None", cells: {} })).toEqual({ title: "None", cells: {} });
  });

  it("copes with no fields at all, comes to the same when read twice, and leaves its input as it was", () => {
    expect(given("list_pages", {})).toEqual({});
    const input = Object.freeze({ title: "T", parentId: "", private: "True" });
    const once = given("create_page", input);
    expect(once).toEqual({ title: "T", private: true });
    expect(given("create_page", once)).toEqual(once);
    expect(input).toEqual({ title: "T", parentId: "", private: "True" });
  });
});

describe("a new page's text that starts with its title again (decision 0146)", () => {
  const text = (title: unknown, markdown: unknown, tool = "create_page") => given(tool, { title, markdown })["markdown"];

  it("positive: loses that heading, of any size and with marks around it, and the blank lines after it", () => {
    expect(text("Ferries", "# Ferries\n\nFerries are watercraft.\n\n## Types\n")).toBe("Ferries are watercraft.\n\n## Types\n");
    for (const heading of ["# Ferries", "### ferries", "# **Ferries**", "#  Ferries  ", "# Ferries #", "\n \n  # Ferries"]) expect(text(" Ferries ", `${heading}\r\n\r\nText`)).toBe("Text");
    expect(text("Bob’s “big” page", "# Bob's \"big\"  page\nText")).toBe("Text");
  });

  it("negative: keeps any other start", () => {
    for (const markdown of ["# Ferries of Norway\n\nText", "## Types\n\n# Ferries", "Ferries\n\nText", "#Ferries\nText", "    # Ferries\nText", "- # Ferries", "```\n# Ferries\n```", "####### Ferries", "", " \n"]) expect(text("Ferries", markdown)).toBe(markdown);
    for (const title of ["", "  ", "**", undefined, 7]) expect(text(title, "# **\nText")).toBe("# **\nText");
    expect(text("Ferries", 7)).toBe(7);
  });

  it("negative: is only for a new page, not for text added to one", () => {
    for (const tool of ["append_to_page", "update_page", "create_row"]) expect(text("Ferries", "# Ferries\nText", tool)).toBe("# Ferries\nText");
  });

  it("edge cases: a heading alone leaves no text, one said twice goes twice, and marks in a name count", () => {
    for (const alone of ["# Ferries", "# Ferries\n", "# Ferries\n\n  \n"]) expect(text("Ferries", alone)!.toString().trim()).toBe("");
    expect(text("Ferries", "# Ferries\n\n## Ferries\nText")).toBe("Text");
    expect([text("C#", "# C#\nText"), text("C", "# C#\nText"), text("会议", "# 会议\nText"), text("Café", "# Cafe\u0301\nText")]).toEqual(["Text", "# C#\nText", "Text", "Text"]);
    expect(text("Ferries", "# Ferries\n    code")).toBe("    code");
  });

  it("edge cases: stays quick with very long text", () => {
    const from = performance.now();
    for (const long of [" ".repeat(200_000), "\n".repeat(200_000), `# ${" ".repeat(200_000)}x`, `# F${" #".repeat(100_000)}`, `# F${" ".repeat(200_000)}x`, "# F\n".repeat(50_000)]) text("F", long);
    // A title too long to be one isn't looked for.
    for (const long of [`x${"*".repeat(100_000)}b`, `x${" ".repeat(100_000)}b`, "a ".repeat(50_000)]) expect(text(long, `# ${long}\nText`)).toBe(`# ${long}\nText`);
    expect([text("a".repeat(1_000), `# ${"a".repeat(1_000)}\nText`), text("a".repeat(1_001), `# ${"a".repeat(1_001)}\nText`)!.toString().length]).toEqual(["Text", 1_008]);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

describe("edge cases: ids written as links", () => {
  it("are the id alone, whatever is around it, and nothing else is touched", () => {
    for (const id of ["p_1", " p_1 ", "fw-page:p_1", "[Plan](fw-page:p_1)", " fw-page:p_1\n"]) {
      expect(given("create_database", { parentId: id, title: " fw-page:p_1 " })).toEqual({ parentId: "p_1", title: " fw-page:p_1 " });
      expect(given("get_page", { pageId: id })).toEqual({ pageId: "p_1" });
    }
    expect(given("get_page", { pageId: "see fw-page:p_1" })).toEqual({ pageId: "see fw-page:p_1" });
    expect(given("get_page", { pageId: 5 })).toEqual({ pageId: 5 });
  });
});
