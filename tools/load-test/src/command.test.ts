import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newPool } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { read, run, siteOf, type World } from "./command.ts";
import type { Ask } from "./crowd.ts";
import { nothing } from "./numbers.ts";
import { workers } from "./threads.ts";
import type { Team } from "./teams.ts";
import { standIn } from "./testkit.ts";

const db = await testDatabase();
afterAll(() => db.drop());
const SITE = "https://staging.example.com";
function world(change: Partial<World> = {}): World & { said: string[]; told: string[] } {
  const said: string[] = [];
  const told: string[] = [];
  return {
    said, told,
    env: { PUBLIC_URL: SITE, AUTH_SECRET: "secret", NODE_ENV: "production" },
    pool: () => newPool(db.url, 1),
    say: (l) => said.push(l),
    tell: (l) => told.push(l),
    threads: () => ({ threads: [async (ask) => (ask.ask === "stop" ? { measured: nothing(), here: 5, errors: [], lately: { late: 0, of: 0, kinds: {}, trouble: {} } } : null)], end: async () => {} }),
    watch: () => () => async () => null,
    wait: async () => {},
    ...change,
  };
}
const workspaces = async () => Number((await db.pool.query("SELECT count(*) AS n FROM app.workspace")).rows[0].n);
const folder = mkdtempSync(join(tmpdir(), "load-test-"));
const file = join(folder, "teams.json");
writeFileSync(file, JSON.stringify([{ workspaceId: "w", people: [1, 2, 3, 4, 5], pages: [], rows: [] }]));

describe("positive", () => {
  it("makes teams, prints only them, and removes them", async () => {
    const w = world();
    expect(await run(["make", "--site", `${SITE}/`, "--teams", "1"], w)).toBe(0);
    const teams = JSON.parse(w.said.join("")) as Team[];
    expect([teams.length, teams[0]!.people.length, w.told]).toEqual([1, 5, []]);
    expect(teams[0]!.people[0]!.cookie).toMatch(/^__Secure-/);
    expect(await run(["remove", "--site", SITE], w)).toBe(0);
    expect(w.said.at(-1)).toBe("removed 1 workspaces and 5 accounts");
    expect(await workspaces()).toBe(0);
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_loadtest_empty', 'x')");
    await run(["remove", "--site", SITE], w);
    expect(w.said.at(-1)).toMatch(/^kept 1 workspaces/);
    await db.pool.query("DELETE FROM app.workspace");
  });
  it("runs the steps, shows the table, and keeps the numbers", async () => {
    const waited: number[] = [];
    const w = world({ env: {}, wait: async (ms) => void waited.push(ms) });
    const out = join(folder, "out.json");
    expect(await run(["run", "--site", SITE, "--teams-file", file, "--sizes", "1", "--arrive", "2", "--settle", "0", "--measure", "3", "--out", out], w)).toBe(0);
    expect(waited).toEqual([2_000, 3_000]);
    expect(w.said[0]).toContain("| Teams | People |");
    expect(JSON.parse(readFileSync(out, "utf8"))[0].people).toBe(5);
  });
  it("gives real threads their people, and ends them", async () => {
    const site = await standIn(null);
    const { threads, end } = workers(2, site.url);
    for (const thread of threads) expect(await thread({ ask: "add", teams: [], overMs: 1 })).toBeNull();
    const said = await threads[0]!({ ask: "stop" });
    expect(said).toEqual({ measured: nothing(), here: 0, errors: [], lately: { late: 0, of: 0, kinds: {}, trouble: {} } });
    expect(await threads[0]!({ ask: "leave" })).toBeNull();
    await end();
    await site.stop();
  });
});

describe("negative", () => {
  it("ends a careful run early with what it has, and says why", async () => {
    let ended = false;
    let looks = 0;
    const out = join(folder, "early.json");
    writeFileSync(out, "an older run");
    const thread = async (ask: Ask) => (ask.ask === "look" ? { measured: nothing(), here: 0, errors: [], lately: { late: ++looks > 1 ? 9 : 0, of: 9, kinds: {}, trouble: {} } } : null);
    const w = world({ threads: () => ({ threads: [thread], end: async () => void (ended = true) }) });
    expect(await run(["run", "--site", SITE, "--teams-file", file, "--sizes", "1", "--careful", "yes", "--out", out], w)).toBe(1);
    expect(w.told).toEqual(["stopped with 1 teams: 9 of the last 9 things were late or failed"]);
    expect(w.said).toEqual([]);
    expect(readFileSync(out, "utf8")).toBe("[]\n");
    expect(ended).toBe(true);
  });
  it("keeps the steps before the one a careful run stopped in", async () => {
    const two = join(folder, "two.json");
    writeFileSync(two, JSON.stringify(Array(2).fill({ people: [1, 2, 3, 4, 5] })));
    let adds = 0;
    const thread = async (ask: Ask) => {
      if (ask.ask === "add") adds++;
      return ask.ask === "look" || ask.ask === "stop" ? { measured: nothing(), here: 5, errors: [], lately: { late: adds > 1 ? 9 : 0, of: 9, kinds: {}, trouble: {} } } : null;
    };
    const w = world({ threads: () => ({ threads: [thread], end: async () => {} }) });
    expect(await run(["run", "--site", SITE, "--teams-file", two, "--sizes", "1,2", "--careful", "yes"], w)).toBe(1);
    expect(w.said[0]!.split("\n")).toHaveLength(3);
  });
  it.each([
    [[], /load-test make/],
    [["break"], /load-test make/],
    [["make", "--site", SITE], /--teams is needed/],
    [["make", "--site", SITE, "--teams", "0"], /whole number/],
    [["make", "--site", SITE, "--teams", "5000"], /1 to 2000/],
    [["make", "--site", "https://other.example.com", "--teams", "1"], /isn't https:\/\/other/],
    [["remove", "--site", "https://other.example.com"], /isn't https:\/\/other/],
    [["remove"], /--site is needed/],
    [["remove", "--site"], /needs a value/],
    [["remove", "--site", SITE, "--site", SITE], /twice/],
    [["remove", "--teams", "1"], /isn't one of/],
    [["remove", "site", SITE], /isn't one of/],
    [["run", "--site", SITE, "--teams-file", file, "--sizes", "2"], /there are 1 teams/],
    [["run", "--site", SITE, "--teams-file", file, "--sizes", "1", "--measure", "long"], /number of seconds/],
    [["run", "--site", SITE, "--teams-file", file, "--sizes", "1", "--threads", "0"], /whole number/],
    [["run", "--site", SITE, "--teams-file", file, "--sizes", "1", "--careful", "maybe"], /yes or no/],
  ] as Array<[string[], RegExp]>)("refuses %j, touching nothing", async (args, why) => {
    const w = world();
    expect(await run(args, w)).toBe(2);
    expect(w.told.join("\n")).toMatch(why);
    expect(w.said).toEqual([]);
    expect(await workspaces()).toBe(0);
  });
  it("won't make teams where there's no address or secret", async () => {
    for (const env of [{ AUTH_SECRET: "s" }, { PUBLIC_URL: SITE }, { PUBLIC_URL: SITE, AUTH_SECRET: "" }]) expect(await run(["make", "--site", SITE, "--teams", "1"], world({ env }))).toBe(2);
  });
  it("lets an error of its own out, and still ends the threads", async () => {
    let ended = false;
    const w = world({ threads: () => ({ threads: [() => Promise.reject(new Error("broke"))], end: async () => void (ended = true) }) });
    await expect(run(["run", "--site", SITE, "--teams-file", file, "--sizes", "1"], w)).rejects.toThrow("broke");
    expect(ended).toBe(true);
  });
  it("says when a thread stopped or broke", async () => {
    const stops = workers(1, SITE, new URL("data:text/javascript,process.exit(3)"));
    await expect(stops.threads[0]!({ ask: "start" })).rejects.toThrow(/stopped with 3/);
    const breaks = workers(1, SITE, new URL("data:text/javascript,throw new Error('bad')"));
    await expect(breaks.threads[0]!({ ask: "start" })).rejects.toThrow("bad");
    // And again, now that it's gone: an ask must never wait for a thread that can't answer.
    await expect(stops.threads[0]!({ ask: "leave" })).rejects.toThrow(/stopped with 3/);
    await expect(breaks.threads[0]!({ ask: "leave" })).rejects.toThrow("bad");
    await Promise.all([stops.end(), breaks.end()]);
  });
});

describe("edge cases", () => {
  it("takes an address with a path or a slash for its site, and refuses what isn't one", () => {
    expect([siteOf(`${SITE}/p/x?y`), siteOf("http://localhost:80")]).toEqual([SITE, "http://localhost"]);
    for (const bad of ["staging.example.com", "", "ftp://a.example"]) expect(() => siteOf(bad)).toThrow(/--site/);
  });
  it("reads settings in any order", () => {
    expect([...read(["make", "--teams", "2", "--site", SITE]).given]).toEqual([["teams", "2"], ["site", SITE]]);
  });
});
