import { describe, expect, it } from "vitest";
import { given } from "./given.ts";

/** A tool call's input as the model meant it (decision 0140). What chat does with it is in chat.test.ts. */
const P = "p_4f0c2a91d7";

describe("positive", () => {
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
