import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board } from "./board.ts";
import { Recorder } from "./recorder.ts";

let recorder: Recorder;
let board: Board;
beforeEach(() => {
  vi.useFakeTimers();
  recorder = new Recorder();
  recorder.start();
  board = new Board(recorder, "cellSeen", 1_000);
});
afterEach(() => vi.useRealTimers());

describe("positive", () => {
  it("times each teammate, and is done once all have it", async () => {
    const at = performance.now();
    board.put("k", ["a", "b"], at);
    board.saw("k", "a", at + 30);
    expect(board.keys).toEqual(["k"]);
    board.saw("k", "b", at + 50);
    expect(board.keys).toEqual([]);
    expect((await recorder.stop()).times.cellSeen).toEqual([30, 50]);
  });
});

describe("negative", () => {
  it("counts everyone who never got it", async () => {
    board.put("k", ["a", "b", "c"]);
    board.saw("k", "a");
    vi.advanceTimersByTime(999);
    expect(board.keys).toEqual(["k"]);
    vi.advanceTimersByTime(1);
    expect(board.keys).toEqual([]);
    expect((await recorder.stop()).failed).toEqual({ cellSeen: 2 });
  });
  it("expects nothing of a refused change, nor of anyone it wasn't for", async () => {
    board.put("k", ["a"]);
    board.saw("k", "stranger");
    board.saw("other", "a");
    board.drop("k");
    board.drop("k");
    vi.advanceTimersByTime(5_000);
    expect(await recorder.stop()).toMatchObject({ times: {}, failed: {} });
  });
});

describe("edge cases", () => {
  it("expects nothing of someone who left, and waits for the others", async () => {
    board.put("one", ["a"]);
    board.put("two", ["a", "b"]);
    board.gone("a");
    expect(board.keys).toEqual(["two"]);
    vi.advanceTimersByTime(1_000);
    expect((await recorder.stop()).failed).toEqual({ cellSeen: 1 });
  });
  it("still counts what was already late when someone left", async () => {
    const at = performance.now();
    board.put("k", ["a", "b"], at);
    board.gone("a", at + 2_000);
    board.gone("b", at + 2_001);
    expect(await recorder.stop()).toMatchObject({ failed: { cellSeen: 1 }, notes: { "cellSeen: late, and they left": 1 } });
  });
  it("puts up nothing for nobody, and counts a second sighting once", async () => {
    board.put("k", []);
    expect(board.keys).toEqual([]);
    const at = performance.now();
    board.put("k", ["a", "b"], at);
    board.saw("k", "a", at + 1);
    board.saw("k", "a", at + 2);
    expect((await recorder.stop()).times.cellSeen).toEqual([1]);
  });
});
