import { describe, expect, it } from "vitest";
import { gbOf, readStats, usageOf, watcher } from "./usage.ts";

const said = (...list: Array<[string, string, string]>) => list.map(([Name, CPUPerc, MemUsage]) => JSON.stringify({ Name, CPUPerc, MemUsage })).join("\n");

describe("positive", () => {
  it("reads the containers it was asked about", () => {
    expect(readStats(said(["lt-a", "150.00%", "512MiB / 7.7GiB"], ["other", "99%", "1GiB / 7.7GiB"]), "lt-")).toEqual({ a: { cores: 1.5, gb: 0.5 } });
  });
  it("averages the processors, and takes the most memory used at one moment", () => {
    const usage = usageOf([{ a: { cores: 1, gb: 1 }, b: { cores: 1, gb: 3 } }, { a: { cores: 2, gb: 2 }, b: { cores: 1, gb: 1 } }]);
    expect(usage).toEqual({ cores: 2.5, gb: 4, each: { a: { cores: 1.5, gb: 2 }, b: { cores: 1, gb: 3 } } });
  });
  it("asks until it's told to stop", async () => {
    let asked = 0;
    const stop = watcher(async () => (asked++, await new Promise((r) => setTimeout(r, 2)), said(["lt-a", "10%", "1GiB / 2GiB"])), "lt-")();
    await new Promise((r) => setTimeout(r, 30));
    expect((await stop())?.each["a"]!.cores).toBeCloseTo(0.1);
    const then = asked;
    expect(then).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(asked).toBe(then);
  });
});

describe("negative", () => {
  it.each(["", "lots", "5 parsecs"])("refuses %j as an amount of memory", (text) => expect(() => gbOf(text)).toThrow(RangeError));
  it("knows nothing when docker can't be asked, and doesn't fail the run", async () => {
    expect(await watcher(() => Promise.reject(new Error("no docker")), "lt-")()()).toBeNull();
  });
});

describe("edge cases", () => {
  it("knows nothing from no answers, or answers about others", () => {
    expect(usageOf([])).toBeNull();
    expect(usageOf([readStats(said(["other", "1%", "1B / 1GiB"]), "lt-")])).toBeNull();
    expect(readStats("\n \n", "lt-")).toEqual({});
  });
  it("counts a container that came late or went as nothing while it wasn't there", () => {
    expect(usageOf([{ a: { cores: 1, gb: 1 } }, { b: { cores: 1, gb: 2 } }])).toEqual({ cores: 1, gb: 2, each: { a: { cores: 0.5, gb: 1 }, b: { cores: 0.5, gb: 2 } } });
  });
  it.each([["0B", 0], ["1GiB", 1], ["1024KiB", 1 / 1024], ["1.073741824GB / 8GB", 1]])("reads %s", (text, gb) => expect(gbOf(text)).toBeCloseTo(gb));
});
