import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Authors } from "./authors.ts";

/** One client's document and the update its next edit makes. */
function writer(client: number) {
  const doc = new Y.Doc();
  doc.clientID = client;
  const type = (text: string): Uint8Array => {
    const before = Y.encodeStateVector(doc);
    doc.getText("t").insert(doc.getText("t").length, text);
    return Y.encodeStateAsUpdate(doc, before);
  };
  return { doc, type };
}
/** Takes an update as the page service does: claims, then the change, then the credit. */
function take(authors: Authors, page: Y.Doc, update: Uint8Array, user: string) {
  const claimed = authors.claims(page, update, user);
  Y.applyUpdate(page, update);
  return authors.credit(user, claimed);
}

describe("positive", () => {
  it("names whoever sent an item as its author", () => {
    const [authors, page, ann, ben] = [new Authors(), new Y.Doc(), writer(1), writer(2)];
    expect(take(authors, page, ann.type("abc"), "ann")).toEqual({ author: "ann", spans: [{ client: 1, clock: 0, user: "ann" }] });
    take(authors, page, ben.type("x"), "ben");
    expect([authors.of(1, 0), authors.of(1, 2), authors.of(2, 0)]).toEqual(["ann", "ann", "ben"]);
  });

  it("starts from the stored spans", () => {
    const authors = new Authors([
      { client: 1, clock: 0, user: "ann" },
      { client: 1, clock: 5, user: "ben" },
    ]);
    expect([authors.of(1, 4), authors.of(1, 5), authors.of(1, 99)]).toEqual(["ann", "ben", "ben"]);
  });

  it("records a client once while one person sends it", () => {
    const [authors, page, ann] = [new Authors(), new Y.Doc(), writer(1)];
    take(authors, page, ann.type("a"), "ann");
    expect(take(authors, page, ann.type("b"), "ann").spans).toEqual([]);
  });
});

describe("negative", () => {
  it("credits items sent under someone else's client id to the sender, from there on", () => {
    const [authors, page, ann] = [new Authors(), new Y.Doc(), writer(1)];
    take(authors, page, ann.type("abc"), "ann");
    // Mallory continues Ann's client.
    const forged = ann.type("forged");
    expect(take(authors, page, forged, "mallory").spans).toEqual([{ client: 1, clock: 3, user: "mallory" }]);
    expect([authors.of(1, 2), authors.of(1, 3)]).toEqual(["ann", "mallory"]);
  });

  it("gives nobody items the page already holds, however often they're sent again", () => {
    const [authors, page, ann] = [new Authors(), new Y.Doc(), writer(1)];
    take(authors, page, ann.type("abc"), "ann");
    expect(take(authors, page, Y.encodeStateAsUpdate(ann.doc), "ben").spans).toEqual([]);
    expect(authors.of(1, 0)).toBe("ann");
  });

  it("records nothing for an update that isn't credited, as one the gate refuses", () => {
    const [authors, page, ann] = [new Authors(), new Y.Doc(), writer(1)];
    expect(authors.claims(page, ann.type("a"), "ann")).toHaveLength(1);
    expect(authors.of(1, 0)).toBeNull();
  });

  it("throws on bytes that aren't an update", () => {
    expect(() => new Authors().claims(new Y.Doc(), new Uint8Array([255, 255, 255]), "ann")).toThrow();
  });
});

describe("edge cases", () => {
  it("doesn't know the author of an unknown client, or of items before its first span", () => {
    const authors = new Authors([{ client: 1, clock: 5, user: "ann" }]);
    expect([authors.of(9, 0), authors.of(1, 4)]).toEqual([null, null]);
  });

  it("claims nothing for an update of deletions, or an empty one", () => {
    const [authors, page, ann] = [new Authors(), new Y.Doc(), writer(1)];
    take(authors, page, ann.type("abc"), "ann");
    const ben = new Y.Doc();
    Y.applyUpdate(ben, Y.encodeStateAsUpdate(page));
    const before = Y.encodeStateVector(ben);
    ben.getText("t").delete(0, 1);
    expect(authors.claims(page, Y.encodeStateAsUpdate(ben, before), "ben")).toEqual([]);
    expect(authors.claims(page, Y.encodeStateAsUpdate(new Y.Doc()), "ben")).toEqual([]);
  });

  it("claims each client of an update that carries several", () => {
    const [authors, page, ann, ben] = [new Authors(), new Y.Doc(), writer(1), writer(2)];
    const both = Y.mergeUpdates([ann.type("a"), ben.type("b")]);
    expect(take(authors, page, both, "cy").spans.map((s) => s.client).sort()).toEqual([1, 2]);
  });
});
