import { describe, expect, it } from "vitest";
import type { Answer, Ask } from "./crowd.ts";
import { nothing } from "./numbers.ts";
import { sizesFrom, steps, table, type StepsOptions, type Thread } from "./steps.ts";
import type { Team } from "./teams.ts";

const teams = Array.from({ length: 10 }, (_, i) => ({ workspaceId: `w${i}`, people: [1, 2, 3, 4, 5] }) as unknown as Team);
const many = (ms: number) => Array.from({ length: 30 }, () => ms);

/** A thread whose people save in `savedMs(people)`, and of whom `here(people)` are there. */
function thread(savedMs: (people: number) => number, here = (people: number) => people): { thread: Thread; asked: Ask[] } {
  const asked: Ask[] = [];
  let people = 0;
  return {
    asked,
    thread: async (ask): Promise<Answer | null> => {
      asked.push(ask);
      if (ask.ask === "add") people += ask.teams.length * 5;
      return ask.ask === "stop" ? { measured: { ...nothing(), times: { saved: many(savedMs(people)) } }, here: here(people), errors: ["oops"] } : null;
    },
  };
}
const options = (threads: Thread[], sizes: number[], more: Partial<StepsOptions> = {}): StepsOptions => ({
  teams, sizes, threads, arriveMs: 1, settleMs: 1, measureMs: 1, wait: async () => {}, watch: () => async () => null, tell: () => {}, ...more,
});

describe("positive", () => {
  it("adds teams step by step, shared between threads, each only once", async () => {
    const [a, b] = [thread(() => 1), thread(() => 1)];
    const done = await steps(options([a.thread, b.thread], [3, 6]));
    expect(done.map((s) => [s.teams, s.people, s.here, s.verdict.result])).toEqual([[3, 15, 15, "fine"], [6, 30, 30, "fine"]]);
    const added = [a, b].flatMap((t) => t.asked.flatMap((x) => (x.ask === "add" ? x.teams.map((team) => team.workspaceId) : [])));
    expect(added.sort()).toEqual(["w0", "w1", "w2", "w3", "w4", "w5"]);
    expect(a.asked.map((x) => x.ask)).toEqual(["add", "start", "stop", "add", "start", "stop", "leave"]);
  });
  it("tells each step, and draws the table", async () => {
    const told: string[] = [];
    const done = await steps(options([thread(() => 7).thread], [2], { tell: (l) => told.push(l), watch: () => async () => ({ cores: 1.25, gb: 2, each: {} }) }));
    expect(told).toEqual(["2 teams, 10 people: fine, 1.3 processors, 2.0 GB"]);
    expect(table(done).split("\n").at(-1)).toBe("| 2 | 10 | fine | – | – | 7 (30) | – | – | – | – | 1.3 | 2.0 GB |");
  });
  it("reads growing sizes", () => expect(sizesFrom("1,5,10", 10)).toEqual([1, 5, 10]));
});

describe("negative", () => {
  it("stops after the first step that is too much", async () => {
    const t = thread((people) => people * 100);
    const done = await steps(options([t.thread], [1, 3, 5]));
    expect(done.map((s) => s.verdict.result)).toEqual(["fine", "too much"]);
    expect(t.asked.at(-1)).toEqual({ ask: "leave" });
  });
  it("is too much when people can't get in, however fast it is for the rest", async () => {
    const [step] = await steps(options([thread(() => 1, (people) => people * 0.8).thread], [2]));
    expect(step!.verdict).toEqual({ result: "too much", why: ["only 8 of 10 people have the app open"] });
  });
  it("shows failures in the table, also of something that never worked", async () => {
    const t: Thread = async (ask) => (ask.ask === "stop" ? { measured: { ...nothing(), times: { saved: many(3) }, failed: { saved: 1, cell: 4 } }, here: 5, errors: [] } : null);
    const done = await steps(options([t], [1]));
    expect(done[0]!.verdict.why).toEqual(["saved: 1 of 31 failed", "cell: 4 of 4 failed"].slice(1));
    expect(table(done)).toContain("| 3 (30, 1 failed) | – | – (0, 4 failed) |");
  });
  it("keeps what was measured before a thread broke, and lets the others leave", async () => {
    const good = thread(() => 1);
    let adds = 0;
    const bad: Thread = async (ask) => {
      if (ask.ask === "add" && ++adds === 2) throw new Error("gone");
      if (ask.ask === "leave") throw new Error("gone");
      return ask.ask === "stop" ? { measured: nothing(), here: 0, errors: [] } : null;
    };
    const kept: number[] = [];
    await expect(steps(options([good.thread, bad], [1, 3], { tell: (_, done) => kept.push(done.length) }))).rejects.toThrow("gone");
    expect(kept).toEqual([1]);
    expect(good.asked.at(-1)).toEqual({ ask: "leave" });
  });
  it("sends everyone away when something breaks", async () => {
    const t = thread(() => 1);
    await expect(steps(options([t.thread], [1], { wait: () => Promise.reject(new Error("broke")) }))).rejects.toThrow("broke");
    expect(t.asked.at(-1)).toEqual({ ask: "leave" });
  });
  it.each(["", "0", "3,3", "5,2", "1.5", "1,,2", "a"])("refuses %j as sizes", (text) => expect(() => sizesFrom(text, 10)).toThrow(RangeError));
  it("refuses more teams than there are", () => expect(() => sizesFrom("11", 10)).toThrow("there are 10 teams, not 11"));
});

describe("edge cases", () => {
  it("has nothing to share with a thread too many", async () => {
    const [a, b] = [thread(() => 1), thread(() => 1)];
    expect((await steps(options([a.thread, b.thread], [1])))[0]!.people).toBe(5);
    expect(b.asked[0]).toEqual({ ask: "add", teams: [], overMs: 1 });
  });
  it("lets a tenth be away, and no more", async () => {
    const at = async (away: number) => (await steps(options([thread(() => 1, (p) => p - away).thread], [4])))[0]!.verdict.result;
    expect([await at(2), await at(3)]).toEqual(["fine", "too much"]);
  });
  it("does no steps when asked for none, and draws an empty table", async () => {
    expect(await steps(options([thread(() => 1).thread], []))).toEqual([]);
    expect(table([]).split("\n")).toHaveLength(2);
  });
});
