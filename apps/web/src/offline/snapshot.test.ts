import { describe, expect, it } from "vitest";
import { KEEP_ROWS_KEY, OLD_SNAPSHOT_KEY, SNAPSHOT_KEY, storageSnapshots, UNSENT_KEY, UNSENT_ROWS_KEY, WORKSPACE_KEY, workspaceKey, type Snapshot } from "./local.ts";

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

describe("positive, kept rows", () => {
  it("keeps whose rows stay while nobody is signed in, apart from who signed in last, and forgets it with null", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    expect(s.keptRows()).toBeNull();
    s.remember(SNAP);
    s.keepRows("u_1");
    s.forget();
    expect(s.keptRows()).toBe("u_1");
    expect(map.get(KEEP_ROWS_KEY)).toBe("u_1");
    s.keepRows(null);
    expect(s.keptRows()).toBeNull();
    expect(map.has(KEEP_ROWS_KEY)).toBe(false);
  });
});

describe("negative", () => {
  it("keeps no rows without storage, when storage throws, or for an empty id", () => {
    const none = storageSnapshots(undefined);
    none.keepRows("u_1");
    expect(none.keptRows()).toBeNull();
    const boom = () => {
      throw new Error("blocked");
    };
    const blocked = storageSnapshots({ getItem: boom, setItem: boom, removeItem: boom });
    expect(() => blocked.keepRows("u_1")).not.toThrow();
    expect(blocked.keptRows()).toBeNull();
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.keepRows("");
    expect(map.has(KEEP_ROWS_KEY)).toBe(false);
    map.set(KEEP_ROWS_KEY, "");
    expect(s.keptRows()).toBeNull();
  });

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
  it("keeps the latest person's rows when two sessions end in turn, and keeps ids with any characters", () => {
    const s = storageSnapshots(memory().storage);
    s.keepRows("u_1");
    s.keepRows("u:2/é 🧪");
    expect(s.keptRows()).toBe("u:2/é 🧪");
  });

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

describe("positive, rows not yet uploaded (M7 PR 6d)", () => {
  it("notes whose rows hold changes not yet uploaded, apart from who signed in last, and clears it with null", () => {
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    expect(s.rowsUnsent()).toBeNull();
    s.markRowsUnsent("u_1");
    s.forget();
    expect(s.rowsUnsent()).toBe("u_1");
    expect(map.get(UNSENT_ROWS_KEY)).toBe("u_1");
    s.markRowsUnsent(null);
    expect(s.rowsUnsent()).toBeNull();
    expect(map.has(UNSENT_ROWS_KEY)).toBe(false);
  });
});

describe("negative, rows not yet uploaded (M7 PR 6d)", () => {
  it("notes nobody without storage, when storage throws, or for an empty id", () => {
    const none = storageSnapshots(undefined);
    none.markRowsUnsent("u_1");
    expect(none.rowsUnsent()).toBeNull();
    const boom = () => {
      throw new Error("blocked");
    };
    const blocked = storageSnapshots({ getItem: boom, setItem: boom, removeItem: boom });
    expect(() => blocked.markRowsUnsent("u_1")).not.toThrow();
    expect(blocked.rowsUnsent()).toBeNull();
    const { map, storage } = memory();
    const s = storageSnapshots(storage);
    s.markRowsUnsent("");
    expect(map.has(UNSENT_ROWS_KEY)).toBe(false);
    map.set(UNSENT_ROWS_KEY, "");
    expect(s.rowsUnsent()).toBeNull();
  });
});

describe("edge cases, rows not yet uploaded (M7 PR 6d)", () => {
  it("writes only when the note changes, since it's told on every change to the rows", () => {
    const { storage } = memory();
    let writes = 0;
    const counted = { ...storage, setItem: (k: string, v: string) => (writes++, storage.setItem(k, v)), removeItem: (k: string) => (writes++, storage.removeItem(k)) };
    const s = storageSnapshots(counted);
    s.markRowsUnsent(null);
    s.markRowsUnsent("u_1");
    s.markRowsUnsent("u_1");
    s.markRowsUnsent("u_2");
    s.markRowsUnsent(null);
    s.markRowsUnsent(null);
    expect(writes).toBe(3);
    expect(UNSENT_ROWS_KEY.startsWith(UNSENT_KEY)).toBe(false);
  });
});
