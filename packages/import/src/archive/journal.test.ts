import { describe, expect, it } from "vitest";
import { journal, JOURNAL_KEY, type StorageLike } from "./journal.ts";

const memory = (): StorageLike & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

describe("positive", () => {
  it("names the file a check was on when the tab went down, and forgets it once a check finishes", () => {
    const storage = memory();
    const before = journal(storage);
    before.begin("a.md");
    before.begin("crash.md");
    // The tab reloads: a new page, the same session storage.
    const after = journal(storage);
    expect(after.interrupted()).toBe("crash.md");
    after.begin("b.md");
    after.end();
    expect(journal(storage).interrupted()).toBeNull();
    expect(storage.data.has(JOURNAL_KEY)).toBe(false);
  });
});

describe("negative", () => {
  it("never fails a check when storage refuses or is missing", () => {
    const refusing: StorageLike = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    for (const j of [journal(refusing), journal(null), journal(undefined)]) {
      expect(() => j.begin("a.md")).not.toThrow();
      expect(() => j.end()).not.toThrow();
      expect(j.interrupted()).toBeNull();
    }
  });
});

describe("edge cases", () => {
  it("keeps separate checks apart by key, and copes with odd paths and repeated ends", () => {
    const storage = memory();
    journal(storage, "one").begin("é/日本.md");
    expect(journal(storage, "one").interrupted()).toBe("é/日本.md");
    expect(journal(storage, "two").interrupted()).toBeNull();
    const j = journal(storage, "one");
    j.end();
    j.end();
    expect(j.interrupted()).toBeNull();
    j.begin("");
    expect(j.interrupted()).toBe("");
  });
});
