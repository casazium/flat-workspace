import { BODY, schema } from "@workspace/editor";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "prosemirror-model";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { memberAccess } from "./access.ts";
import { PageSocket } from "./client.ts";
import { memberRow, pageRow, sleep, token, until } from "./harness.ts";
import { LOCK_WAIT_MS, mentionsIn, recordMentions, type Mention } from "./mentions.ts";
import { startPageServer, type PageServer, type ServerOptions } from "./server.ts";
import { acquire, append, createBody, Fenced, load } from "./store.ts";

/**
 * Mentions in a page's text (M5 PR 2; docs/design/m5-comments.md, "Mentions in page bodies"): who is recorded as
 * mentioned and by whom, and who is told, first against Postgres and then through the page service.
 */
const db = await testDatabase();
const pool = db.pool;
const servers: PageServer[] = [];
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
/** A workspace of its own: `ann` an owner, `ben` a member, `gus` and `gia` guests, and a page. Ids carry the workspace. */
async function place() {
  const ws = `w_m${++n}`;
  const id = (name: string) => `${name}_${n}`;
  for (const [name, role] of [["ann", "owner"], ["ben", "member"], ["gus", "guest"], ["gia", "guest"]] as const) {
    await memberRow(pool, id(name), role, ws);
    // A membership's name is a copy of the person's profile (migration 0014).
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name", [id(name), name[0]!.toUpperCase() + name.slice(1)]);
  }
  const page = id("page");
  await pageRow(pool, page, ws);
  await createBody(pool, page, Y.encodeStateAsUpdate(new Y.Doc()));
  return { ws, page, ann: id("ann"), ben: id("ben"), gus: id("gus"), gia: id("gia") };
}
const share = (page: string, user: string) => pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [page, user]);

type Part = string | { kind: "user" | "page" | "date"; targetId: string };
function block(id: string | null, ...parts: Part[]): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  if (id !== null) p.setAttribute("id", id);
  p.insert(
    0,
    parts.map((part) => {
      if (typeof part === "string") return new Y.XmlText(part);
      const m = new Y.XmlElement("mention");
      m.setAttribute("kind", part.kind);
      m.setAttribute("targetId", part.targetId);
      return m;
    }),
  );
  return p;
}
const user = (targetId: string): Part => ({ kind: "user", targetId });
const put = (doc: Y.Doc, ...blocks: Y.XmlElement[]) => doc.transact(() => doc.getXmlFragment(BODY).insert(doc.getXmlFragment(BODY).length, blocks));
const inDoc = (doc: Y.Doc) => mentionsIn(doc.getXmlFragment(BODY));
const names = (kind: string, id: string) => `${kind}/${id}`;

type Note = { user_id: string; kind: string; block_id: string | null; actor_id: string | null; excerpt: string; read: boolean };
const notes = async (page: string): Promise<Note[]> =>
  (await pool.query<Note>("SELECT user_id, kind, block_id, actor_id, excerpt, read_at IS NOT NULL AS read FROM app.notification WHERE page_id = $1 ORDER BY created_at, user_id", [page])).rows;
const told = async (page: string) => (await notes(page)).map((x) => x.user_id);
const recorded = async (page: string) => (await pool.query("SELECT user_id, author_id, block_id FROM app.page_mention WHERE page_id = $1 ORDER BY client_id, clock", [page])).rows;
/** Looks at a document as `author`'s, as the page service does. */
const look = (page: string, epoch: number, doc: Y.Doc, author: string | null) => recordMentions(pool, page, epoch, inDoc(doc), () => author);

/** Every unread notification's block and excerpt, by the person's name. */
const waiting = async (page: string) => (await notes(page)).filter((x) => !x.read).map((x) => `${x.user_id.split("_")[0]} ${x.block_id}: ${x.excerpt}`);
const readAll = (page: string) => pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1", [page]);
/** Writes `words` at the end of a block. */
const write = (doc: Y.Doc, at: number, words: string) => (doc.getXmlFragment(BODY).get(at) as Y.XmlElement).push([new Y.XmlText(words)]);
/** A page as an editor edits it: each call makes the document say these paragraphs, reusing items as the editor's binding does. */
function editing(doc: Y.Doc) {
  const body = doc.getXmlFragment(BODY);
  const { meta } = initProseMirrorDoc(body, schema);
  return (...paragraphs: Array<[id: string, ...parts: Part[]]>) => {
    const nodes = paragraphs.map(([id, ...parts]) => schema.node("paragraph", { id }, parts.map((p) => (typeof p === "string" ? schema.text(p) : schema.node("mention", p)))));
    updateYFragment(doc, body, schema.node("doc", null, nodes) as PMNode, meta);
  };
}
/** Looks at a document several people wrote, each under a Yjs client of their own. */
const lookBy = (page: string, epoch: number, doc: Y.Doc, by: Record<number, string>) => recordMentions(pool, page, epoch, inDoc(doc), (client) => by[client] ?? null);
const from = async (page: string) => (await notes(page)).filter((x) => !x.read).map((x) => `${x.actor_id?.split("_")[0]} ${x.block_id}: ${x.excerpt}`).sort();
/** Runs `task` while someone else holds a workspace's access lock, which every look that takes a lock waits for. */
async function whileLocked<T>(ws: string, task: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
    return await task();
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function start(options: Partial<ServerOptions> = {}) {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5, mentionQuietMs: 30, ...options });
  servers.push(server);
  return server;
}
async function open(server: PageServer, page: string, who: string) {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  const handle = socket.open(page, token(who));
  await until(() => handle.status === "open", `${page} to open for ${who}`);
  return handle;
}

describe("positive", () => {
  it("finds every person mentioned, with the block and the text around each", () => {
    const doc = new Y.Doc();
    const list = new Y.XmlElement("bulletItem");
    list.setAttribute("id", "b_list");
    list.insert(0, [block(null, "inner ", user("cy"))]);
    put(doc, block("b_1", "Ask ", user("ben"), " and ", { kind: "page", targetId: "p9" }, " by ", { kind: "date", targetId: "2026-12-12" }), list);
    const found = inDoc(doc);
    expect(found.map((m) => [m.userId, m.blockId, m.text(names)])).toEqual([
      ["ben", "b_1", "Ask @user/ben and @page/p9 by @date/2026-12-12"],
      ["cy", "b_list", "inner @user/cy"],
    ]);
    expect(new Set(found.map((m) => `${m.client}:${m.clock}`)).size).toBe(2);
  });

  it("tells someone mentioned, through the page service, once the page is quiet: who, where and what", async () => {
    const { page, ann, ben } = await place();
    const server = await start();
    const a = await open(server, page, ann);
    put(a.doc, block("b_1", "Please check ", user(ben), " today"));
    await until(async () => (await told(page)).length > 0, "the notification");
    expect(await notes(page)).toEqual([{ user_id: ben, kind: "mention", block_id: "b_1", actor_id: ann, excerpt: "Please check @Ben today", read: false }]);
    expect(await recorded(page)).toEqual([{ user_id: ben, author_id: ann, block_id: "b_1" }]);
    await until(() => server.metrics.mentionsTold === 1, "the count, kept once the transaction is done");
    expect((await pool.query("SELECT author_id FROM page_bodies.page_update WHERE page_id = $1", [page])).rows).toEqual([{ author_id: ann }]);
  });

  it("names each person's mentions as theirs when two write at once", async () => {
    const { page, ann, ben } = await place();
    const server = await start();
    const [a, b] = [await open(server, page, ann), await open(server, page, ben)];
    put(a.doc, block("b_a", user(ben)));
    put(b.doc, block("b_b", user(ann)));
    await until(async () => (await told(page)).length === 2, "both notifications");
    expect((await notes(page)).map((x) => [x.user_id, x.actor_id]).sort()).toEqual([[ann, ben], [ben, ann]].sort());
  });

  it("tells a guest who can see the page, without naming another guest", async () => {
    const { page, ann, ben, gus, gia } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(gus), " ", user(gia), " ", user(ben)));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 2 });
    const all = await notes(page);
    expect(all.find((x) => x.user_id === gus)?.excerpt).toBe("@Gus @someone @Ben");
    expect(all.find((x) => x.user_id === ben)?.excerpt).toBe("@Gus @Gia @Ben");
  });

  it("looks at a page closed before it was quiet", async () => {
    const { page, ann, ben } = await place();
    const server = await start({ mentionQuietMs: 60_000 });
    const a = await open(server, page, ann);
    put(a.doc, block("b_1", user(ben)));
    await until(() => a.saved, "the edit to be saved");
    expect(await told(page)).toEqual([]);
    sockets.splice(0).forEach((s) => s.destroy());
    await until(async () => (await told(page)).length === 1, "the notification as the page closed");
  });

  it("looks at a page whose last holder stopped before it could, and still knows the author", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    await append(pool, page, epoch, Y.encodeStateAsUpdate(doc), { author: ann, spans: [{ client: doc.clientID, clock: 0, user: ann }] });
    expect((await load(pool, page)).authors).toEqual([{ client: doc.clientID, clock: 0, user: ann }]);
    const server = await start();
    await open(server, page, ben);
    await until(async () => (await told(page)).length === 1, "the notification after a restart");
    expect((await notes(page))[0]!.actor_id).toBe(ann);
  });

  it("keeps an unread mention's text as the page has it, through the page service, without telling anyone again", async () => {
    const { page, ann, ben } = await place();
    const server = await start();
    const a = await open(server, page, ann);
    put(a.doc, block("b_1", "Over to you ", user(ben)));
    await until(async () => (await waiting(page)).length === 1, "the notification");
    const when = async () => (await pool.query("SELECT id, created_at, told_at, actor_id FROM app.notification WHERE page_id = $1", [page])).rows;
    const first = await when();
    write(a.doc, 0, " please");
    await until(async () => (await waiting(page))[0] === "ben b_1: Over to you @Ben please", "the rest of the sentence");
    expect(await when()).toEqual(first);
    await until(() => server.page(page)!.mentions.looking === null, "the look to end");
    expect(server.metrics.mentionsTold).toBe(1);
  });

  it("follows a mention to another block when its paragraph is split before it, and back when they're joined", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const say = editing(doc);
    say(["b_1", "Hi there ", user(ben), " please"]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    say(["b_1", "Hi there "], ["b_2", user(ben), " please"]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben b_2: @Ben please"]);
    expect(await recorded(page)).toEqual([{ user_id: ben, author_id: ann, block_id: "b_2" }]);
    say(["b_1", "Hi there ", user(ben), " please"]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben b_1: Hi there @Ben please"]);
  });

  it("follows a mention written again in another block, as when a block is moved", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, epoch, doc, ann);
    doc.transact(() => {
      doc.getXmlFragment(BODY).delete(0, 1);
      put(doc, block("b_2", "b ", user(ben)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben b_2: b @Ben"]);
  });

  it("tells the person put in another's place, as from whoever put them there, and takes the other's back", async () => {
    const { page, ann, ben, gus } = await place();
    await share(page, gus);
    const server = await start();
    const a = await open(server, page, ann);
    put(a.doc, block("b_1", "Hi ", user(gus)));
    await until(async () => (await waiting(page)).length === 1, "the first notification");
    const b = await open(server, page, ben);
    await until(() => b.doc.getXmlFragment(BODY).length === 1, "ann's text");
    ((b.doc.getXmlFragment(BODY).get(0) as Y.XmlElement).get(1) as Y.XmlElement).setAttribute("targetId", ann);
    await until(async () => (await waiting(page))[0] === "ann b_1: Hi @Ann", "the other person's");
    expect((await notes(page)).map((x) => [x.user_id, x.actor_id])).toEqual([[ann, ben]]);
    expect(await recorded(page)).toEqual([{ user_id: ann, author_id: ben, block_id: "b_1" }]);
  });
});

describe("negative", () => {
  it("tells nobody who can't read the page: a guest without it, a removed member, a stranger; and records them", async () => {
    const { page, ann, ben, gus } = await place();
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
    const other = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(gus), user(ben), user(other.ann), user("m1-member")));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await notes(page)).toEqual([]);
    expect(await recorded(page)).toHaveLength(4);
  });

  it("tells nobody of a Private page or one in the trash", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [page, ann]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    const trashed = await place();
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [trashed.page]);
    const second = new Y.Doc();
    put(second, block("b_1", user(trashed.ben)));
    expect(await look(trashed.page, await acquire(pool, trashed.page), second, trashed.ann)).toEqual({ told: 0 });
  });

  it("doesn't tell people who mention themselves", async () => {
    const { page, ann } = await place();
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ann)));
    expect(await look(page, await acquire(pool, page), doc, ann)).toEqual({ told: 0 });
  });

  it("tells nobody of a mention whose author isn't known, from before authors were kept", async () => {
    const { page, ben } = await place();
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    expect(await look(page, await acquire(pool, page), doc, null)).toEqual({ told: 0 });
    expect(await recorded(page)).toEqual([{ user_id: ben, author_id: null, block_id: "b_1" }]);
  });

  it("names the sender, not the client id they claim", async () => {
    const { page, ann, ben, ws } = await place();
    await memberRow(pool, `mal_${n}`, "member", ws);
    const server = await start();
    const a = await open(server, page, ann);
    put(a.doc, block("b_1", "hello"));
    const m = await open(server, page, `mal_${n}`);
    await until(() => m.doc.getXmlFragment(BODY).length === 1, "ann's text");
    // Mallory writes as Ann's client.
    m.doc.clientID = a.doc.clientID;
    put(m.doc, block("b_2", user(ben)));
    await until(async () => (await told(page)).length === 1, "the notification");
    expect((await notes(page))[0]!.actor_id).toBe(`mal_${n}`);
  });

  it("refuses a holder that has lost the page, and stores nothing", async () => {
    const { page, ann, ben } = await place();
    const old = await acquire(pool, page);
    await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    await expect(look(page, old, doc, ann)).rejects.toThrow(Fenced);
    expect([await recorded(page), await notes(page)]).toEqual([[], []]);
  });

  it("waits for a change of access under way, and then tells only who can still read", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
      await client.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
      let done = false;
      const looking = look(page, epoch, doc, ann).finally(() => (done = true));
      await sleep(100);
      expect(done).toBe(false);
      await client.query("COMMIT");
      expect(await looking).toEqual({ told: 0 });
    } finally {
      client.release();
    }
  });

  it("leaves one that has been read as it was", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, epoch, doc, ann);
    await readAll(page);
    write(doc, 0, " and more");
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await notes(page)).toEqual([{ user_id: ben, kind: "mention", block_id: "b_1", actor_id: ann, excerpt: "a @Ben", read: true }]);
    // Marked unread again, it follows the page again.
    await pool.query("UPDATE app.notification SET read_at = NULL WHERE page_id = $1", [page]);
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: a @Ben and more"]);
  });

  it("takes no lock, and writes nothing, while the text holds: another block changed, or another person's notification is read", async () => {
    const { page, ws, ann, ben, gus } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)), block("b_2", "b"), block("b_3", "c ", user(gus)));
    await look(page, epoch, doc, ann);
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND user_id = $2", [page, gus]);
    const versions = async () => (await pool.query("SELECT id, xmin::text FROM app.notification WHERE page_id = $1 ORDER BY id", [page])).rows;
    const before = await versions();
    write(doc, 1, " more");
    write(doc, 2, " more");
    expect(await whileLocked(ws, () => look(page, epoch, doc, ann))).toEqual({ told: 0 });
    expect(await versions()).toEqual(before);
  });

  it("never names a guest to another guest as the text changes", async () => {
    const { page, ann, ben, gus, gia } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(gus), user(ben)));
    await look(page, epoch, doc, ann);
    const more = new Y.XmlElement("mention");
    more.setAttribute("kind", "user");
    more.setAttribute("targetId", gia);
    (doc.getXmlFragment(BODY).get(0) as Y.XmlElement).push([new Y.XmlText(" with "), more]);
    await look(page, epoch, doc, ann);
    expect((await waiting(page)).sort()).toEqual(["ben b_1: @Gus@Ben with @Gia", "gus b_1: @Gus@Ben with @someone"]);
  });

  it("refuses a holder that has lost the page, and leaves the text as it was", async () => {
    const { page, ann, ben } = await place();
    const old = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, old, doc, ann);
    await acquire(pool, page);
    write(doc, 0, " and more");
    await expect(look(page, old, doc, ann)).rejects.toThrow(Fenced);
    expect(await waiting(page)).toEqual(["ben b_1: a @Ben"]);
  });

  it("sends no new text to someone losing the page meanwhile", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, epoch, doc, ann);
    write(doc, 0, " secret");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
      await client.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
      let done = false;
      const looking = look(page, epoch, doc, ann).finally(() => (done = true));
      await sleep(100);
      expect(done).toBe(false);
      await client.query("COMMIT");
      expect(await looking).toEqual({ told: 0 });
    } finally {
      client.release();
    }
    expect(await notes(page)).toEqual([]);
  });

  it("never points one person's notification at another's mention", async () => {
    const { page, ann, ben, gus } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(gus)), block("b_3", "three ", user(ben)));
    await look(page, epoch, doc, ann);
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND user_id = $2", [page, gus]);
    // Ben's first goes while Gus's is only moved.
    doc.transact(() => {
      doc.getXmlFragment(BODY).delete(0, 2);
      put(doc, block("c_2", "two ", user(gus)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect((await waiting(page)).sort()).toEqual(["ben b_1: ", "ben b_3: three @Ben"]);
  });

  it("no longer names someone who has left the workspace, once the page is next looked at", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(gus), " ", user(ben)));
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: @Gus @Ben"]);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [gus]);
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: @someone @Ben"]);
  });

  it("leaves a comment's notification on the same page alone", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, epoch, doc, ann);
    await pool.query("INSERT INTO app.comment_thread (id, page_id, block_id, created_by) VALUES ($1, $2, 'b_1', $3)", [`t_${page}`, page, ann]);
    await pool.query("INSERT INTO app.comment (id, thread_id, author_id, body) VALUES ($1, $2, $3, '{}')", [`c_${page}`, `t_${page}`, ann]);
    await pool.query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id, comment_id, block_id, actor_id, excerpt) SELECT $1, workspace_id, id, 'comment_mention', $3, $4, 'b_1', $5, 'said @Ben' FROM app.page WHERE id = $2", [ben, page, `t_${page}`, `c_${page}`, ann]);
    write(doc, 0, " and more");
    await look(page, epoch, doc, ann);
    expect((await waiting(page)).sort()).toEqual(["ben b_1: a @Ben and more", "ben b_1: said @Ben"]);
  });
});

describe("edge cases", () => {
  it("tells once, however often it looks, and nothing new for a mention that moved", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1", [page]);
    doc.transact(() => {
      doc.getXmlFragment(BODY).delete(0, 1);
      put(doc, block("b_0", "before"), block("b_1", "a ", user(ben)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await notes(page)).toHaveLength(1);
    // A second mention of them is news, in a block of its own.
    put(doc, block("b_2", user(ben)));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
  });

  it("keeps one unread notification for a block that mentions someone twice", async () => {
    const { page, ann, ben } = await place();
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben), " and ", user(ben)));
    expect(await look(page, await acquire(pool, page), doc, ann)).toEqual({ told: 1 });
    expect(await recorded(page)).toHaveLength(2);
  });

  it("quotes nothing once a mention goes while another stays, and takes back unread ones with the last, but not a read one", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const body = doc.getXmlFragment(BODY);
    put(doc, block("b_1", user(ben)), block("b_2", user(ben)));
    await look(page, epoch, doc, ann);
    body.delete(0, 1);
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: ", "ben b_2: @Ben"]);
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND block_id = 'b_2'", [page]);
    body.delete(0, 1);
    await look(page, epoch, doc, ann);
    expect((await notes(page)).map((x) => [x.block_id, x.read])).toEqual([["b_2", true]]);
    expect(await recorded(page)).toEqual([]);
  });

  it("tells of a mention beside a character Postgres can't hold, and passes over one of nobody", async () => {
    const p = await place();
    const server = await start();
    const h = await open(server, p.page, p.ann);
    put(h.doc, block("b1", "odd\u0000 ", user(p.ben)), block("b\u0000", user(`${p.gus}\u0000`)), block("c\u0000", "odder ", user(p.ben)), block("b2", "fine ", user(p.ben)));
    await until(async () => (await told(p.page)).length === 3, "Ben to be told of all three");
    expect((await notes(p.page)).map((x) => [x.block_id, x.excerpt])).toEqual(expect.arrayContaining([["b1", "odd @Ben"], ["b2", "fine @Ben"], [null, "odder @Ben"]]));
    expect(await recorded(p.page)).toHaveLength(3);
  });

  it("reads mentions with no block id or no text, and an empty page", () => {
    const doc = new Y.Doc();
    expect(inDoc(doc)).toEqual([]);
    put(doc, block(null, user("ben")), block("b_1"));
    expect(inDoc(doc).map((m) => [m.blockId, m.text(names)])).toEqual([[null, "@user/ben"]]);
  });

  it("looks again after a failure, and after a change made during a look", async () => {
    const { page, ann, ben, ws } = await place();
    const server = await start();
    const a = await open(server, page, ann);
    const client = await pool.connect();
    try {
      // Holds the look part-way, while another mention arrives.
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
      put(a.doc, block("b_1", user(ben)));
      await until(() => server.page(page)!.mentions.looking !== null && !server.page(page)!.mentions.due, "a look under way");
      put(a.doc, block("b_2", user(ben)));
      await sleep(80);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await until(async () => (await told(page)).length === 2, "both mentions");

    await pool.query("ALTER TABLE app.page_mention RENAME TO page_mention_gone");
    try {
      put(a.doc, block("b_3", user(ben)));
      await until(() => vi.mocked(console.error).mock.calls.some(([m]) => String(m).includes("looking for mentions failed")), "a failed look");
    } finally {
      await pool.query("ALTER TABLE app.page_mention_gone RENAME TO page_mention");
    }
    await until(async () => (await told(page)).length === 3, "the mention after the failure");
  });

  it("takes text taken out of the page out of the notification, down to the mention alone", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "the secret is 42 ", user(ben)));
    await look(page, epoch, doc, ann);
    (doc.getXmlFragment(BODY).get(0) as Y.XmlElement).delete(0, 1);
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: @Ben"]);
  });

  it("keeps the text it was told of where two lines of a block mention someone, and follows the other when that goes", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const item = new Y.XmlElement("bulletItem");
    item.setAttribute("id", "b_1");
    item.insert(0, [block(null, "one ", user(ben))]);
    put(doc, item);
    await look(page, epoch, doc, ann);
    // Another line above it, which the notification isn't about.
    item.insert(0, [block(null, "zero ", user(ben))]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben b_1: one @Ben"]);
    item.delete(1, 1);
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: zero @Ben"]);
  });

  it("leaves one notification when two blocks that mention someone become one", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const say = editing(doc);
    say(["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 2 });
    say(["b_1", "one ", user(ben), "two ", user(ben)]);
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben b_1: one @Bentwo @Ben"]);
  });

  it("gives two notifications a block each when both their mentions are written again elsewhere, whoever else's are", async () => {
    const { page, ann, ben, gus } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(ben)), block("b_3", "three ", user(gus)));
    await look(page, epoch, doc, ann);
    doc.transact(() => {
      doc.getXmlFragment(BODY).delete(0, 3);
      put(doc, block("c_3", "three ", user(gus)), block("c_1", "one ", user(ben)), block("c_2", "two ", user(ben)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect((await waiting(page)).sort()).toEqual(["ben c_1: one @Ben", "ben c_2: two @Ben", "gus c_3: three @Gus"]);
  });

  it("goes on following a mention whose block has no id, or whose id has just gone", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block(null, "a ", user(ben)));
    await look(page, epoch, doc, ann);
    write(doc, 0, " b");
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben null: a @Ben b"]);
    const at = doc.getXmlFragment(BODY).get(0) as Y.XmlElement;
    at.setAttribute("id", "b_1");
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: a @Ben b"]);
    at.removeAttribute("id");
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben null: a @Ben b"]);
  });

  it("keeps one marked unread after its mention had gone, whatever happens to another", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)), block("b_2", "b ", user(ben)));
    await look(page, epoch, doc, ann);
    await readAll(page);
    doc.getXmlFragment(BODY).delete(0, 1);
    await look(page, epoch, doc, ann);
    await pool.query("UPDATE app.notification SET read_at = NULL WHERE page_id = $1", [page]);
    write(doc, 0, " more");
    await look(page, epoch, doc, ann);
    expect((await waiting(page)).sort()).toEqual(["ben b_1: a @Ben", "ben b_2: b @Ben more"]);
  });

  it("settles: a cut text, half a character and a NUL are each stored once, not again at every look", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)), block("b_2", user(ben)), block("b_3", user(ben)));
    await look(page, epoch, doc, ann);
    write(doc, 0, " " + "long ".repeat(100));
    write(doc, 1, " half \ud83d");
    write(doc, 2, " odd\u0000one");
    await look(page, epoch, doc, ann);
    const [long, half, nul] = (await waiting(page)).sort();
    expect(long).toBe(`ben b_1: ${"@Ben " + "long ".repeat(58)}long…`);
    expect(half).toBe("ben b_2: @Ben half \ufffd");
    expect(nul).toBe("ben b_3: @Ben odd one");
    expect(await whileLocked(ws, () => look(page, epoch, doc, ann))).toEqual({ told: 0 });
  });

  it("gives way to someone holding a notification, storing nothing, and brings it up to date at the next look", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "secret ", user(ben)), block("b_2", "b ", user(ben)));
    await look(page, epoch, doc, ann);
    doc.getXmlFragment(BODY).delete(0, 1);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.notification SET created_at = created_at WHERE page_id = $1", [page]);
      const at = performance.now();
      await expect(look(page, epoch, doc, ann)).rejects.toThrow("lock timeout");
      // Before Postgres would look for a deadlock, a second in, and might choose the other to fail.
      expect(performance.now() - at).toBeLessThan(1_000);
      expect(LOCK_WAIT_MS).toBeLessThan(1_000);
      expect(await recorded(page)).toHaveLength(2);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await look(page, epoch, doc, ann);
    expect((await waiting(page)).sort()).toEqual(["ben b_1: ", "ben b_2: b @Ben"]);
  });

  it("keeps each person's words theirs when lines by two people are written again together, in either order", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus };
    doc.clientID = 1;
    put(doc, block("b_2", "ann's ", user(ben)));
    await lookBy(page, epoch, doc, by);
    doc.clientID = 2;
    doc.getXmlFragment(BODY).insert(0, [block("b_1", "gus's ", user(ben))]);
    await lookBy(page, epoch, doc, by);
    expect(await from(page)).toEqual(["ann b_2: ann's @Ben", "gus b_1: gus's @Ben"]);
    // Gus copies both elsewhere, and someone new is mentioned above them in the same look.
    doc.transact(() => {
      doc.getXmlFragment(BODY).delete(0, 2);
      put(doc, block("c_0", "new ", user(ben)), block("c_1", "gus's ", user(ben)), block("c_2", "ann's ", user(ben)));
    });
    expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["ann c_2: ann's @Ben", "gus c_0: new @Ben", "gus c_1: gus's @Ben"]);
  });

  it("doesn't jump to a mention already read when its own goes, however the editor reuses the blocks", async () => {
    for (const after of ["dragged", "edited"] as const) {
      const { page, ann, ben } = await place();
      const epoch = await acquire(pool, page);
      const doc = new Y.Doc();
      const say = editing(doc);
      say(["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)], ["b_3", "three"]);
      await look(page, epoch, doc, ann);
      await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND block_id = 'b_2'", [page]);
      if (after === "dragged") say(["b_3", "three"], ["b_2", "two ", user(ben)]);
      else say(["b_2", "two! ", user(ben)], ["b_3", "three!"]);
      expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
      expect(await waiting(page)).toEqual(["ben b_1: "]);
    }
  });

  it("goes with its own mention when its paragraph is split and someone else mentions them where it was", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus };
    const say = editing(doc);
    doc.clientID = 1;
    say(["b_1", "Hi team ", user(ben), " please review"]);
    await lookBy(page, epoch, doc, by);
    say(["b_1", "Hi team "], ["b_2", user(ben), " please review"]);
    doc.clientID = 2;
    say(["b_1", "Hi team cc ", user(ben)], ["b_2", user(ben), " please review"]);
    expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["ann b_2: @Ben please review", "gus b_1: Hi team cc @Ben"]);
  });

  it("goes with its own item, not with another mention written again above it", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(ben)));
    await look(page, epoch, doc, ann);
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND block_id = 'b_2'", [page]);
    doc.transact(() => {
      const body = doc.getXmlFragment(BODY);
      body.delete(1, 1);
      body.insert(0, [block("c_2", "two ", user(ben))]);
      (body.get(1) as Y.XmlElement).setAttribute("id", "c_1");
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 0 });
    expect(await waiting(page)).toEqual(["ben c_1: one @Ben"]);
  });

  it("tells nobody twice of a line that goes and comes back, whoever brings it back, and quotes nothing between", async () => {
    for (const who of ["ann", "ben", null] as const) {
      const p = await place();
      const { page, ws, ann } = p;
      const epoch = await acquire(pool, page);
      const doc = new Y.Doc();
      put(doc, block("b_1", "one ", user(p.ben)), block("b_2", "two ", user(p.ben)));
      await look(page, epoch, doc, ann);
      const made = async () => (await pool.query("SELECT id, told_at FROM app.notification WHERE page_id = $1 ORDER BY id", [page])).rows;
      const before = await made();
      doc.getXmlFragment(BODY).delete(0, 1);
      await look(page, epoch, doc, ann);
      expect((await waiting(page)).sort()).toEqual(["ben b_1: ", "ben b_2: two @Ben"]);
      expect(await whileLocked(ws, () => look(page, epoch, doc, ann))).toEqual({ told: 0 });
      put(doc, block("b_1", "one ", user(p.ben)));
      expect(await look(page, epoch, doc, who === null ? null : p[who])).toEqual({ told: 0 });
      expect((await waiting(page)).sort()).toEqual(["ben b_1: one @Ben", "ben b_2: two @Ben"]);
      expect(await made()).toEqual(before);
    }
  });

  it("makes way for someone else's mention in the block its own went from", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(ben)));
    await look(page, epoch, doc, ann);
    doc.getXmlFragment(BODY).delete(0, 1);
    await look(page, epoch, doc, ann);
    put(doc, block("b_1", "gus's ", user(ben)));
    expect(await look(page, epoch, doc, gus)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["ann b_2: two @Ben", "gus b_1: gus's @Ben"]);
  });

  it("tells of someone else's mention where a gone one was, though one already read goes in the same look", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const body = doc.getXmlFragment(BODY);
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(ben)), block("b_3", "three ", user(ben)));
    await look(page, epoch, doc, ann);
    await pool.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND block_id <> 'b_1'", [page]);
    body.delete(0, 1);
    await look(page, epoch, doc, ann);
    body.delete(1, 1);
    put(doc, block("b_1", "gus's ", user(ben)));
    expect(await look(page, epoch, doc, gus)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["gus b_1: gus's @Ben"]);
  });

  it("tells of someone else's line, and quotes nothing for one that went in the same look", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "ann's ", user(ben)), block("b_2", "two ", user(ben)));
    await look(page, epoch, doc, ann);
    doc.getXmlFragment(BODY).delete(0, 1);
    put(doc, block("b_9", "unrelated ", user(ben)));
    expect(await look(page, epoch, doc, gus)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["ann b_1: ", "ann b_2: two @Ben", "gus b_9: unrelated @Ben"]);
  });

  it("tells of a new mention, and not again of others, when the editor puts their items to use in other blocks", async () => {
    for (const read of [false, true]) {
      const { page, ann, ben, gus } = await place();
      const epoch = await acquire(pool, page);
      const doc = new Y.Doc();
      const by = { 1: ann, 2: gus };
      const say = editing(doc);
      doc.clientID = 1;
      say(["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)], ["b_0", "plain"]);
      await lookBy(page, epoch, doc, by);
      if (read) await readAll(page);
      say(["b_0", "plain"], ["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)]);
      doc.clientID = 2;
      say(["b_9", "new ", user(ben)], ["b_0", "plain"], ["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)]);
      expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 1 });
      expect(await from(page)).toEqual([...(read ? [] : ["ann b_1: one @Ben", "ann b_2: two @Ben"]), "gus b_9: new @Ben"]);
    }
  });

  it("goes to the line that says what it says, though the editor left other items there", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus };
    const say = editing(doc);
    doc.clientID = 1;
    say(["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)]);
    await lookBy(page, epoch, doc, by);
    say(["b_2", "two ", user(ben)], ["b_9", "one ", user(ben)]);
    expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 0 });
    expect(await from(page)).toEqual(["ann b_2: two @Ben", "ann b_9: one @Ben"]);
  });

  it("doesn't tell again of a line already read that is written again elsewhere, but does of the same words once it had gone", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const body = doc.getXmlFragment(BODY);
    put(doc, block("b_1", "cc ", user(ben)), block("b_2", "two ", user(ben)));
    await look(page, epoch, doc, ann);
    await readAll(page);
    doc.transact(() => {
      body.delete(0, 1);
      put(doc, block("c_0", "new ", user(ben)), block("c_1", "cc ", user(ben)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    expect(await waiting(page)).toEqual(["ben c_0: new @Ben"]);
    // The line that said so has been gone since the last look.
    put(doc, block("d_1", "cc ", user(ben)));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    expect((await waiting(page)).sort()).toEqual(["ben c_0: new @Ben", "ben d_1: cc @Ben"]);
  });

  it("keeps the one that has a line when its reader joins it into a block whose own mention had gone", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus, 3: ben };
    const say = editing(doc);
    doc.clientID = 2;
    say(["b_2", "gus's ", user(ben)]);
    await lookBy(page, epoch, doc, by);
    doc.clientID = 1;
    say(["b_2", "gus's ", user(ben)], ["b_3", "z ", user(ben)]);
    say(["b_1", "one ", user(ben)], ["b_2", "gus's ", user(ben)], ["b_3", "z ", user(ben)]);
    await lookBy(page, epoch, doc, by);
    say(["b_1", "one ", user(ben)], ["b_2", "plain "], ["b_3", "z ", user(ben)]);
    await lookBy(page, epoch, doc, by);
    expect(await from(page)).toEqual(["ann b_1: one @Ben", "ann b_3: z @Ben", "gus b_2: "]);
    doc.clientID = 3;
    say(["b_2", "plain one ", user(ben)], ["b_3", "z ", user(ben)]);
    expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 0 });
    expect(await from(page)).toEqual(["ann b_2: plain one @Ben", "ann b_3: z @Ben"]);
  });

  it("tells someone new though another's notification on the page is held", async () => {
    const { page, ann, ben, gus } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)));
    await look(page, epoch, doc, ann);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.notification SET created_at = created_at WHERE page_id = $1", [page]);
      put(doc, block("b_2", "two ", user(gus)));
      expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("looks again when a page is next opened, if it closed while a notification to change was held", async () => {
    const { page, ann, ben } = await place();
    const server = await start({ mentionQuietMs: 60_000 });
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "one ", user(ben)));
    await append(pool, page, epoch, Y.encodeStateAsUpdate(doc), { author: ann, spans: [{ client: doc.clientID, clock: 0, user: ann }] });
    await look(page, epoch, doc, ann);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.notification SET created_at = created_at WHERE page_id = $1", [page]);
      const a = await open(server, page, ann);
      await until(() => a.doc.getXmlFragment(BODY).length === 1, "the page");
      write(a.doc, 0, " more");
      await until(() => a.saved, "the edit to be saved");
      sockets.splice(0).forEach((s) => s.destroy());
      await until(() => server.page(page) === undefined, "the page to close");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await waiting(page)).toEqual(["ben b_1: one @Ben"]);
    const again = await start();
    await open(again, page, ann);
    await until(async () => (await waiting(page))[0] === "ben b_1: one @Ben more", "the look after opening it");
  });

  it("waits for a quiet spell after each failed look, however long the page has been due", async () => {
    const { page, ann, ben } = await place();
    let ahead = 0;
    const server = await start({ mentionQuietMs: 100, now: () => Date.now() + ahead });
    const a = await open(server, page, ann);
    const failed = () => vi.mocked(console.error).mock.calls.filter(([m]) => String(m).includes("looking for mentions failed")).length;
    await pool.query("ALTER TABLE app.page_mention RENAME TO page_mention_gone");
    try {
      put(a.doc, block("b_1", user(ben)));
      await until(() => failed() === 1, "a failed look");
      ahead = 20_000;
      await until(() => failed() === 2, "another");
      const before = failed();
      await sleep(350);
      expect(failed() - before).toBeLessThanOrEqual(4);
    } finally {
      await pool.query("ALTER TABLE app.page_mention_gone RENAME TO page_mention");
    }
    await until(async () => (await told(page)).length === 1, "the mention after the failures");
  });

  it("stays with a line that stands, and tells nobody of it again, when one step gives its item to another", async () => {
    for (const read of [false, true]) {
      const { page, ann, ben } = await place();
      const epoch = await acquire(pool, page);
      const doc = new Y.Doc();
      const say = editing(doc);
      say(["b_2", "two ", user(ben)], ["b_3", "three ", user(ben)], ["b_1", "one ", user(ben)], ["b_0", "plain"]);
      await look(page, epoch, doc, ann);
      if (read) await readAll(page);
      say(["b_4", "one ", user(ben)], ["b_5", "four ", user(ben)], ["b_2", "two ", user(ben)], ["b_3", "three ", user(ben)], ["b_0", "plain"]);
      await look(page, epoch, doc, ann);
      const now = await waiting(page);
      expect(now.filter((x) => x.endsWith("three @Ben"))).toEqual(read ? [] : ["ben b_3: three @Ben"]);
      expect(now.filter((x) => x.endsWith("two @Ben"))).toEqual(read ? [] : ["ben b_2: two @Ben"]);
    }
  });

  it("stays in a block whose line stands under a new item, not going with its own to a line that says something else", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const body = doc.getXmlFragment(BODY);
    put(doc, block("b_1", user(ben), " one"));
    await look(page, epoch, doc, ann);
    doc.transact(() => {
      const own = body.get(0) as Y.XmlElement;
      own.setAttribute("id", "b_9");
      own.delete(1, 1);
      own.push([new Y.XmlText(" nine")]);
      put(doc, block("b_1", user(ben), " one"));
    });
    await look(page, epoch, doc, ann);
    expect(await waiting(page)).toEqual(["ben b_1: @Ben one"]);
  });

  it("tells of a new mention that opens with the words of one already read, whose line has since been finished", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", user(ben)));
    await look(page, epoch, doc, ann);
    await readAll(page);
    write(doc, 0, " please check the budget");
    await look(page, epoch, doc, ann);
    put(doc, block("b_2", user(ben)));
    expect(await look(page, epoch, doc, gus)).toEqual({ told: 1 });
    write(doc, 1, " the client called");
    await look(page, epoch, doc, gus);
    expect(await from(page)).toEqual(["gus b_2: @Ben the client called"]);
  });

  it("tells of one more mention when items have moved along and none has gone", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const body = doc.getXmlFragment(BODY);
    put(doc, block("b_1", "one ", user(ben)), block("b_2", "two ", user(ben)));
    await look(page, epoch, doc, ann);
    await readAll(page);
    doc.transact(() => {
      (body.get(1) as Y.XmlElement).setAttribute("id", "b_3");
      (body.get(0) as Y.XmlElement).setAttribute("id", "b_2");
      put(doc, block("b_1", "other ", user(ben)));
    });
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    expect(await waiting(page)).toEqual(["ben b_1: other @Ben"]);
  });

  it("tells of someone else's mention where one was split away, though another goes in the same look", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus };
    const body = doc.getXmlFragment(BODY);
    doc.clientID = 1;
    put(doc, block("b_1", "one ", user(ben)), block("b_3", "three ", user(ben)));
    await lookBy(page, epoch, doc, by);
    doc.clientID = 2;
    doc.transact(() => {
      (body.get(0) as Y.XmlElement).setAttribute("id", "b_9");
      body.delete(1, 1);
      put(doc, block("b_1", "gus's ", user(ben)));
    });
    expect(await lookBy(page, epoch, doc, by)).toEqual({ told: 1 });
    expect(await from(page)).toEqual(["ann b_3: ", "ann b_9: one @Ben", "gus b_1: gus's @Ben"]);
  });

  it("isn't news when a mention already read, or never told of, is written again in other words elsewhere", async () => {
    for (const first of ["ann", null] as const) {
      const p = await place();
      const epoch = await acquire(pool, p.page);
      const doc = new Y.Doc();
      put(doc, block("b_1", "one ", user(p.ben)));
      await look(p.page, epoch, doc, first === null ? null : p.ann);
      await readAll(p.page);
      doc.transact(() => {
        doc.getXmlFragment(BODY).delete(0, 1);
        put(doc, block("b_9", "in other words ", user(p.ben)));
      });
      expect(await look(p.page, epoch, doc, p.ann)).toEqual({ told: 0 });
      expect(await waiting(p.page)).toEqual([]);
    }
  });

  it("leaves one marked read while the look waits for it as it was, whether its line changed or was joined to another's", async () => {
    const { page, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const say = editing(doc);
    say(["b_1", "one ", user(ben)], ["b_2", "two ", user(ben)], ["b_3", "three ", user(ben)]);
    await look(page, epoch, doc, ann);
    say(["b_1", "one ", user(ben), "two ", user(ben)], ["b_3", "three! ", user(ben)]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.notification SET read_at = now() WHERE page_id = $1 AND block_id <> 'b_1'", [page]);
      const looking = look(page, epoch, doc, ann);
      await sleep(100);
      await client.query("COMMIT");
      await looking;
    } finally {
      client.release();
    }
    expect((await notes(page)).map((x) => `${x.block_id} ${x.excerpt} ${x.read}`).sort()).toEqual(["b_1 one @Bentwo @Ben false", "b_2 two @Ben true", "b_3 three @Ben true"]);
  });

  it("says what the page said when it was read, though the line goes while it waits", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "hello ", user(ben)));
    await look(page, epoch, doc, ann);
    write(doc, 0, " there");
    let looking: Promise<unknown> = Promise.resolve();
    await whileLocked(ws, async () => {
      looking = look(page, epoch, doc, ann);
      await sleep(50);
      doc.getXmlFragment(BODY).delete(0, 1);
    });
    await looking;
    expect(await waiting(page)).toEqual(["ben b_1: hello @Ben there"]);
  });

  it("credits a mention switched off and on again to whoever switched it", async () => {
    const { page, ann, ben, gus } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    const by = { 1: ann, 2: gus };
    doc.clientID = 1;
    put(doc, block("b_1", "one ", user(ben)));
    await lookBy(page, epoch, doc, by);
    const m = (doc.getXmlFragment(BODY).get(0) as Y.XmlElement).get(1) as Y.XmlElement;
    doc.clientID = 2;
    m.setAttribute("kind", "page");
    await lookBy(page, epoch, doc, by);
    expect(await notes(page)).toEqual([]);
    m.setAttribute("kind", "user");
    await lookBy(page, epoch, doc, by);
    expect(await from(page)).toEqual(["gus b_1: one @Ben"]);
  });

  it("looks quickly at one paragraph that mentions someone 5,000 times", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", ...Array.from({ length: 5_000 }, () => user(ben))));
    await look(page, epoch, doc, ann);
    const at = performance.now();
    expect(await whileLocked(ws, () => look(page, epoch, doc, ann))).toEqual({ told: 0 });
    const took = performance.now() - at;
    console.log(`5,000 mentions in one paragraph: ${took.toFixed(1)} ms unchanged`);
    expect(took).toBeLessThan(500);
  });

  it("tells of a new mention in the same look that brings an older one's text up to date", async () => {
    const { page, ann, ben, gus } = await place();
    await share(page, gus);
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, block("b_1", "a ", user(ben)));
    await look(page, epoch, doc, ann);
    write(doc, 0, " more");
    put(doc, block("b_2", "b ", user(gus)));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 1 });
    expect((await waiting(page)).sort()).toEqual(["ben b_1: a @Ben more", "gus b_2: b @Gus"]);
  });

  it("looks quickly at 500 unread mentions, whether nothing or everything has changed", async () => {
    const { page, ws, ann, ben } = await place();
    const epoch = await acquire(pool, page);
    const doc = new Y.Doc();
    put(doc, ...Array.from({ length: 500 }, (_, i) => block(`b_${i}`, "some text here ", user(ben))));
    expect(await look(page, epoch, doc, ann)).toEqual({ told: 500 });
    const timed = async (task: () => Promise<unknown>) => {
      const at = performance.now();
      await task();
      return performance.now() - at;
    };
    const idle = await whileLocked(ws, () => timed(() => look(page, epoch, doc, ann)));
    doc.transact(() => {
      for (let i = 0; i < 500; i++) write(doc, i, " more");
    });
    const all = await timed(() => look(page, epoch, doc, ann));
    expect((await waiting(page)).filter((x) => x.endsWith("some text here @Ben more"))).toHaveLength(500);
    console.log(`500 unread mentions: ${idle.toFixed(1)} ms unchanged, ${all.toFixed(1)} ms all changed`);
    expect(Math.max(idle, all)).toBeLessThan(1_000);
  });

  it("reads a page of 5,000 blocks quickly", () => {
    const doc = new Y.Doc();
    put(doc, ...Array.from({ length: 5_000 }, (_, i) => block(`b_${i}`, "some text here ", ...(i % 10 === 0 ? [user(`u${i}`)] : []))));
    const at = performance.now();
    const found: Mention[] = inDoc(doc);
    const took = performance.now() - at;
    expect(found).toHaveLength(500);
    console.log(`mentions in 5,000 blocks: ${took.toFixed(1)} ms`);
    expect(took).toBeLessThan(500);
  });
});
