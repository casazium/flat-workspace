import { testDatabase } from "@workspace/db/testing";
import { memberAccess } from "@workspace/sync/access";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerer, Crowd, merge } from "./crowd.ts";
import { randomFrom } from "./numbers.ts";
import { choose, Person, Room, textsIn, within, WORK, type PersonOptions } from "./person.ts";
import { Recorder } from "./recorder.ts";
import { makeTeams, removeTeams, type Team } from "./teams.ts";
import { standIn, until, type Site } from "./testkit.ts";

/** People against a real page service and database; the API and row sync are a stand-in (testkit.ts). */
const db = await testDatabase();
const { pool } = db;
let pages: PageServer;
let site: Site;
let team: Team;
let recorder: Recorder;
let room: Room;
let people: Person[] = [];
beforeEach(async () => {
  pages = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool) });
  team = (await makeTeams({ pool, secret: "s", secure: false, teams: 1, size: { people: 3, pages: 2, blocks: 3, rows: 2 } }))[0]!;
  site = await standIn(pages.url, team);
  recorder = new Recorder();
  recorder.start();
  room = new Room(team, recorder, 300);
});
afterEach(async () => {
  for (const p of people) await p.stop();
  people = [];
  await site.stop();
  await pages.stop();
  await removeTeams(pool);
});
afterAll(() => db.drop());
function person(n: number, options: Partial<PersonOptions> = {}): Person {
  const p = new Person({ site: site.url, account: team.people[n]!, room, recorder, random: randomFrom(n), keyMs: 1, restMs: [1, 5], giveUpMs: 5_000, ...options });
  people.push(p);
  return p;
}
const words = (p: Person) => textsIn(p.page!.handle.doc).map(String).join("|");

describe("positive", () => {
  it("opens the app as the app does, and is there", async () => {
    const p = person(0);
    await p.start();
    expect(p.isHere).toBe(true);
    expect(new Set(site.requests.map((r) => `${r.method} ${r.path}`))).toEqual(new Set(["GET /", "GET /api/account", "POST /api/powersync/token", "POST /powersync/sync/stream", "GET /api/ai", "POST /api/session/token"]));
    expect(site.requests.every((r) => r.path.startsWith("/powersync") || r.headers.cookie === team.people[0]!.cookie)).toBe(true);
    expect((await recorder.stop()).times.start).toHaveLength(1);
  });
  it("types words that are saved and reach a teammate on the page", async () => {
    const [a, b, elsewhere] = [person(0), person(1), person(2)];
    for (const p of [a, b, elsewhere]) await p.start();
    await a.openPage(team.pages[0]!);
    await b.openPage(team.pages[0]!);
    await elsewhere.openPage(team.pages[1]!);
    const before = words(a);
    await a.type();
    await until(() => room.typing.keys.length === 0, "the teammate to have it");
    expect(words(a).length - before.length).toBeGreaterThanOrEqual(20);
    expect(words(b)).toBe(words(a));
    const { times, failed } = await recorder.stop();
    expect([times.saved?.length, times.typed?.length, failed]).toEqual([1, 1, {}]);
    const fresh = person(2);
    await elsewhere.stop();
    await fresh.start();
    await fresh.openPage(team.pages[0]!);
    expect(words(fresh)).toBe(words(a));
  });
  it("changes a cell as the app sends it, and teammates get it", async () => {
    const [a, b] = [person(0), person(1)];
    await a.start();
    await b.start();
    await a.cell();
    await until(() => room.cells.keys.length === 0, "the teammate to have it");
    const sent = site.requests.find((r) => r.path === "/api/sync/upload")!;
    const op = JSON.parse(sent.body).ops[0];
    expect(sent.headers["x-changes-by"]).toBe(a.id);
    expect(JSON.parse(op.metadata).props).toEqual([team.numberId]);
    expect(Object.keys(JSON.parse(op.data.cells))).toHaveLength(2);
    expect(site.requests.at(-1)).toMatchObject({ path: "/powersync/write-checkpoint2.json", headers: { authorization: `Token rows-${a.id}` } });
    expect(await recorder.stop()).toMatchObject({ times: { cell: [expect.any(Number)], cellSeen: [expect.any(Number)] }, failed: {} });
  });
  it("searches, opens another page, and opens the app again", async () => {
    const p = person(0);
    await p.start();
    for (const act of ["search", "open", "reload", "type", "cell"] as const) await p.act(act);
    const { times, failed } = await recorder.stop();
    expect([times.search?.length, times.open?.length, times.start?.length, times.saved?.length, times.cell?.length, failed]).toEqual([1, 1, 2, 1, 1, {}]);
  });
  it("a crowd arrives, works, says what it saw, and leaves", async () => {
    const crowd = new Crowd({ site: site.url, seed: 1, restMs: [1, 10], keyMs: 0, giveUpMs: 5_000 });
    const ask = answerer(crowd);
    expect(await ask({ ask: "start" })).toBeNull();
    await ask({ ask: "add", teams: [team], overMs: 20 });
    await until(() => crowd.here === 3, "all three");
    await until(() => room !== null && site.requests.filter((r) => r.path === "/api/sync/upload").length > 3, "some work");
    expect((await ask({ ask: "look" }))!.lately.of).toBeGreaterThan(3);
    const said = (await ask({ ask: "stop" }))!;
    expect(said.measured.times.cell!.length).toBeGreaterThan(0);
    expect(said.errors).toEqual([]);
    await ask({ ask: "leave" });
    expect(crowd.here).toBe(0);
    await until(() => site.streams.size === 0, "every stream to close");
    expect(merge([said, said]).here).toBe(said.here * 2);
  });
});

describe("negative", () => {
  it("counts an app that doesn't open, and opens it again", async () => {
    site.broken.set("/api/account", 503);
    const stop = new AbortController();
    const p = person(0);
    const life = p.live(stop.signal);
    await until(() => p.lastError !== null, "the failure");
    expect(p.lastError).toBe("/api/account answered 503");
    site.broken.clear();
    await until(() => p.isHere, "the app open");
    stop.abort();
    await life;
    expect((await recorder.stop()).failed.start).toBeGreaterThan(0);
  });
  it("a crowd on a server that refuses work says so within seconds", async () => {
    const crowd = new Crowd({ site: site.url, seed: 1, restMs: [1, 10], keyMs: 0, giveUpMs: 5_000 });
    crowd.add([team], 0);
    await until(() => crowd.here === 3, "all three");
    for (const path of ["/api/sync/upload", "/api/search"]) site.broken.set(path, 503);
    await until(() => crowd.recorder.lately().late >= 5, "the trouble to show", 4_000);
    await crowd.stop();
  });
  it("leaves a server that hangs at once, and asks it for nothing more", async () => {
    // What is asked, not what arrives: a request sent just before they leave can reach the server just after.
    let asked = 0;
    const fetcher: typeof fetch = (url, init) => {
      if (init?.signal?.aborted !== true) asked++;
      return fetch(url, init);
    };
    const crowd = new Crowd({ site: site.url, seed: 1, restMs: [1, 10], keyMs: 0, giveUpMs: 30_000, fetcher });
    crowd.add([team], 0);
    await until(() => crowd.here === 3, "all three");
    for (const path of ["/", "/api/account", "/api/sync/upload", "/api/search", "/api/session/token", "/api/powersync/token"]) site.hung.add(path);
    const before = site.requests.length;
    await until(() => site.requests.slice(before).filter((r) => site.hung.has(r.path)).length >= 2, "people waiting on it");
    const then = asked;
    expect(then).toBeGreaterThan(0);
    const began = performance.now();
    await crowd.stop();
    expect(performance.now() - began).toBeLessThan(1_000);
    site.hung.clear();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(asked).toBe(then);
  });
  it("gives up opening the app halfway when it's told to leave", async () => {
    const leaving = new AbortController();
    site.hung.add("/api/account");
    const p = person(0, { leaving: leaving.signal });
    const life = p.live(leaving.signal);
    await until(() => site.requests.some((r) => r.path === "/api/account"), "the request");
    leaving.abort();
    await life;
    expect(site.requests.map((r) => r.path)).toEqual(["/", "/api/account"]);
    expect((await recorder.stop()).failed).toEqual({});
  });
  it("counts rows that never come, without being there", async () => {
    site.broken.set("/powersync/sync/stream", 429);
    const p = person(0, { giveUpMs: 150 });
    await expect(p.start()).rejects.toThrow(/took over 150 ms/);
    expect(p.isHere).toBe(false);
    expect((await recorder.stop()).failed).toEqual({ start: 1 });
  });
  it("fails on a refused change, and expects nobody to get it", async () => {
    const [a, b] = [person(0), person(1)];
    await a.start();
    await b.start();
    site.uploadStatus = "rejected:invalid";
    await expect(a.cell()).rejects.toThrow(/rejected:invalid/);
    expect(room.cells.keys).toEqual([]);
    expect(await recorder.stop()).toMatchObject({ times: { start: expect.anything() }, failed: { cell: 1 }, notes: { "cell: the change was rejected:invalid: undefined": 1 } });
  });
  it("counts a change that never reaches a teammate", async () => {
    const [a, b] = [person(0), person(1)];
    await a.start();
    await b.start();
    site.silent = true;
    await a.cell();
    await until(() => room.cells.keys.length === 0, "the wait to end");
    expect((await recorder.stop()).failed).toEqual({ cellSeen: 1 });
  });
  it("fails a change whose place PowerSync doesn't give", async () => {
    const p = person(0);
    await p.start();
    site.broken.set("/powersync/write-checkpoint2.json", 500);
    await expect(p.cell()).rejects.toThrow("/powersync/write-checkpoint2.json answered 500");
    expect((await recorder.stop()).failed).toEqual({ cell: 1 });
  });
  it("counts words that are saved but never reach a teammate, and expects none of them when they aren't saved", async () => {
    const [a, b] = [person(0), person(1)];
    await a.start();
    await b.start();
    await a.openPage(team.pages[0]!);
    await b.openPage(team.pages[0]!);
    // The teammate's device stops taking changes in, though it still says the page is open.
    b.page!.handle.doc.destroy();
    await a.type();
    await until(() => room.typing.keys.length === 0, "the wait to end");
    expect(await recorder.stop()).toMatchObject({ failed: { typed: 1 }, notes: { "typed: never arrived": 1 } });
  });
  it("fails to open a page that isn't theirs, and to type without one", async () => {
    const other = (await makeTeams({ pool, secret: "s", secure: false, teams: 1, size: { people: 1, pages: 1, blocks: 1, rows: 1 } }))[0]!;
    const p = person(0);
    await expect(p.type()).rejects.toThrow(/no page/);
    await p.start();
    await expect(p.openPage(other.pages[0]!)).rejects.toThrow(/the page is/);
  });
  it("fails on an answer to a search that has no results in it", async () => {
    const p = person(0, { fetcher: async () => new Response("{}") });
    await expect(p.search()).rejects.toThrow(/no results/);
  });
});

describe("edge cases", () => {
  it("chooses each kind of work as often as it should", () => {
    const counts: Record<string, number> = {};
    const total = Object.values(WORK).reduce((a, b) => a + b);
    for (let i = 0; i < total; i++) counts[choose(i / total)] = (counts[choose(i / total)] ?? 0) + 1;
    expect(counts).toEqual(WORK);
    expect(choose(1)).toBe("reload");
  });
  it("stops in the middle of typing, and before arriving", async () => {
    const stop = new AbortController();
    const p = person(0, { keyMs: 60_000 });
    await p.start();
    const typing = p.type(stop.signal);
    stop.abort();
    await typing;
    const late = person(1).live(stop.signal, 60_000);
    await late;
    expect(people[1]!.isHere).toBe(false);
  });
  it("two people changing the same row at once both get seen", async () => {
    const all = [person(0), person(1), person(2)];
    for (const p of all) await p.start();
    team.rows.splice(1);
    await Promise.all([all[0]!.cell(), all[1]!.cell()]);
    await until(() => room.cells.keys.length === 0, "everyone to have both");
    expect(await recorder.stop()).toMatchObject({ times: { cellSeen: Array(4).fill(expect.any(Number)) }, failed: {} });
  });
  it("doesn't count what people were in the middle of when everyone leaves", async () => {
    const leaving = new AbortController();
    site.broken.set("/api/search", 500);
    const p = person(0, { leaving: leaving.signal });
    leaving.abort();
    await expect(p.search()).rejects.toThrow();
    expect((await recorder.stop()).failed).toEqual({});
  });
  it("stops twice, and before it started", async () => {
    const p = person(0);
    await p.stop();
    await p.start();
    await p.stop();
    await p.stop();
    expect([p.page, p.isHere]).toEqual([null, false]);
  });
  it("gives back what came in time, and its own error", async () => {
    expect(await within(Promise.resolve(1), 10)).toBe(1);
    await expect(within(Promise.reject(new Error("mine")), 10)).rejects.toThrow("mine");
    await expect(within(new Promise(() => {}), 1)).rejects.toThrow(/over 1 ms/);
    await expect(within(new Promise(() => {}), 60_000, AbortSignal.abort())).rejects.toThrow("left");
  });
});
