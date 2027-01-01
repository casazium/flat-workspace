// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { hasContent, isValidBody, LOCAL_PREFIX, localName, makeOpenLocal, notSchema, ofUser, ofUserNotIn, openIndexedDb, pageOfName, paintPreview, purgeLocal } from "./local.ts";

const body = (text: string) => jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text }] }] });
const names = async () => (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => n?.startsWith(LOCAL_PREFIX) === true).sort();
afterEach(async () => {
  await purgeLocal(() => true);
});

describe("positive", () => {
  it("keeps a page's body on the device and loads it into a new document", async () => {
    const name = localName("u_1", "s1", "p_1");
    const first = new Y.Doc();
    const copy = (await openIndexedDb(name, first))!;
    Y.applyUpdate(first, Y.encodeStateAsUpdate(body("kept offline")));
    await new Promise((r) => setTimeout(r, 50));
    await copy.destroy();
    const second = new Y.Doc();
    const again = (await openIndexedDb(name, second))!;
    expect(second.getXmlFragment("body").toString()).toContain("kept offline");
    expect(hasContent(second)).toBe(true);
    await again.clear();
    expect(await names()).toEqual([]);
  });

  it("deletes one user's copies on sign-out, and copies from another schema, leaving the rest", async () => {
    for (const [user, schema] of [["u_a", "s1"], ["u_a", "s2"], ["u_b", "s1"]] as const) await (await openIndexedDb(localName(user, schema, "p"), new Y.Doc()))!.destroy();
    expect(await purgeLocal(ofUser("u_a"))).toHaveLength(2);
    expect(await names()).toEqual([localName("u_b", "s1", "p")]);
    await (await openIndexedDb(localName("u_b", "s0", "p"), new Y.Doc()))!.destroy();
    expect(await purgeLocal(notSchema("s1"))).toEqual([localName("u_b", "s0", "p")]);
  });

  it("paints a valid body as static HTML through the serializer", () => {
    const target = document.createElement("div");
    expect(paintPreview(target, body("first paint"))).toBe(true);
    expect(target.innerHTML).toBe('<p data-id="b_1">first paint</p>');
  });
});

describe("negative", () => {
  it("refuses to validate or paint an invalid body, and paints nothing", () => {
    const bad = body("x");
    const fragment = bad.getXmlFragment("body");
    fragment.insert(1, [(fragment.get(0) as Y.XmlElement).clone()]);
    expect(isValidBody(bad)).toBe(false);
    const target = document.createElement("div");
    target.textContent = "before";
    expect(paintPreview(target, bad)).toBe(false);
    expect(target.textContent).toBe("before");
  });

  it("has no local copy without IndexedDB, and purges nothing", async () => {
    const saved = globalThis.indexedDB;
    // @ts-expect-error - simulating a browser without IndexedDB
    delete globalThis.indexedDB;
    try {
      expect(await openIndexedDb("fw1:x", new Y.Doc())).toBeNull();
      expect(await purgeLocal(() => true, undefined)).toEqual([]);
    } finally {
      globalThis.indexedDB = saved;
    }
  });

  it("gives up on a copy that doesn't load in time, or can't be created, and closes it", async () => {
    let destroyed = 0;
    const stuck = makeOpenLocal({ timeoutMs: 20, create: () => ({ whenSynced: new Promise(() => {}), destroy: async () => void destroyed++ }) });
    expect(await stuck("fw1:slow", new Y.Doc())).toBeNull();
    expect(destroyed).toBe(1);
    const broken = makeOpenLocal({ create: () => { throw new Error("quota"); } });
    expect(await broken("fw1:broken", new Y.Doc())).toBeNull();
  });
});

describe("edge cases", () => {
  it("takes and paints a page with a table two people changed at once, which the page service will mend", () => {
    const cell = (id: string) => ({ type: "tableCell", attrs: { header: false, align: null }, content: [{ type: "paragraph", attrs: { id } }] });
    const doc = jsonToYDoc({ type: "doc", content: [{ type: "table", attrs: { id: "t" }, content: [{ type: "tableRow", content: [cell("a"), cell("b")] }, { type: "tableRow", content: [cell("c"), cell("d")] }] }] });
    const row = (doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    row.delete(0, 1);
    expect(isValidBody(doc)).toBe(true);
    const target = document.createElement("div");
    expect(paintPreview(target, doc)).toBe(true);
    expect(target.querySelectorAll("td")).toHaveLength(3);
    // Nothing else is let past: a row without a cell, or one id twice.
    row.delete(0, 1);
    expect(isValidBody(doc)).toBe(false);
  });

  it("encodes ids so a colon in one can't make a name match another user", () => {
    expect(localName("a:b", "s", "p:1")).toBe("fw1:a%3Ab:s:p%3A1");
    expect(ofUser("a")(localName("a:b", "s", "p"))).toBe(false);
    expect(notSchema("s")(localName("u", "s", "p"))).toBe(false);
  });

  it("treats an empty body as valid and without content, and ignores other databases when purging", async () => {
    const empty = new Y.Doc();
    expect(isValidBody(empty)).toBe(true);
    expect(hasContent(empty)).toBe(false);
    await new Promise<void>((resolve) => {
      const r = indexedDB.open("someone-else");
      r.onsuccess = () => {
        r.result.close();
        resolve();
      };
    });
    expect(await purgeLocal(() => true)).toEqual([]);
    expect((await indexedDB.databases()).map((d) => d.name)).toContain("someone-else");
  });
});

describe("positive, reconciliation names", () => {
  it("reads the page back from a copy's name, and picks this user's copies of pages not kept", () => {
    expect(pageOfName(localName("u_1", "s", "p/1 é"))).toBe("p/1 é");
    const gone = ofUserNotIn("u_1", new Set(["p_keep"]));
    expect(gone(localName("u_1", "s", "p_keep"))).toBe(false);
    expect(gone(localName("u_1", "s", "p_gone"))).toBe(true);
    expect(gone(localName("u_2", "s", "p_gone"))).toBe(false);
  });
});

describe("negative, reconciliation names", () => {
  it("reads no page from names that aren't ours or are damaged, and deletes this user's damaged ones", () => {
    for (const name of ["other:u:s:p", `${LOCAL_PREFIX}u:s`, `${LOCAL_PREFIX}u:s:p:extra`, `${LOCAL_PREFIX}u:s:`, `${LOCAL_PREFIX}u:s:%E0%A4%A`]) expect(pageOfName(name), name).toBeNull();
    expect(ofUserNotIn("u", new Set(["p"]))(`${LOCAL_PREFIX}u:s:%E0%A4%A`)).toBe(true);
    expect(ofUserNotIn("u", new Set(["p"]))("snapshot")).toBe(false);
  });
});

describe("edge cases, reconciliation names", () => {
  it("keeps nothing when nothing is kept, and tells apart users whose ids share a start", () => {
    const none = ofUserNotIn("u", new Set());
    expect(none(localName("u", "s", "p"))).toBe(true);
    expect(none(localName("u2", "s", "p"))).toBe(false);
    expect(ofUserNotIn("a:b", new Set())(localName("a", "s", "b:p"))).toBe(false);
  });
});
