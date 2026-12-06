import { describe, expect, it } from "vitest";
import { parseParams } from "./params.ts";

describe("positive", () => {
  it("parses a sync run with defaults for storage and worker", () => {
    expect(parseParams("?mode=sync&token=abc&db=bench-1&queryRuns=20&writeId=db-a-r1")).toEqual({
      mode: "sync",
      token: "abc",
      db: "bench-1",
      vfs: "IDBBatchAtomicVFS",
      worker: true,
      queryRuns: 20,
      writeId: "db-a-r1",
    });
  });

  it("parses a reopen run and a spin run", () => {
    expect(parseParams("mode=reopen&db=d&vfs=OPFSCoopSyncVFS")).toEqual({ mode: "reopen", db: "d", vfs: "OPFSCoopSyncVFS", worker: true });
    expect(parseParams("mode=spin&iterations=30000000")).toEqual({ mode: "spin", iterations: 30_000_000 });
  });
});

describe("negative", () => {
  it.each([
    ["", "mode is required"],
    ["mode=fast", "mode must be"],
    ["mode=reopen", "db is required"],
    ["mode=reopen&db=a b", "db must be"],
    ["mode=reopen&db=d&vfs=OPFS", "vfs must be one of"],
    ["mode=reopen&db=d&worker=yes", "worker must be 0 or 1"],
    ["mode=reopen&db=d&vfs=OPFSCoopSyncVFS&worker=0", "OPFSCoopSyncVFS needs a worker"],
    ["mode=sync&db=d&queryRuns=1&writeId=r", "token is required"],
    ["mode=sync&token=t&db=d&queryRuns=1", "writeId is required"],
    ["mode=sync&token=t&db=d&queryRuns=1&writeId=a/b", "writeId must be"],
    ["mode=sync&token=t&db=d&queryRuns=0&writeId=r", "queryRuns must be a whole number from 1 to 1000"],
    ["mode=sync&token=t&db=d&queryRuns=2.5&writeId=r", "queryRuns must be"],
    ["mode=spin&iterations=-5", "iterations must be"],
  ])("refuses %j", (query, message) => {
    expect(() => parseParams(query)).toThrow(message);
  });
});

describe("edge cases", () => {
  it("accepts the limits and refuses just past them", () => {
    expect(parseParams(`mode=reopen&db=${"x".repeat(100)}`)).toMatchObject({ db: "x".repeat(100) });
    expect(() => parseParams(`mode=reopen&db=${"x".repeat(101)}`)).toThrow("db must be");
    expect(parseParams("mode=sync&token=t&db=d&queryRuns=1000&writeId=r")).toMatchObject({ queryRuns: 1000 });
    expect(() => parseParams("mode=sync&token=t&db=d&queryRuns=1001&writeId=r")).toThrow("queryRuns must be");
  });

  it("allows IndexedDB storage without a worker", () => {
    expect(parseParams("mode=reopen&db=d&worker=0")).toMatchObject({ vfs: "IDBBatchAtomicVFS", worker: false });
  });

  it("treats an empty value as missing, and ignores parameters it doesn't know", () => {
    expect(() => parseParams("mode=reopen&db=")).toThrow("db is required");
    expect(parseParams("mode=spin&iterations=1&extra=1")).toEqual({ mode: "spin", iterations: 1 });
  });
});
