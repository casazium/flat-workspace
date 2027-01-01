import { describe, expect, it, vi } from "vitest";
import type { Answer, Ask } from "./crowd.ts";
import { LIMITS, nothing } from "./numbers.ts";
import { CAREFUL_WAIT_MS, LEAVE_MS, LOOK_MS, sizesFrom, steps, Stopped, table, type StepsOptions, type Thread } from "./steps.ts";
import type { Team } from "./teams.ts";

const teams = Array.from({ length: 10 }, (_, i) => ({ workspaceId: `w${i}`, people: [1, 2, 3, 4, 5] }) as unknown as Team);
const many = (ms: number) => Array.from({ length: 30 }, () => ms);

const QUIET = { late: 0, of: 0, kinds: {}, trouble: {} };

/** A thread whose people save in `savedMs(people)`, and of whom `here(people)` are there. */
function thread(savedMs: (people: number) => number, here = (people: number) => people): { thread: Thread; asked: Ask[] } {
  const asked: Ask[] = [];
  let people = 0;
  return {
    asked,
    thread: async (ask): Promise<Answer | null> => {
      asked.push(ask);
      if (ask.ask === "add") people += ask.teams.length * 5;
      return ask.ask === "stop" ? { measured: { ...nothing(), times: { saved: many(savedMs(people)) } }, here: here(people), errors: ["oops"], lately: QUIET } : null;
    },
  };
}
const options = (threads: Thread[], sizes: number[], more: Partial<StepsOptions> = {}): StepsOptions => ({
  teams, sizes, threads, arriveMs: 1, settleMs: 1, measureMs: 1, careful: false, wait: async () => {}, watch: () => async () => null, tell: () => {}, ...more,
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

/** A thread that says, look after look, how much was late; the last one stays. */
function looking(...says: Array<[late: number, of: number]>): { thread: Thread; asked: string[] } {
  const asked: string[] = [];
  const { thread: rest } = thread(() => 1);
  return {
    asked,
    thread: async (ask) => {
      asked.push(ask.ask);
      if (ask.ask !== "look") return rest(ask);
      const [late, of] = says.length > 1 ? says.shift()! : says[0]!;
      return { measured: nothing(), here: 0, errors: late > 0 ? ["took over 30000 ms"] : [], lately: { late, of, kinds: {}, trouble: {} } };
    },
  };
}

describe("negative", () => {
  it("a careful run sends everyone away while people are still arriving, if it slows down", async () => {
    const t = looking([0, 20], [6, 30]);
    const waited: number[] = [];
    const run = steps(options([t.thread], [2, 4], { careful: true, arriveMs: 60_000, wait: async (ms) => void waited.push(ms) }));
    await expect(run).rejects.toThrow(new Stopped("stopped with 2 teams: 6 of the last 30 things were late or failed (took over 30000 ms)"));
    expect(waited).toEqual([LOOK_MS, LOOK_MS]);
    expect(t.asked).toEqual(["add", "look", "look", "leave"]);
  });
  it("a careful run stops when one kind of thing goes wrong, however well the rest goes", async () => {
    const says = (late: number, of: number): Thread => async (ask) =>
      ask.ask === "look" || ask.ask === "stop" ? { measured: nothing(), here: 5, errors: [], lately: { late, of: 500, kinds: { cellSeen: { late: 0, of: 480, failed: 0, slowest: 0 }, open: { late, of, failed: late, slowest: 0 } }, trouble: {} } } : null;
    await expect(steps(options([says(2, 6), says(2, 6)], [1], { careful: true }))).rejects.toThrow(new Stopped("stopped with 1 teams: open: 4 of the last 12 were late or failed. In the last 30 seconds: open 4 of 12 (4 failed)"));
    expect(await steps(options([says(1, 1), says(1, 1)], [1], { careful: true }))).toHaveLength(1);
    expect(await steps(options([says(3, 12)], [1], { careful: true }))).toHaveLength(1);
  });
  it("says everything that was late, from every thread, and how many people lost the rows", async () => {
    const says = (longest: number, trouble: Record<string, number>): Thread => async (ask) =>
      ask.ask === "look" ? { measured: nothing(), here: 5, errors: [], lately: { late: 4, of: 10, kinds: { cell: { late: 0, of: 3, failed: 0, slowest: 0 }, cellSeen: { late: 3, of: 6, failed: 1, slowest: longest }, search: { late: 1, of: 1, failed: 0, slowest: 1_500 } }, trouble } } : null;
    const threads = [says(2_400, { "rows dropped": 1 }), says(3_100, { "rows dropped": 1, "rows refused (429)": 1 })];
    await expect(steps(options(threads, [2], { careful: true }))).rejects.toThrow(
      new Stopped("stopped with 2 teams: 8 of the last 20 things were late or failed. In the last 30 seconds: cellSeen 6 of 12 (2 failed), the slowest 3100 ms; search 2 of 2, the slowest 1500 ms; 2 people: rows dropped; 1 person: rows refused (429)"),
    );
  });
  it("stops watching the server when it stops early, or the program would never end", async () => {
    let watching = 0;
    const watch = () => (watching++, async () => (watching--, null));
    await expect(steps(options([looking([0, 9], [9, 9]).thread], [1], { careful: true, watch }))).rejects.toThrow(Stopped);
    expect(watching).toBe(0);
  });
  it("doesn't wait for a thread that won't leave", async () => {
    vi.useFakeTimers();
    try {
      const good = thread(() => 1).thread;
      const run = steps(options([(ask) => (ask.ask === "leave" ? new Promise(() => {}) : good(ask))], [1]));
      await vi.advanceTimersByTimeAsync(LEAVE_MS);
      expect(await run).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a careful run waits only briefly at a step's end, when nobody looks", async () => {
    for (const careful of [true, false]) {
      const t = thread(() => 1);
      await steps(options([t.thread], [1], { careful }));
      expect(t.asked.find((a) => a.ask === "stop")).toEqual(careful ? { ask: "stop", waitMs: CAREFUL_WAIT_MS } : { ask: "stop" });
    }
    for (const limit of Object.values(LIMITS)) expect(limit).toBeLessThanOrEqual(CAREFUL_WAIT_MS);
  });
  it("a careful run adds up what its threads say, and stops while measuring too", async () => {
    const [a, b] = [looking([0, 9], [3, 9]), looking([0, 9], [2, 9])];
    await expect(steps(options([a.thread, b.thread], [2], { careful: true }))).rejects.toThrow("5 of the last 18");
    expect(a.asked).toEqual(["add", "look", "start", "look", "leave"]);
  });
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
    const t: Thread = async (ask) => (ask.ask === "stop" ? { measured: { ...nothing(), times: { saved: many(3) }, failed: { saved: 1, cell: 4 } }, here: 5, errors: [], lately: QUIET } : null);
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
      return ask.ask === "stop" ? { measured: nothing(), here: 0, errors: [], lately: QUIET } : null;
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
  it("a careful run puts up with a tenth being late, or with four things", async () => {
    for (const says of [[4, 4], [5, 50], [0, 0]] as Array<[number, number]>) expect(await steps(options([looking(says).thread], [1], { careful: true }))).toHaveLength(1);
    await expect(steps(options([looking([5, 49]).thread], [1], { careful: true }))).rejects.toThrow(Stopped);
  });
  it("waits as long as told, looking or not, and looks only when careful", async () => {
    for (const careful of [true, false]) {
      let waited = 0;
      const t = looking([0, 1]);
      await steps(options([t.thread], [1], { careful, arriveMs: 5_000, settleMs: 0, measureMs: 3_000, wait: async (ms) => void (waited += ms) }));
      expect([waited, t.asked.filter((x) => x === "look").length]).toEqual([8_000, careful ? 5 : 0]);
    }
  });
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
