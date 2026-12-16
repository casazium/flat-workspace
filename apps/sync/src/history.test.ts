import { testDatabase } from "@workspace/db/testing";
import { BODY, replaceBody, yDocToDoc } from "@workspace/editor";
import { DEV_SECRET, issueToken, type KeepKind } from "@workspace/tokens";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { memberAccess } from "./access.ts";
import { PageSocket } from "./client.ts";
import { addParagraph, history, memberRow, pageRow, sleep, storedText, token, until } from "./harness.ts";
import { PLAN_LIMITS } from "@workspace/schema/plans";
import { bodyDoc, HISTORY_INTERVAL_MS, listVersions, pruneHistory, readVersion } from "./history.ts";
import { startPageServer, type PageServer, type ServerOptions } from "./server.ts";
import { acquire, append, compact, createBody, Fenced, recordRepair } from "./store.ts";

/**
 * Page history (M5 PR 4; docs/design/m5-comments.md, "Page history"): which versions are kept, with what label, title
 * and authors, first against Postgres and then through the page service.
 */
const db = await testDatabase();
const pool = db.pool;
const servers: PageServer[] = [];
/** How long a workspace with no plan, which is on Free, keeps versions. */
const FREE_MS = PLAN_LIMITS.free.historyDays * 24 * 60 * 60 * 1000;
const sockets: PageSocket[] = [];
afterAll(() => db.drop());
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop(200);
  vi.restoreAllMocks();
});

let n = 0;
/** An empty page titled "First" in a workspace of its own, with `ann` and `ben` in it, held at an epoch. */
async function place() {
  const ws = `w_h${++n}`;
  const [ann, ben, page] = [`ann_${n}`, `ben_${n}`, `page_${n}`];
  await memberRow(pool, ann, "owner", ws);
  await memberRow(pool, ben, "member", ws);
  await pageRow(pool, page, ws);
  await rename(page, "First");
  const doc = new Y.Doc();
  await createBody(pool, page, Y.encodeStateAsUpdate(doc));
  const epoch = await acquire(pool, page);
  const changes: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => changes.push(u));
  return {
    page,
    ann,
    ben,
    epoch,
    doc,
    /** Adds a paragraph as someone, and stores it. */
    write: async (author: string | null, text: string) => {
      addParagraph(doc, text);
      await append(pool, page, epoch, changes.at(-1)!, { author, spans: [] });
    },
    compact: (opts = {}) => compact(pool, page, epoch, () => Y.encodeStateAsUpdate(doc), opts),
  };
}
const rename = (page: string, title: string) => pool.query("UPDATE app.page SET title = $2 WHERE id = $1", [page, title]);
/** Moves everything stored about the page back in time. */
async function pass(page: string, ms: number) {
  await pool.query("UPDATE page_bodies.page_body SET compacted_at = compacted_at - make_interval(secs => $2::double precision / 1000) WHERE page_id = $1", [page, ms]);
  await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - make_interval(secs => $2::double precision / 1000) WHERE page_id = $1", [page, ms]);
}
const texts = (snapshot: Uint8Array): string[] => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  const body = yDocToDoc(doc);
  const found: string[] = [];
  body.forEach((b) => void found.push(b.textContent.replace("text of ", "")));
  return found;
};
/** What's kept, oldest first: what made it, its title, who edited, and its blocks. */
const kept = async (page: string) => (await history(pool, page)).map((v) => [v.kind, v.title, v.authors, texts(v.snapshot)]);

async function start(options: Partial<ServerOptions> = {}) {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5, ...options });
  servers.push(server);
  return server;
}
async function open(server: PageServer, page: string, who: string, keep?: KeepKind) {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  const handle = socket.open(page, keep === undefined ? token(who) : issueToken({ sub: who, name: "Page history" }, { secret: DEV_SECRET, page, keep }));
  await until(() => handle.status === "open", `${page} to open for ${who}`);
  return handle;
}
const json = (...lines: string[]) => ({ type: "doc", content: lines.map((l) => ({ type: "paragraph", attrs: { id: `b-${l}` }, content: [{ type: "text", text: l }] })) });

describe("positive", () => {
  it("keeps a version with the page's title and everyone who edited since the one before", async () => {
    const p = await place();
    await p.write(p.ben, "one");
    await p.write(p.ann, "two");
    await p.write(p.ben, "three");
    expect((await p.compact()).historyTaken).toBe(true);
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    await rename(p.page, "Second");
    await p.write(p.ann, "four");
    await p.compact();
    expect(await kept(p.page)).toEqual([
      ["edits", "First", [p.ann, p.ben], ["three", "two", "one"]],
      ["edits", "Second", [p.ann], ["four", "three", "two", "one"]],
    ]);
  });

  it("keeps what was left alone for the interval before later edits replace it, dated when it was last written", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    // Within ten minutes of that version: stored, but no version of its own yet.
    await p.write(p.ben, "two");
    expect((await p.compact()).historyTaken).toBe(false);
    expect(await kept(p.page)).toHaveLength(1);
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    const left = (await pool.query<{ compacted_at: Date }>("SELECT compacted_at FROM page_bodies.page_body WHERE page_id = $1", [p.page])).rows[0]!.compacted_at;
    await rename(p.page, "Later");
    await p.write(p.ann, "three");
    await p.compact();
    expect(await kept(p.page)).toEqual([
      ["edits", "First", [p.ann], ["one"]],
      ["edits", "First", [p.ben], ["two", "one"]],
      ["edits", "Later", [p.ann], ["three", "two", "one"]],
    ]);
    expect((await history(pool, p.page))[1]!.taken_at).toEqual(left);
  });

  it("owes nothing for a page compacted again with nothing new in it", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    await p.compact();
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    await p.write(p.ben, "two");
    await p.compact();
    expect((await kept(p.page)).map((v) => v[3])).toEqual([["one"], ["two", "one"]]);
  });

  it("counts everyone across compactions that kept no version", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    await p.write(p.ben, "two");
    await p.compact();
    await p.write(p.ann, "three");
    await p.compact();
    // The interval since the last version has passed, but the page was written in just now.
    await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - interval '11 minutes' WHERE page_id = $1", [p.page]);
    await p.write(null, "four");
    await p.compact();
    expect((await kept(p.page)).at(-1)).toEqual(["edits", "First", [p.ann, p.ben], ["four", "three", "two", "one"]]);
    expect(await kept(p.page)).toHaveLength(2);
  });

  it("lists versions newest first, a page of them at a time, and reads one whole", async () => {
    const p = await place();
    for (const text of ["one", "two", "three"]) {
      await p.write(p.ann, text);
      await p.compact({ historyIntervalMs: 0 });
      await sleep(2);
    }
    const all = await listVersions(pool, p.page, { limit: 10 });
    expect(all).toHaveLength(3);
    expect(all.map((v) => v.takenAt.getTime())).toEqual([...all.map((v) => v.takenAt.getTime())].sort((a, b) => b - a));
    const first = await listVersions(pool, p.page, { limit: 2 });
    expect(first.map((v) => v.id)).toEqual(all.slice(0, 2).map((v) => v.id));
    expect((await listVersions(pool, p.page, { limit: 2, after: first[1]!.id })).map((v) => v.id)).toEqual([all[2]!.id]);
    const version = await readVersion(pool, p.page, all[2]!.id);
    expect(version).toMatchObject({ kind: "edits", title: "First", authors: [p.ann] });
    expect(bodyDoc(version!.snapshot)).toMatchObject({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "text of one" }] }] });
  });

  it("keeps the page as it was before a restore or a re-import, with the change, live for whoever has it open", async () => {
    const p = await place();
    const server = await start();
    const other = await open(server, p.page, p.ben);
    addParagraph(other.doc, "draft");
    await until(() => other.saved, "the draft to be saved");
    const restoring = await open(server, p.page, p.ann, "restore");
    // Reading the page isn't changing it.
    expect(await kept(p.page)).toEqual([]);
    replaceBody(restoring.doc, json("old"), "restore");
    await until(() => restoring.saved, "the restore to be saved");
    await until(() => other.doc.getXmlFragment(BODY).toString().includes("old"), "the other editor to see it");
    expect(await kept(p.page)).toEqual([["restore", "First", [p.ben], ["draft"]]]);
    expect(await storedText(pool, p.page)).not.toContain("draft");

    const importing = await open(server, p.page, p.ann, "import");
    replaceBody(importing.doc, json("new"), "import");
    await until(() => importing.saved, "the import to be saved");
    expect((await kept(p.page)).at(-1)).toEqual(["import", "First", [p.ann], ["old"]]);
  });

  it("keeps the page only before the connection's first change, and nothing for an ordinary edit", async () => {
    const p = await place();
    const server = await start();
    const editing = await open(server, p.page, p.ben);
    addParagraph(editing.doc, "mine");
    await until(() => editing.saved, "an ordinary edit");
    const restoring = await open(server, p.page, p.ann, "restore");
    for (const text of ["a", "b"]) {
      replaceBody(restoring.doc, json(text), "restore");
      await until(() => restoring.saved, text);
    }
    expect(await kept(p.page)).toEqual([["restore", "First", [p.ben], ["mine"]]]);
  });
});

describe("negative", () => {
  it("finds no version of another page, none that has expired, and none at all for a page that isn't there", async () => {
    const [p, q] = [await place(), await place()];
    await p.write(p.ann, "one");
    await p.compact();
    const { id } = (await history(pool, p.page))[0]!;
    expect(await readVersion(pool, p.page, id)).not.toBeNull();
    expect(await readVersion(pool, q.page, id)).toBeNull();
    expect(await readVersion(pool, p.page, "nothing")).toBeNull();
    expect(await listVersions(pool, "nowhere", { limit: 5 })).toEqual([]);
    // Another page's version names no place in this one's list.
    expect(await listVersions(pool, q.page, { limit: 5, after: id })).toEqual([]);
    await pass(p.page, FREE_MS + 1_000);
    expect(await readVersion(pool, p.page, id)).toBeNull();
    expect(await listVersions(pool, p.page, { limit: 5 })).toEqual([]);
  });

  it("keeps neither the version nor the change when the page has moved to another process", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    const before = { kind: "restore" as const, snapshot: Y.encodeStateAsUpdate(p.doc) };
    addParagraph(p.doc, "two");
    const change = Y.encodeStateAsUpdate(p.doc);
    await acquire(pool, p.page);
    await expect(append(pool, p.page, p.epoch, change, { author: p.ann, spans: [], before })).rejects.toThrow(Fenced);
    expect(await history(pool, p.page)).toEqual([]);
    expect(await storedText(pool, p.page)).not.toContain("two");
  });

  it("stores no restore whose version before couldn't be kept, though a compaction comes between them", async () => {
    const p = await place();
    const server = await start({ compactEvery: 1 });
    const ben = await open(server, p.page, p.ben);
    const restoring = await open(server, p.page, p.ann, "restore");
    await pool.query(`CREATE FUNCTION page_bodies.refuse_${n}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no version'; END $$`);
    await pool.query(`CREATE TRIGGER refuse_${n} BEFORE INSERT ON page_bodies.page_history FOR EACH ROW WHEN (NEW.kind = 'restore' AND NEW.page_id = '${p.page}') EXECUTE FUNCTION page_bodies.refuse_${n}()`);
    // Ben's line is held up on its way to the database while the restore arrives, so both are in the page at once.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1 FOR UPDATE", [p.page]);
      addParagraph(ben.doc, "bens line");
      await until(() => restoring.doc.getXmlFragment(BODY).toString().includes("bens line"), "the line to reach the other");
      replaceBody(restoring.doc, json("old"), "restore");
      await until(() => ben.doc.getXmlFragment(BODY).toString().includes("old"), "the restore to reach Ben");
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    const failures = () => server.metrics.writeErrors;
    await until(() => failures() > 2, "the restore to be refused a few times, after the compaction Ben's line called for");
    expect(await storedText(pool, p.page)).toContain("bens line");
    expect(await storedText(pool, p.page)).not.toContain("old");
    await pool.query(`DROP TRIGGER refuse_${n} ON page_bodies.page_history`);
    await until(() => restoring.saved, "the restore to be saved");
    expect(await kept(p.page)).toContainEqual(["restore", "First", [p.ben], ["bens line"]]);
    await until(async () => (await pool.query("SELECT 1 FROM page_bodies.page_update WHERE page_id = $1", [p.page])).rowCount === 0, "the page to be compacted after all");
    expect(await storedText(pool, p.page)).toContain("old");
  });

  it("tells nobody about mentions a restore brings back, though it was someone else who wrote them", async () => {
    const p = await place();
    const server = await start({ mentionQuietMs: 20 });
    const mention = (id: string) => ({ type: "doc", content: [{ type: "paragraph", attrs: { id }, content: [{ type: "mention", attrs: { kind: "user", targetId: p.ben } }] }] });
    const told = async () => (await pool.query("SELECT 1 FROM app.notification WHERE page_id = $1", [p.page])).rowCount;
    const restoring = await open(server, p.page, p.ann, "restore");
    replaceBody(restoring.doc, mention("b1"), "restore");
    await until(async () => (await pool.query("SELECT 1 FROM app.page_mention WHERE page_id = $1", [p.page])).rowCount === 1, "the mention to be looked at");
    expect(await told()).toBe(0);
    // The same change as an import is the importer's.
    const importing = await open(server, p.page, p.ann, "import");
    replaceBody(importing.doc, { type: "doc", content: [...mention("b1").content, ...mention("b2").content] }, "import");
    await until(async () => (await told()) === 1, "the import's mention to be told");
  });

  it("refuses bytes that aren't a body", () => {
    expect(() => bodyDoc(new Uint8Array([9, 9, 9]))).toThrow();
    expect(() => bodyDoc(new Uint8Array())).toThrow("non-empty bytes");
  });
});

describe("edge cases", () => {
  it("owes no version for a page nobody has written in yet", async () => {
    const p = await place();
    await pass(p.page, HISTORY_INTERVAL_MS * 5);
    await p.write(p.ann, "one");
    await p.compact();
    expect(await kept(p.page)).toEqual([["edits", "First", [p.ann], ["one"]]]);
  });

  it("keeps a body the page was made with, such as an import's, before its first edit much later", async () => {
    const p = await place();
    const made = `${p.page}_made`;
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) SELECT $2, workspace_id, 'Imported', 'b' FROM app.page WHERE id = $1", [p.page, made]);
    addParagraph(p.doc, "imported");
    await createBody(pool, made, Y.encodeStateAsUpdate(p.doc));
    await pass(made, HISTORY_INTERVAL_MS + 1_000);
    const epoch = await acquire(pool, made);
    addParagraph(p.doc, "edited");
    await append(pool, made, epoch, Y.encodeStateAsUpdate(p.doc), { author: p.ben, spans: [] });
    await compact(pool, made, epoch, () => Y.encodeStateAsUpdate(p.doc));
    expect(await kept(made)).toEqual([
      ["edits", null, [], ["imported"]],
      ["edits", "Imported", [p.ben], ["edited", "imported"]],
    ]);
  });

  it("a version kept before a restore counts as the interval's, and what it left out is kept after it", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    const before = { kind: "restore" as const, snapshot: Y.encodeStateAsUpdate(p.doc) };
    addParagraph(p.doc, "two");
    await append(pool, p.page, p.epoch, Y.encodeStateAsUpdate(p.doc), { author: p.ben, spans: [], before });
    expect((await p.compact()).historyTaken).toBe(false);
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    await p.write(p.ann, "three");
    await p.compact();
    expect(await kept(p.page)).toEqual([
      ["restore", "First", [p.ann], ["one"]],
      ["edits", "First", [p.ben], ["two", "one"]],
      ["edits", "First", [p.ann], ["three", "two", "one"]],
    ]);
  });

  it("keeps one version, not two, before a restore of a page left alone with edits in no version", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    await p.write(p.ben, "two");
    await p.compact();
    // Compacting again with nothing new changes nothing about what's owed.
    await p.compact();
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    const before = { kind: "restore" as const, snapshot: Y.encodeStateAsUpdate(p.doc) };
    addParagraph(p.doc, "three");
    await append(pool, p.page, p.epoch, Y.encodeStateAsUpdate(p.doc), { author: p.ann, spans: [], before });
    expect(await kept(p.page)).toEqual([
      ["edits", "First", [p.ann], ["one"]],
      ["restore", "First", [p.ben], ["two", "one"]],
    ]);
  });

  it("shows a copy kept before a repair as the repair left it, and lets the next edits have their own version", async () => {
    const p = await place();
    await p.write(p.ann, "fine");
    p.doc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
    await recordRepair(pool, p.page, Y.encodeStateAsUpdate(p.doc), { removedBlocks: [{ index: 0, reason: "unknown" }] });
    const [version] = await listVersions(pool, p.page, { limit: 5 });
    expect(version).toMatchObject({ kind: "repair", authors: [p.ann] });
    const { snapshot } = (await readVersion(pool, p.page, version!.id))!;
    expect(bodyDoc(snapshot)).toMatchObject({ content: [{ type: "paragraph" }] });
    const row = (await history(pool, p.page))[0]!;
    expect(row.note).toEqual({ removedBlocks: [{ index: 0, reason: "unknown" }] });
    p.doc.getXmlFragment(BODY).delete(0, 1);
    expect((await p.compact()).historyTaken).toBe(true);
  });

  it("deletes only versions older than the workspace's plan keeps, and nothing the second time", async () => {
    await pruneHistory(pool);
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    await pass(p.page, FREE_MS + 1_000);
    await p.write(p.ann, "two");
    await p.compact({ historyIntervalMs: 0 });
    expect(await pruneHistory(pool)).toBe(1);
    expect((await kept(p.page)).map((v) => v[3])).toEqual([["two", "one"]]);
    expect(await pruneHistory(pool)).toBe(0);
  });

  it("keeps a version as long as a longer plan in the workspace's log allows, at once", async () => {
    const p = await place();
    await p.write(p.ann, "one");
    await p.compact();
    await pass(p.page, FREE_MS + 1_000);
    const ws = (await pool.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [p.page])).rows[0]!.workspace_id;
    await pool.query("INSERT INTO app.workspace_plan_change (workspace_id, plan, source, history_days, made_by, comped_until) VALUES ($1, 'team', 'comped', 365, 'operator', now() + interval '1 year')", [ws]);
    expect(await listVersions(pool, p.page, { limit: 5 })).toHaveLength(1);
    await pruneHistory(pool);
    expect(await history(pool, p.page)).toHaveLength(1);
  });
});
