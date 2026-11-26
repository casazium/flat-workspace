import { describe, expect, it } from "vitest";
import { SNAPSHOT_KEY, storageSnapshots, type Snapshot } from "./local.ts";

const SNAP: Snapshot = { me: { user: { id: "u_1", name: "Ada" }, workspace: { id: "w", name: "W" } }, pages: [{ id: "p", parentId: null, title: "P", icon: null, sortKey: "a0000", trashedAt: null }] };
function memory() {
  const map = new Map<string, string>();
  return { map, storage: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) } };
}

describe("positive", () => {
  it("remembers, recalls and forgets the snapshot", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.remember(SNAP);
    expect(map.has(SNAPSHOT_KEY)).toBe(true);
    expect(s.recall()).toEqual(SNAP);
    s.forget();
    expect(s.recall()).toBeNull();
  });
});

describe("negative", () => {
  it("recalls nothing from damaged or foreign data", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    for (const raw of ["not json", "null", '{"me":{}}', '{"me":{"user":{"id":"u"}},"pages":"x"}']) {
      map.set(SNAPSHOT_KEY, raw);
      expect(s.recall(), raw).toBeNull();
    }
  });

  it("works without storage, and when storage throws", () => {
    const none = storageSnapshots(undefined);
    none.remember(SNAP);
    expect(none.recall()).toBeNull();
    none.forget();
    const throwing = storageSnapshots({
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    });
    expect(() => throwing.remember(SNAP)).not.toThrow();
    expect(throwing.recall()).toBeNull();
    expect(() => throwing.forget()).not.toThrow();
  });
});

describe("edge cases", () => {
  it("replaces an older snapshot, and keeps an empty page list", () => {
    const { storage } = memory();
    const s = storageSnapshots(storage);
    s.remember(SNAP);
    s.remember({ ...SNAP, pages: [] });
    expect(s.recall()!.pages).toEqual([]);
  });
});
