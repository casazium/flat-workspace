// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimAttachmentCache, clearAttachmentCache, dropAttachmentCopies } from "./cache.ts";
import { MAX_FILES, MAX_PAGES, PASTED_KEY, pastedOn } from "./pasted.ts";

/** Pasted files a device still has to have copied, by page (decision 0160). */
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("positive", () => {
  it("remembers a page's files until they are done, apart from other pages'", () => {
    pastedOn("p_1").add(["a_1", "a_2"]);
    pastedOn("p_2").add(["a_3"]);
    expect([pastedOn("p_1").list(), pastedOn("p_2").list(), pastedOn("p_3").list()]).toEqual([["a_1", "a_2"], ["a_3"], []]);
    pastedOn("p_1").done("a_1");
    expect(pastedOn("p_1").list()).toEqual(["a_2"]);
    pastedOn("p_1").done("a_2");
    expect([pastedOn("p_1").list(), pastedOn("p_2").list()]).toEqual([[], ["a_3"]]);
    pastedOn("p_2").done("a_3");
    expect(localStorage.getItem(PASTED_KEY)).toBeNull();
  });

  it("forgets them all on signing out, and when someone else signs in, but not for the same person", async () => {
    await claimAttachmentCache("u_1", null);
    pastedOn("p_1").add(["a_1"]);
    await claimAttachmentCache("u_1", null);
    expect(pastedOn("p_1").list()).toEqual(["a_1"]);
    await claimAttachmentCache("u_2", null);
    expect(pastedOn("p_1").list()).toEqual([]);
    pastedOn("p_1").add(["a_1"]);
    await clearAttachmentCache(null);
    expect(pastedOn("p_1").list()).toEqual([]);
  });
});

describe("negative", () => {
  it.each([["not JSON"], ["null"], ["{}"], ['["p_1"]'], ['[["p_1","a_1"]]'], ['[["p_1",[5]]]'], ['[[5,["a_1"]]]']])("takes nothing from %s, and writes over it", (kept) => {
    localStorage.setItem(PASTED_KEY, kept);
    expect(pastedOn("p_1").list()).toEqual([]);
    pastedOn("p_1").add(["a_1"]);
    expect(pastedOn("p_1").list()).toEqual(["a_1"]);
  });

  it("does nothing where storage is blocked, full or missing", () => {
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("blocked"); } };
    for (const store of [blocked, null]) {
      const pasted = pastedOn("p_1", store);
      expect(() => pasted.add(["a_1"])).not.toThrow();
      expect(() => pasted.done("a_1")).not.toThrow();
      expect(pasted.list()).toEqual([]);
    }
    vi.stubGlobal("localStorage", undefined);
    expect(pastedOn("p_1").list()).toEqual([]);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get: () => { throw new Error("denied"); } });
    expect(pastedOn("p_1").list()).toEqual([]);
  });
});

describe("edge cases", () => {
  it("keeps what two tabs on one page each add, once, and takes away only what each finished", () => {
    const [one, two] = [pastedOn("p_1"), pastedOn("p_1")];
    one.add(["a_1"]);
    two.add(["a_2", "a_1"]);
    expect(one.list()).toEqual(["a_1", "a_2"]);
    two.done("a_2");
    two.done("a_never");
    expect(one.list()).toEqual(["a_1"]);
  });

  it("keeps them when a session ends by itself, for the same person signing in again and nobody else", async () => {
    const deleted: string[] = [];
    const storage = { delete: async (name: string) => (deleted.push(name), true) };
    await claimAttachmentCache("u_1", null);
    pastedOn("p_1").add(["a_1"]);
    await dropAttachmentCopies(storage);
    await dropAttachmentCopies(null);
    expect(deleted).toHaveLength(1);
    await claimAttachmentCache("u_1", null);
    expect(pastedOn("p_1").list()).toEqual(["a_1"]);
    await dropAttachmentCopies(storage);
    await claimAttachmentCache("u_2", null);
    expect(pastedOn("p_1").list()).toEqual([]);
  });

  it("keeps the latest pages and a page's first files, up to its bounds", () => {
    for (let i = 0; i <= MAX_PAGES; i++) pastedOn(`p_${i}`).add([`a_${i}`]);
    expect(pastedOn("p_0").list()).toEqual([]);
    expect(pastedOn("p_1").list()).toEqual(["a_1"]);
    expect(pastedOn(`p_${MAX_PAGES}`).list()).toEqual([`a_${MAX_PAGES}`]);
    pastedOn("p_many").add(Array.from({ length: MAX_FILES + 1 }, (_, i) => `a_${i}`));
    expect(pastedOn("p_many").list()).toHaveLength(MAX_FILES);
  });
});
