import { describe, expect, it } from "vitest";
import { purgeCopies, SPARE_UNSENT_DAYS, storageSnapshots, sweepOthers, UNSENT_KEY } from "./local.ts";
import { memoryLocal } from "./testing.ts";

/** Unsent marks and the sweep of other people's page copies on sign-in (M2 PR 13d). */

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const copy = (user: string, page: string) => `fw1:${encodeURIComponent(user)}:s:${page}`;
function device(names: string[]) {
  const local = memoryLocal();
  for (const n of names) local.stored.set(n, new Uint8Array());
  return local;
}
const left = (local: ReturnType<typeof memoryLocal>) => [...local.stored.keys()].sort();

describe("positive", () => {
  it("deletes every other person's copy on sign-in and keeps the signed-in person's", async () => {
    const local = device([copy("u_1", "p_a"), copy("u_1", "p_b"), copy("u_2", "p_a"), copy("m_old", "p_c")]);
    expect((await sweepOthers(local, "u_1", NOW)).sort()).toEqual([copy("m_old", "p_c"), copy("u_2", "p_a")]);
    expect(left(local)).toEqual([copy("u_1", "p_a"), copy("u_1", "p_b")]);
  });

  it("spares another person's copy holding unsaved edits, and keeps its mark", async () => {
    const local = device([copy("u_2", "p_a"), copy("u_2", "p_b")]);
    local.markUnsent(copy("u_2", "p_a"), true, NOW - DAY);
    await sweepOthers(local, "u_1", NOW);
    expect(left(local)).toEqual([copy("u_2", "p_a")]);
    expect([...local.unsentCopies()]).toEqual([[copy("u_2", "p_a"), NOW - DAY]]);
  });

  it("keeps the first mark's time, and a cleared mark is gone", () => {
    const local = memoryLocal();
    local.markUnsent("fw1:a", true, 5);
    local.markUnsent("fw1:a", true, 9);
    expect(local.unsentCopies().get("fw1:a")).toBe(5);
    local.markUnsent("fw1:a", false);
    expect(local.unsentCopies().size).toBe(0);
  });

  it("deletes copies with their marks", async () => {
    const local = device([copy("u_1", "p_a"), copy("u_1", "p_b")]);
    local.markUnsent(copy("u_1", "p_a"), true, NOW);
    local.markUnsent(copy("u_1", "p_b"), true, NOW);
    expect(await purgeCopies(local, (n) => n.endsWith("p_a"))).toEqual([copy("u_1", "p_a")]);
    expect([...local.unsentCopies().keys()]).toEqual([copy("u_1", "p_b")]);
  });
});

describe("negative", () => {
  it("drops a mark older than the limit, and deletes its copy", async () => {
    const local = device([copy("u_2", "p_a")]);
    local.markUnsent(copy("u_2", "p_a"), true, NOW - SPARE_UNSENT_DAYS * DAY - 1);
    expect(await sweepOthers(local, "u_1", NOW)).toEqual([copy("u_2", "p_a")]);
    expect(local.unsentCopies().size).toBe(0);
  });

  it("treats a mark it can't read as no mark", async () => {
    const memory = new Map<string, string>([[UNSENT_KEY + copy("u_2", "p_a"), "yesterday"]]);
    const local = { ...device([copy("u_2", "p_a")]), ...storageSnapshots(mapStorage(memory)) };
    expect(local.unsentCopies().get(copy("u_2", "p_a"))).toBeNaN();
    expect(await sweepOthers(local, "u_1", NOW)).toEqual([copy("u_2", "p_a")]);
    expect(memory.size).toBe(0);
  });

  it("finds no marks without storage, or with storage that can't list its keys or throws", () => {
    expect(storageSnapshots(undefined).unsentCopies().size).toBe(0);
    const unlistable = new Map([[UNSENT_KEY + "fw1:x", "1"]]);
    expect(storageSnapshots({ getItem: (k) => unlistable.get(k) ?? null, setItem: () => {}, removeItem: () => {} }).unsentCopies().size).toBe(0);
    const throwing = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      key: () => {
        throw new Error("blocked");
      },
      length: 1,
    };
    expect(storageSnapshots(throwing).unsentCopies().size).toBe(0);
    expect(() => storageSnapshots(throwing).markUnsent("fw1:x", true)).not.toThrow();
  });

  it("deletes nothing of the signed-in person's, whatever their marks", async () => {
    const local = device([copy("u_1", "p_a"), copy("u_1", "p_b")]);
    local.markUnsent(copy("u_1", "p_a"), true, 0);
    expect(await sweepOthers(local, "u_1", NOW)).toEqual([]);
    expect(left(local)).toEqual([copy("u_1", "p_a"), copy("u_1", "p_b")]);
  });
});

describe("edge cases", () => {
  it("spares a copy marked exactly at the limit, not a millisecond past it, and one marked in the future", async () => {
    const at = copy("u_2", "at"),
      past = copy("u_3", "past"),
      future = copy("u_4", "future");
    const local = device([at, past, future]);
    local.markUnsent(at, true, NOW - SPARE_UNSENT_DAYS * DAY);
    local.markUnsent(past, true, NOW - SPARE_UNSENT_DAYS * DAY - 1);
    local.markUnsent(future, true, NOW + DAY);
    await sweepOthers(local, "u_1", NOW);
    expect(left(local)).toEqual([at, future].sort());
  });

  it("tells a person from one whose id starts the same, and reads encoded ids", async () => {
    const local = device([copy("u_1", "p"), copy("u_10", "p"), copy("u:1", "p"), copy("ü 1", "p")]);
    await sweepOthers(local, "ü 1", NOW);
    expect(left(local)).toEqual([copy("ü 1", "p")]);
  });

  it("deletes nothing on an empty device, and a second sweep finds nothing more", async () => {
    expect(await sweepOthers(memoryLocal(), "u_1", NOW)).toEqual([]);
    const local = device([copy("u_2", "p")]);
    expect(await sweepOthers(local, "u_1", NOW)).toEqual([copy("u_2", "p")]);
    expect(await sweepOthers(local, "u_1", NOW)).toEqual([]);
  });

  it("reads only its own marks among other keys in storage", () => {
    const memory = new Map([
      [UNSENT_KEY + "fw1:a", "1"],
      ["other:unsent:fw1:b", "2"],
      ["fw1:keep-rows", "u_1"],
    ]);
    expect([...storageSnapshots(mapStorage(memory)).unsentCopies()]).toEqual([["fw1:a", 1]]);
  });

  it("drops a mark whose copy is already gone once it is old, and keeps a recent one", async () => {
    const local = memoryLocal();
    local.markUnsent(copy("u_2", "old"), true, 0);
    local.markUnsent(copy("u_2", "new"), true, NOW);
    await sweepOthers(local, "u_1", NOW);
    expect([...local.unsentCopies().keys()]).toEqual([copy("u_2", "new")]);
  });
});

function mapStorage(memory: Map<string, string>) {
  return {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => void memory.set(k, v),
    removeItem: (k: string) => void memory.delete(k),
    key: (i: number) => [...memory.keys()][i] ?? null,
    get length() {
      return memory.size;
    },
  };
}
