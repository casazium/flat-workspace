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
  it("times each teammate, and is done once all have it", () => {
    board.put("k", ["a", "b"], 100);
    board.saw("k", "a", 130);
    expect(board.keys).toEqual(["k"]);
    board.saw("k", "b", 150);
    expect(board.keys).toEqual([]);
    expect(recorder.stop().times.cellSeen).toEqual([30, 50]);
  });
});

describe("negative", () => {
  it("counts everyone who never got it", () => {
    board.put("k", ["a", "b", "c"]);
    board.saw("k", "a");
    vi.advanceTimersByTime(999);
    expect(board.keys).toEqual(["k"]);
    vi.advanceTimersByTime(1);
    expect(board.keys).toEqual([]);
    expect(recorder.stop().failed).toEqual({ "cellSeen never arrived": 2 });
  });
  it("expects nothing of a refused change, nor of anyone it wasn't for", () => {
    board.put("k", ["a"]);
    board.saw("k", "stranger");
    board.saw("other", "a");
    board.drop("k");
    board.drop("k");
    vi.advanceTimersByTime(5_000);
    expect(recorder.stop()).toMatchObject({ times: {}, failed: {} });
  });
});

describe("edge cases", () => {
  it("expects nothing of someone who left, and waits for the others", () => {
    board.put("one", ["a"]);
    board.put("two", ["a", "b"]);
    board.gone("a");
    expect(board.keys).toEqual(["two"]);
    vi.advanceTimersByTime(1_000);
    expect(recorder.stop().failed).toEqual({ "cellSeen never arrived": 1 });
  });
  it("puts up nothing for nobody, and counts a second sighting once", () => {
    board.put("k", []);
    expect(board.keys).toEqual([]);
    board.put("k", ["a", "b"], 0);
    board.saw("k", "a", 1);
    board.saw("k", "a", 2);
    expect(recorder.stop().times.cellSeen).toEqual([1]);
  });
  it("records only while measuring, and starts each time from nothing", () => {
    recorder.fail("x");
    recorder.lag(5);
    expect(recorder.stop()).toEqual({ times: {}, failed: { x: 1 }, lagMs: [5] });
    recorder.fail("x");
    recorder.time("open", 1);
    recorder.lag(1);
    recorder.start();
    expect(recorder.stop()).toEqual({ times: {}, failed: {}, lagMs: [] });
  });
});
