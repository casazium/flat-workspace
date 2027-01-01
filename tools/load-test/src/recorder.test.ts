import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Crowd, lates } from "./crowd.ts";
import { nothing } from "./numbers.ts";
import { KIND_MS, LATELY_MS, Recorder } from "./recorder.ts";

let r: Recorder;
beforeEach(() => {
  vi.useFakeTimers();
  r = new Recorder();
});
afterEach(() => vi.useRealTimers());

describe("positive", () => {
  it("times what began and ended while measuring", async () => {
    r.start();
    const a = r.begin("open");
    vi.advanceTimersByTime(40);
    a.done();
    r.begin("cell").done(7);
    vi.advanceTimersByTime(1);
    expect(await r.stop(1_000)).toEqual({ ...nothing(), times: { open: [40], cell: [7] } });
  });
  it("waits for what was still going when measuring stopped, and counts it", async () => {
    r.start();
    const slow = r.begin("saved");
    vi.advanceTimersByTime(10);
    const stopped = r.stop(30_000);
    vi.advanceTimersByTime(9_000);
    slow.done();
    expect((await stopped).times).toEqual({ saved: [9_010] });
  });
  it("says how much was late or failed, also before measuring starts", () => {
    r.begin("cell").done(10);
    r.begin("cell").done(1_001);
    r.begin("open").fail("x");
    for (let i = 0; i < 7; i++) r.note("rows refused (429)", "a");
    expect(r.lately()).toEqual({ late: 3, of: 4, kinds: { cell: { late: 1, of: 2, failed: 0, slowest: 1_001 }, open: { late: 1, of: 1, failed: 1, slowest: 0 } }, trouble: { "rows refused (429)": 1 } });
    r.note("rows dropped", "b");
    r.note("rows dropped", "c");
    expect(r.lately()).toMatchObject({ late: 5, trouble: { "rows refused (429)": 1, "rows dropped": 2 } });
  });
  it("counts what is stuck as soon as it is over its limit, once", () => {
    const a = r.begin("saved");
    vi.advanceTimersByTime(1_000);
    expect(r.lately()).toEqual({ late: 0, of: 0, kinds: {}, trouble: {} });
    vi.advanceTimersByTime(1);
    const stuck = { late: 1, of: 1, kinds: { saved: { late: 1, of: 1, failed: 0, slowest: 1_001 } }, trouble: {} };
    expect(r.lately()).toEqual(stuck);
    a.done();
    expect(r.lately()).toEqual(stuck);
  });
});

describe("negative", () => {
  it("counts failures by kind, with why", async () => {
    r.start();
    r.begin("cell").fail("refused");
    r.begin("cell").fail("refused");
    r.note("rows dropped", "a");
    vi.advanceTimersByTime(1);
    expect(await r.stop()).toEqual({ ...nothing(), failed: { cell: 2 }, notes: { "cell: refused": 2, "rows dropped": 1 } });
  });
  it("fails what never ends, once, and doesn't wait longer than told", async () => {
    r.start();
    const hung = r.begin("start");
    vi.advanceTimersByTime(1);
    const stopped = r.stop(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    const said = await stopped;
    hung.done();
    expect(said).toMatchObject({ times: {}, failed: { start: 1 }, notes: { "start: never ended": 1 } });
  });
});

describe("edge cases", () => {
  it("counts a person's newest trouble only, and calls slow neither what failed nor what was on time", () => {
    r.note("rows refused (429)", "a");
    r.note("rows dropped", "a");
    const slow = r.begin("search");
    vi.advanceTimersByTime(400);
    slow.fail("x");
    r.begin("search").done(990);
    expect(r.lately()).toEqual({ late: 2, of: 3, kinds: { search: { late: 1, of: 2, failed: 1, slowest: 0 } }, trouble: { "rows dropped": 1 } });
  });
  it("lately forgets after ten seconds, and a kind after thirty, and leaves out what was given up", () => {
    r.begin("cell").fail("x");
    r.begin("cell").cancel();
    r.note("x", "a");
    const kinds = { cell: { late: 1, of: 1, failed: 1, slowest: 0 } };
    vi.advanceTimersByTime(LATELY_MS - 1);
    expect(r.lately()).toEqual({ late: 2, of: 2, kinds, trouble: { x: 1 } });
    vi.advanceTimersByTime(1);
    expect(r.lately()).toEqual({ late: 0, of: 0, kinds, trouble: { x: 1 } });
    vi.advanceTimersByTime(KIND_MS - LATELY_MS);
    expect(r.lately()).toEqual({ late: 0, of: 0, kinds: {}, trouble: {} });
  });
  it("leaves out what began before measuring, or after it stopped", async () => {
    const early = r.begin("open");
    r.note("early", "a");
    r.lag(500);
    vi.advanceTimersByTime(1);
    r.start();
    early.done();
    const going = r.begin("saved");
    vi.advanceTimersByTime(1);
    const stopped = r.stop(1_000);
    r.begin("open").done();
    r.begin("open").fail("x");
    r.note("late", "a");
    r.lag(500);
    going.cancel();
    expect(await stopped).toEqual(nothing());
  });
  it("ends an attempt once, and starts each time from nothing", async () => {
    r.start();
    const a = r.begin("open");
    a.fail("x");
    a.done();
    a.fail("x");
    vi.advanceTimersByTime(1);
    expect(await r.stop()).toMatchObject({ times: {}, failed: { open: 1 } });
    r.start();
    vi.advanceTimersByTime(1);
    expect(await r.stop()).toEqual(nothing());
  });
  it("counts a stall for as long as it lasted, not as one late timer", async () => {
    expect(lates(250)).toEqual([250, 150, 50]);
    expect([lates(0), lates(-3), lates(99)]).toEqual([[0], [0], [99]]);
    // One stall of 5 s in a minute of good ticks: one sample of 551 wouldn't show in the slowest hundredth.
    r.start();
    for (let i = 0; i < 550; i++) r.lag(1);
    for (const late of lates(5_000)) r.lag(late);
    vi.advanceTimersByTime(1);
    expect((await r.stop()).lagMs).toBeGreaterThan(4_000);
  });
  it("notices that its own thread stalled", async () => {
    vi.useRealTimers();
    const crowd = new Crowd({ site: "http://127.0.0.1:1", seed: 1 });
    crowd.recorder.start();
    const end = performance.now() + 400;
    while (performance.now() < end);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await crowd.recorder.stop()).lagMs).toBeGreaterThan(200);
    await crowd.stop();
  });
});
