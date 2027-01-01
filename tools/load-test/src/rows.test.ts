import { afterEach, describe, expect, it } from "vitest";
import { Lines, linesOf, Rows, type Change } from "./rows.ts";
import { standIn, until, type Site } from "./testkit.ts";

const bytes = async function* (...parts: Uint8Array[]) {
  yield* parts;
};
const text = (s: string) => new TextEncoder().encode(s);
const all = async (source: AsyncIterable<string>) => {
  const found: string[] = [];
  for await (const line of source) found.push(line);
  return found;
};
const take = (lines: Lines, ...said: unknown[]) => said.forEach((s) => lines.take(JSON.stringify(s)));

let site: Site | null = null;
let rows: Rows | null = null;
afterEach(async () => {
  await rows?.close();
  await site?.stop();
  site = rows = null;
});
function device(url: string, failures: string[] = [], changes: Change[] = []): Rows {
  return (rows = new Rows({ site: url, clientId: "c", token: async () => "t", onChange: (c) => changes.push(c), onFailure: (why) => failures.push(why), retryMs: 20 }));
}
const streamed = (s: Site) => s.requests.filter((r) => r.path === "/powersync/sync/stream");

describe("positive", () => {
  it("passes changes on once the checkpoint is complete, each once, and keeps its place in each bucket", () => {
    const changes: Change[] = [];
    const lines = new Lines((c) => changes.push(c));
    take(lines, { checkpoint: { buckets: [{ bucket: "a" }, { bucket: "b" }] } }, { data: { bucket: "a", data: [{ op_id: "5", op: "PUT", object_type: "page", object_id: "p1", data: "{}" }, { op_id: "6", op: "REMOVE", object_type: "page", object_id: "p2" }] } });
    expect(lines.complete).toBe(false);
    take(lines, { data: { bucket: "b", data: [], next_after: "9" } });
    expect(changes).toEqual([]);
    take(lines, { checkpoint_complete: {} });
    expect(lines.complete).toBe(true);
    expect(changes).toEqual([{ table: "page", id: "p1", data: "{}" }, { table: "page", id: "p2", data: null }]);
    expect(lines.buckets).toEqual([{ name: "a", after: "6" }, { name: "b", after: "9" }]);
    take(lines, { checkpoint_complete: {} });
    expect(changes).toHaveLength(2);
  });
  it("connects as PowerSync's client does, and is open once it has everything", async () => {
    site = await standIn(null);
    await device(site.url).open();
    expect(rows!.lines.complete).toBe(true);
    expect(streamed(site)[0]!.headers.authorization).toBe("Token t");
    expect(JSON.parse(streamed(site)[0]!.body)).toMatchObject({ buckets: [], client_id: "c", raw_data: true });
  });
  it("opened again, asks only for what is new", async () => {
    site = await standIn(null);
    const d = device(site.url);
    await d.open();
    await d.close();
    await d.open();
    expect(JSON.parse(streamed(site)[1]!.body).buckets).toEqual([{ name: "b", after: "1" }]);
  });
});

describe("negative", () => {
  it("says it was refused, and gets in once it's let in", async () => {
    site = await standIn(null);
    site.broken.set("/powersync/sync/stream", 429);
    const failures: string[] = [];
    const open = device(site.url, failures).open();
    await until(() => failures.length >= 2, "two refusals");
    expect(failures.slice(0, 2)).toEqual(["rows refused (429)", "rows refused (429)"]);
    expect(rows!.lines.complete).toBe(false);
    site.broken.clear();
    await open;
  });
  it("counts a dropped stream, and connects again", async () => {
    site = await standIn(null);
    const failures: string[] = [];
    await device(site.url, failures).open();
    for (const stream of site.streams) stream.destroy();
    await until(() => streamed(site!).length === 2, "a second connection");
    expect(failures).toEqual(["rows dropped"]);
  });
  it("counts a stream that ends by itself as dropped", async () => {
    site = await standIn(null);
    const failures: string[] = [];
    await device(site.url, failures).open();
    for (const stream of site.streams) stream.end();
    await until(() => failures.length > 0, "the failure");
    expect(failures).toEqual(["rows dropped"]);
  });
  it("can't be opened twice, and a line that isn't JSON is an error", async () => {
    site = await standIn(null);
    await device(site.url).open();
    expect(() => rows!.open()).toThrow(/already open/);
    expect(() => new Lines(() => {}).take("{")).toThrow();
  });
});

describe("edge cases", () => {
  it("splits lines wherever the bytes were cut, in the middle of a letter too", async () => {
    const whole = text("één\ntwee\n\ndrie");
    for (let cut = 0; cut <= whole.length; cut++) expect(await all(linesOf(bytes(whole.slice(0, cut), whole.slice(cut))))).toEqual(["één", "twee", "", "drie"]);
    expect(await all(linesOf(bytes()))).toEqual([]);
  });
  it("forgets buckets the server takes away", () => {
    const lines = new Lines(() => {});
    take(lines, { data: { bucket: "a", data: [{ op_id: "1", op: "CLEAR" }] } }, { data: { bucket: "b", data: [{ op_id: "2", op: "MOVE" }] } }, { data: { bucket: "c", data: [{ op_id: "3", op: "MOVE" }] } });
    take(lines, { checkpoint_diff: { removed_buckets: ["a"] } });
    expect(lines.buckets.map((b) => b.name)).toEqual(["b", "c"]);
    take(lines, { checkpoint: { buckets: [{ bucket: "c" }] } });
    expect(lines.buckets).toEqual([{ name: "c", after: "3" }]);
  });
  it("takes an empty line, a line it doesn't know, and a token with time left", () => {
    const lines = new Lines(() => {});
    lines.take("  ");
    take(lines, { something: 1 }, { token_expires_in: 5 }, { data: { bucket: "a", data: [] } });
    expect([lines.complete, lines.expired, lines.buckets]).toEqual([false, false, []]);
    take(lines, { token_expires_in: 0 });
    expect(lines.expired).toBe(true);
  });
  it("connects again when its token runs out, which is no failure", async () => {
    site = await standIn(null);
    site.tokenExpires = true;
    const failures: string[] = [];
    await device(site.url, failures).open();
    await until(() => streamed(site!).length === 2, "a second connection");
    expect(failures).toEqual([]);
  });
  it("closes while it waits to try again, and closes twice", async () => {
    site = await standIn(null);
    site.broken.set("/powersync/sync/stream", 500);
    const failures: string[] = [];
    const d = new Rows({ site: site.url, clientId: "c", token: async () => "t", onChange: () => {}, onFailure: (w) => failures.push(w), retryMs: 60_000 });
    void d.open();
    await until(() => failures.length === 1, "the refusal");
    await d.close();
    await d.close();
    expect(failures).toEqual(["rows refused (500)"]);
  });
});
