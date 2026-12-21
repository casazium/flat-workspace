import { describe, expect, it } from "vitest";
import { finishDiscards, OLD_SNAPSHOT_KEY, SPARE_UNSENT_DAYS, sparedRows, SNAPSHOT_KEY, storageSnapshots, UNSENT_KEY, UNSENT_ROWS_KEY, WORKSPACE_KEY, workspaceKey, type Snapshot } from "./local.ts";
import { memoryLocal } from "./testing.ts";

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

/** Notes of whose rows hold changes not yet uploaded, and whose rows they spare (decision 0121). */
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

describe("positive, rows not yet uploaded", () => {
  it("notes each person apart, whoever signed in last, and clears one without the others", () => {
    const s = storageSnapshots(listable());
    expect(s.unsentRows().size).toBe(0);
    s.markRowsUnsent("u_1", true, NOW);
    s.markRowsUnsent("u_2", true, NOW + 5);
    s.forget();
    expect([...s.unsentRows()].sort()).toEqual([["u_1", NOW], ["u_2", NOW + 5]]);
    s.markRowsUnsent("u_1", false);
    expect([...s.unsentRows()]).toEqual([["u_2", NOW + 5]]);
  });

  it("spares everyone noted in the past 30 days, and drops an older note", () => {
    const s = storageSnapshots(listable());
    s.markRowsUnsent("u_2", true, NOW - DAY);
    s.markRowsUnsent("u_3", true, NOW - (SPARE_UNSENT_DAYS + 2) * DAY);
    expect([...sparedRows(s, "u_1", NOW)]).toEqual(["u_2"]);
    expect([...s.unsentRows().keys()]).toEqual(["u_2"]);
  });

  it("takes over what an earlier version noted, once, so an update loses nobody's changes", () => {
    const map = new Map<string, string>([["fw1:keep-rows", "u_ended"], ["fw1:unsent-rows", "u_last"]]);
    const s = storageSnapshots(listable(map));
    expect([...sparedRows(s, null)].sort()).toEqual(["u_ended", "u_last"]);
    expect(map.has("fw1:keep-rows") || map.has("fw1:unsent-rows")).toBe(false);
    s.markRowsUnsent("u_last", false);
    expect([...s.unsentRows().keys()]).toEqual(["u_ended"]);
  });
});

describe("negative, rows not yet uploaded", () => {
  it("notes nobody without storage, when storage throws, or for an empty id", () => {
    const none = storageSnapshots(undefined);
    none.markRowsUnsent("u_1", true);
    expect(none.unsentRows().size).toBe(0);
    const boom = () => {
      throw new Error("blocked");
    };
    const blocked = storageSnapshots({ getItem: boom, setItem: boom, removeItem: boom, key: boom, length: 1 });
    expect(() => blocked.markRowsUnsent("u_1", true)).not.toThrow();
    expect([...sparedRows(blocked, "u_1")]).toEqual([]);
    const map = new Map([["fw1:keep-rows", ""]]);
    const s = storageSnapshots(listable(map));
    s.markRowsUnsent("", true);
    expect(s.unsentRows().size).toBe(0);
    expect(map.size).toBe(0);
  });

  it("spares nobody for a note it can't read, by its time or its name", () => {
    const map = new Map([[`${UNSENT_ROWS_KEY}u_2`, "yesterday"], [`${UNSENT_ROWS_KEY}%E0%A4%A`, String(NOW)]]);
    const s = storageSnapshots(listable(map));
    expect(s.unsentRows().get("u_2")).toBeNaN();
    expect([...sparedRows(s, null, NOW)]).toEqual([]);
    expect(map.has(`${UNSENT_ROWS_KEY}u_2`)).toBe(false);
  });

  it("clears an earlier version's note with the person's own, so a sign-out isn't undone by it", () => {
    const s = storageSnapshots(listable(new Map([["fw1:unsent-rows", "u_1"]])));
    s.markRowsUnsent("u_1", false);
    expect(s.unsentRows().size).toBe(0);
  });
});

describe("edge cases, rows not yet uploaded", () => {
  it("counts a note for a day over the 30, as it may be a day behind the last change, and not a millisecond more; and keeps the old note of the person signing in", () => {
    const s = storageSnapshots(listable());
    const limit = NOW - (SPARE_UNSENT_DAYS + 1) * DAY;
    s.markRowsUnsent("at", true, limit);
    s.markRowsUnsent("past", true, limit - 1);
    s.markRowsUnsent("mine", true, limit - DAY);
    expect([...sparedRows(s, "mine", NOW)]).toEqual(["at"]);
    expect([...s.unsentRows().keys()].sort()).toEqual(["at", "mine"]);
  });

  it("writes at most once a day while changes wait, since it's told of every change, and moves the time on after that", () => {
    const map = new Map<string, string>();
    const storage = listable(map);
    let writes = 0;
    const s = storageSnapshots({ ...storage, key: storage.key, get length() { return map.size; }, setItem: (k, v) => (writes++, storage.setItem(k, v)), removeItem: (k) => (writes++, storage.removeItem(k)) });
    s.markRowsUnsent("u_1", false, NOW);
    s.markRowsUnsent("u_1", true, NOW);
    s.markRowsUnsent("u_1", true, NOW + DAY - 1);
    expect([writes, s.unsentRows().get("u_1")]).toEqual([1, NOW]);
    s.markRowsUnsent("u_1", true, NOW + DAY);
    expect([writes, s.unsentRows().get("u_1")]).toEqual([2, NOW + DAY]);
    // A clock put back: the note doesn't stay in the future.
    s.markRowsUnsent("u_1", true, NOW);
    expect(s.unsentRows().get("u_1")).toBe(NOW);
  });

  it("starts a note from the future again from now, so a clock once wrong can't keep someone's rows for years", () => {
    const s = storageSnapshots(listable());
    s.markRowsUnsent("u_1", true, NOW + 365 * DAY);
    expect([...sparedRows(s, null, NOW)]).toEqual(["u_1"]);
    expect(s.unsentRows().get("u_1")).toBe(NOW);
  });

  it("keeps ids with any characters, and isn't mistaken for a page copy's mark", () => {
    const s = storageSnapshots(listable());
    s.markRowsUnsent("u:2/é 🧪", true, NOW);
    expect([...s.unsentRows().keys()]).toEqual(["u:2/é 🧪"]);
    expect(s.unsentCopies().size).toBe(0);
    expect(UNSENT_ROWS_KEY.startsWith(UNSENT_KEY)).toBe(false);
  });
});

describe("positive, a sign-out cut short", () => {
  it("clears the device of whoever chose to leave, and of nobody else, once", async () => {
    const local = memoryLocal();
    for (const n of ["fw1:u_1:s:p_a", "fw1:u_2:s:p_b"]) local.stored.set(n, new Uint8Array()), local.markUnsent(n, true);
    for (const u of ["u_1", "u_2"]) local.markRowsUnsent(u, true);
    local.markDiscard("u_1", true);
    const removed: string[] = [];
    expect(await finishDiscards(local, async (u) => void removed.push(u))).toEqual(["u_1"]);
    expect(removed).toEqual(["u_1"]);
    expect([[...local.stored.keys()], [...local.unsentCopies().keys()], [...local.unsentRows().keys()]]).toEqual([["fw1:u_2:s:p_b"], ["fw1:u_2:s:p_b"], ["u_2"]]);
    expect(await finishDiscards(local, async (u) => void removed.push(u))).toEqual([]);
    expect(removed).toEqual(["u_1"]);
  });
});

describe("negative, a sign-out cut short", () => {
  it("clears nothing once the choice is taken back, and doesn't leave the note when deleting fails", async () => {
    const local = memoryLocal();
    local.markDiscard("u_1", true);
    local.markDiscard("u_1", false);
    expect(local.discards()).toEqual([]);
    local.markDiscard("ü 1", true);
    local.markRowsUnsent("ü 1", true);
    // Left behind, the note would delete what they do after signing in again.
    expect(await finishDiscards(local, async () => Promise.reject(new Error("blocked")))).toEqual(["ü 1"]);
    expect([local.discards(), local.unsentRows().size]).toEqual([[], 0]);
  });
});

/** Storage that can list its keys, as a browser's does. */
function listable(map = new Map<string, string>()) {
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}
