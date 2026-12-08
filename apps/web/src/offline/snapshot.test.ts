import { describe, expect, it } from "vitest";
import { OLD_SNAPSHOT_KEY, SNAPSHOT_KEY, storageSnapshots, WORKSPACE_KEY, workspaceKey, type Snapshot } from "./local.ts";

const SNAP: Snapshot = { user: { id: "u_1", name: "Ada" } };
function memory() {
  const map = new Map<string, string>();
  return { map, storage: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) } };
}

describe("positive", () => {
  it("remembers, recalls and forgets who signed in last, and nothing of their pages", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.remember(SNAP);
    expect(JSON.parse(map.get(SNAPSHOT_KEY)!)).toEqual({ user: { id: "u_1", name: "Ada" } });
    expect(s.recall()).toEqual(SNAP);
    s.forget();
    expect(s.recall()).toBeNull();
    expect(map.size).toBe(0);
  });

  it("remembers the workspace each user opened last, apart from who signed in", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    expect(s.lastWorkspace("u_1")).toBeNull();
    s.rememberWorkspace("u_1", "w_2");
    s.rememberWorkspace("u_2", "w_9");
    expect(map.get(workspaceKey("u_1"))).toBe("w_2");
    expect(s.lastWorkspace("u_1")).toBe("w_2");
    expect(s.lastWorkspace("u_2")).toBe("w_9");
    s.forget();
    expect(s.lastWorkspace("u_1")).toBe("w_2");
  });

  it("opens a workspace an invite just joined first, once, even for someone with a workspace of their own", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.rememberWorkspace("u_1", "w_1");
    s.rememberWorkspace(null, "w_joined");
    expect(map.get(WORKSPACE_KEY)).toBe("w_joined");
    expect(s.lastWorkspace("u_1")).toBe("w_joined");
    s.rememberWorkspace("u_1", "w_joined");
    expect(map.has(WORKSPACE_KEY)).toBe(false);
    expect(s.lastWorkspace("u_1")).toBe("w_joined");
    expect(s.lastWorkspace("u_other")).toBeNull();
  });
});

describe("negative", () => {
  it("recalls nothing from damaged or foreign data", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    for (const raw of ["not json", "null", "{}", '{"user":{}}', '{"user":{"id":""}}', '{"user":{"id":"u"}}', '{"user":{"id":5,"name":"x"}}', '{"user":{"id":"u","name":null}}']) {
      map.set(SNAPSHOT_KEY, raw);
      expect(s.recall(), raw).toBeNull();
    }
  });

  it("works without storage, and when storage throws", () => {
    const none = storageSnapshots(undefined);
    none.remember(SNAP);
    none.rememberWorkspace("u_1", "w");
    expect(none.recall()).toBeNull();
    expect(none.lastWorkspace("u_1")).toBeNull();
    none.forget();
    const boom = () => {
      throw new Error("blocked");
    };
    const blocked = storageSnapshots({ getItem: boom, setItem: boom, removeItem: boom });
    expect(() => blocked.remember(SNAP)).not.toThrow();
    expect(() => blocked.rememberWorkspace("u_1", "w")).not.toThrow();
    expect(() => blocked.rememberWorkspace(null, "w")).not.toThrow();
    expect(blocked.recall()).toBeNull();
    expect(blocked.lastWorkspace("u_1")).toBeNull();
    expect(() => blocked.forget()).not.toThrow();
  });
});

describe("edge cases", () => {
  it("deletes M1's snapshot, which held a page list, when remembering or forgetting", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    map.set(OLD_SNAPSHOT_KEY, '{"me":{"user":{"id":"u_1"}},"pages":[{"title":"Secret plan"}]}');
    expect(s.recall()).toBeNull();
    s.remember(SNAP);
    expect(map.has(OLD_SNAPSHOT_KEY)).toBe(false);
    map.set(OLD_SNAPSHOT_KEY, "x");
    s.forget();
    expect(map.has(OLD_SNAPSHOT_KEY)).toBe(false);
  });

  it("keeps only the latest of each, and keys users and workspaces whatever their ids look like", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.remember({ user: { id: "u_1", name: "Ada" } });
    s.remember({ user: { id: "u é/2:x", name: "" } });
    expect(s.recall()).toEqual({ user: { id: "u é/2:x", name: "" } });
    s.rememberWorkspace("u é/2:x", "w_1");
    s.rememberWorkspace("u é/2:x", "w é/2");
    expect(s.lastWorkspace("u é/2:x")).toBe("w é/2");
    expect(workspaceKey("u é/2:x")).toBe(`${WORKSPACE_KEY}:u%20%C3%A9%2F2%3Ax`);
    expect([...map.keys()].sort()).toEqual([SNAPSHOT_KEY, workspaceKey("u é/2:x")].sort());
  });

  it("keeps only the user's id and name, whatever else is passed", () => {
    const { map, storage } = memory();
    storageSnapshots(storage).remember({ user: { id: "u_1", name: "Ada", email: "ada@example.test" } } as unknown as Snapshot);
    expect(map.get(SNAPSHOT_KEY)).toBe('{"user":{"id":"u_1","name":"Ada"}}');
  });
});
