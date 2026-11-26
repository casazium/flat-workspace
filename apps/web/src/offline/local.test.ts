// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { hasContent, isValidBody, LOCAL_PREFIX, localName, makeOpenLocal, notSchema, ofUser, openIndexedDb, paintPreview, purgeLocal } from "./local.ts";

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
