import { testDatabase } from "@workspace/db/testing";
import { BODY, replaceBody, yDocToDoc } from "@workspace/editor";
import { DEV_SECRET, issueToken, type AgentNote } from "@workspace/tokens";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { memberAccess } from "./access.ts";
import { PageSocket } from "./client.ts";
import { addParagraph, history, memberRow, pageRow, storedText, token, until } from "./harness.ts";
import { HISTORY_INTERVAL_MS, listVersions, readVersion } from "./history.ts";
import { startPageServer, type PageServer, type ServerOptions } from "./server.ts";
import { acquire, append, compact, createBody, Fenced } from "./store.ts";

/**
 * Agent edits in page history (M6 PR 2b; docs/design/m6-ai-mcp.md, "Agent edits"; decision 0081): an agent's change is
 * kept as a version of the page after it, apart from what people typed, and an agent writing often makes one version.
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

const CHAT: AgentNote = { via: "chat", key: "c_1" };
const TOKEN: AgentNote = { via: "mcp", key: "t_1", name: "Laptop" };

let n = 0;
/** An empty page titled "First", with `ann` and `ben` in its workspace, held at an epoch. */
async function place() {
  const ws = `w_a${++n}`;
  const [ann, ben, page] = [`ann_a${n}`, `ben_a${n}`, `page_a${n}`];
  await memberRow(pool, ann, "owner", ws);
  await memberRow(pool, ben, "member", ws);
  await pageRow(pool, page, ws);
  await pool.query("UPDATE app.page SET title = 'First' WHERE id = $1", [page]);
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
    /** Adds a paragraph as a person, and stores it. */
    write: async (author: string, text: string) => {
      addParagraph(doc, text);
      await append(pool, page, epoch, changes.at(-1)!, { author, spans: [] });
    },
    /** Adds a paragraph as an agent working for `author`, and stores it. */
    agent: async (author: string, text: string, agent: AgentNote = CHAT) => {
      const snapshot = Y.encodeStateAsUpdate(doc);
      addParagraph(doc, text);
      return append(pool, page, epoch, changes.at(-1)!, { author, spans: [], before: { kind: "agent", snapshot, agent } });
    },
    compact: () => compact(pool, page, epoch, () => Y.encodeStateAsUpdate(doc)),
  };
}
/** Moves everything stored about the page back in time. */
async function pass(page: string, ms: number) {
  await pool.query("UPDATE page_bodies.page_body SET compacted_at = compacted_at - make_interval(secs => $2::double precision / 1000) WHERE page_id = $1", [page, ms]);
  await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - make_interval(secs => $2::double precision / 1000) WHERE page_id = $1", [page, ms]);
}
const texts = (snapshot: Uint8Array): string[] => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  const found: string[] = [];
  yDocToDoc(doc).forEach((b) => void found.push(b.textContent.replace("text of ", "")));
  return found;
};
/** What's kept, oldest first: its kind, who edited, its blocks and, for an agent's, how it was reached. */
const kept = async (page: string) => (await history(pool, page)).map((v) => [v.kind, v.authors, texts(v.snapshot), ...(v.kind === "agent" ? [v.note] : [])]);

async function start(options: Partial<ServerOptions> = {}) {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5, mentionQuietMs: 20, ...options });
  servers.push(server);
  return server;
}
async function open(server: PageServer, page: string, who: string, agent?: AgentNote) {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  const handle = socket.open(page, agent === undefined ? token(who) : issueToken({ sub: who, name: "Agent" }, { secret: DEV_SECRET, page, keep: "agent", agent }));
  await until(() => handle.status === "open", `${page} to open for ${who}`);
  return handle;
}
const json = (...lines: string[]) => ({ type: "doc", content: lines.map((l) => ({ type: "paragraph", attrs: { id: `b-${l}` }, content: [{ type: "text", text: l }] })) });

describe("positive", () => {
  it("lets an agent make several changes a minute to an ordinary page, on a budget apart from its person's", async () => {
    const p = await place();
    // The person's own budget is smaller than what these changes keep: the agent's own takes them.
    const server = await start({ writeLimit: { bytes: 200_000, updates: 3_000, windowMs: 60_000, blockMs: 60_000 } });
    const other = await open(server, p.page, p.ben);
    addParagraph(other.doc, "w".repeat(50_000));
    await until(() => other.saved, "the long paragraph to be saved");
    const lines = ["start"];
    for (let i = 0; i < 6; i++) {
      const agent = await open(server, p.page, p.ann, TOKEN);
      lines.push(`step ${i}`);
      replaceBody(agent.doc, json(...lines), "agent");
      await until(() => agent.saved, `the agent's change ${i} to be saved`);
      agent.close();
    }
    expect((await kept(p.page)).filter(([kind]) => kind === "agent").length).toBeGreaterThan(0);
  }, 20_000);

  it("keeps what people typed, then the page after the agent's change, live for whoever has it open", async () => {
    const p = await place();
    const server = await start();
    const other = await open(server, p.page, p.ben);
    addParagraph(other.doc, "draft");
    await until(() => other.saved, "the draft to be saved");
    const agent = await open(server, p.page, p.ann, TOKEN);
    expect(await kept(p.page)).toEqual([]);
    replaceBody(agent.doc, json("draft", "added"), "agent");
    await until(() => agent.saved, "the agent's change to be saved");
    await until(() => other.doc.getXmlFragment(BODY).toString().includes("added"), "the other editor to see it");
    expect(await kept(p.page)).toEqual([
      ["edits", [p.ben], ["draft"]],
      ["agent", [p.ann], ["draft", "added"], TOKEN],
    ]);
  });

  it("restoring the version before an agent's change undoes it, and keeps the agent's page as a version", async () => {
    const p = await place();
    const server = await start();
    const other = await open(server, p.page, p.ben);
    addParagraph(other.doc, "draft");
    await until(() => other.saved, "the draft to be saved");
    const agent = await open(server, p.page, p.ann, TOKEN);
    replaceBody(agent.doc, json("draft", "added by the agent"), "agent");
    await until(() => agent.saved, "the agent's change to be saved");
    // The version before the agent's: as the history panel's Restore does, its page goes in as a restore.
    const before = (await history(pool, p.page)).find((v) => v.kind === "edits")!;
    const was = new Y.Doc();
    Y.applyUpdate(was, before.snapshot);
    const socket = new PageSocket(server.url);
    sockets.push(socket);
    const restoring = socket.open(p.page, issueToken({ sub: p.ann, name: "Ann" }, { secret: DEV_SECRET, page: p.page, keep: "restore" }));
    await until(() => restoring.status === "open", "the restore to open");
    replaceBody(restoring.doc, yDocToDoc(was).toJSON(), "restore");
    await until(() => restoring.saved, "the restore to be saved");
    await until(() => !other.doc.getXmlFragment(BODY).toString().includes("added by the agent"), "the other editor to lose the agent's words");
    expect(await storedText(pool, p.page)).not.toContain("added by the agent");
    expect(await storedText(pool, p.page)).toContain("draft");
    expect((await kept(p.page)).map((v) => [v[0], v[2]])).toEqual([
      ["edits", ["draft"]],
      ["agent", ["draft", "added by the agent"]],
      ["restore", ["draft", "added by the agent"]],
    ]);
  });

  it("makes one version of an agent's changes through one chat within the interval", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    await p.agent(p.ann, "two");
    await p.agent(p.ann, "three");
    expect(await kept(p.page)).toEqual([["agent", [p.ann], ["three", "two", "one"], CHAT]]);
  });

  it("lists and reads an agent's version with how it was reached, and never the chat's or token's key", async () => {
    const p = await place();
    await p.agent(p.ann, "one", TOKEN);
    const [version] = await listVersions(pool, p.page, { limit: 5 });
    expect(version).toMatchObject({ kind: "agent", title: "First", authors: [p.ann], agent: { via: "mcp", name: "Laptop" } });
    expect(JSON.stringify(version)).not.toContain("t_1");
    const read = await readVersion(pool, p.page, version!.id);
    expect(read?.agent).toEqual({ via: "mcp", name: "Laptop" });
    await p.agent(p.ann, "two", { via: "chat", key: "c_9" });
    expect((await listVersions(pool, p.page, { limit: 5 }))[0]?.agent).toEqual({ via: "chat", name: null });
  });

  it("closes off what someone typed between two of an agent's changes, so the agent's are two versions", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    await p.write(p.ben, "typed");
    await p.agent(p.ann, "two");
    expect(await kept(p.page)).toEqual([
      ["agent", [p.ann], ["one"], CHAT],
      ["edits", [p.ben], ["typed", "one"]],
      ["agent", [p.ann], ["two", "typed", "one"], CHAT],
    ]);
  });
});

describe("negative", () => {
  it("keeps out an agent whose edits keep being refused, but not its person", async () => {
    const p = await place();
    const server = await start({ rejectLimit: { max: 2, windowMs: 60_000, blockMs: 60_000 } });
    for (let i = 0; i < 2; i++) {
      const agent = await open(server, p.page, p.ann, TOKEN);
      agent.doc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
      await until(() => agent.status === "rejected", `refusal ${i}`);
      agent.close();
    }
    const socket = new PageSocket(server.url);
    sockets.push(socket);
    const kept = socket.open(p.page, issueToken({ sub: p.ann, name: "Agent" }, { secret: DEV_SECRET, page: p.page, keep: "agent", agent: TOKEN }));
    await until(() => kept.status === "blocked", "the agent to be kept out");
    const own = await open(server, p.page, p.ann);
    expect(own.status).toBe("open");
  }, 15_000);

  it("counts the page an agent's change keeps against the agent's budget, keeping out the agent but not its person", async () => {
    const p = await place();
    const server = await start({ writeLimit: { bytes: 1_000_000, updates: 1_000, windowMs: 60_000, blockMs: 60_000, agentBytes: 20_000 } });
    const other = await open(server, p.page, p.ben);
    addParagraph(other.doc, "z".repeat(8_000));
    await until(() => other.saved, "the long paragraph to be saved");
    const own = await open(server, p.page, p.ann);
    const agent = await open(server, p.page, p.ann, TOKEN);
    replaceBody(agent.doc, json("short"), "agent");
    // The page before and after is twice its size: past the agent's budget.
    await until(() => agent.status === "blocked", "the agent to be kept out");
    expect(await kept(p.page)).toEqual([]);
    // The person's own editor stays open and still saves.
    expect([own.status, other.status]).toEqual(["open", "open"]);
    addParagraph(own.doc, "still typing");
    await until(() => own.saved, "the person's own edit to be saved");
  }, 15_000);

  it("tells nobody about mentions an agent writes, though the person it works for could have", async () => {
    const p = await place();
    const server = await start();
    const told = async () => (await pool.query("SELECT 1 FROM app.notification WHERE page_id = $1", [p.page])).rowCount;
    const agent = await open(server, p.page, p.ann, CHAT);
    const mention = (id: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "mention", attrs: { kind: "user", targetId: p.ben } }] });
    replaceBody(agent.doc, { type: "doc", content: [mention("b1")] }, "agent");
    await until(async () => (await pool.query("SELECT 1 FROM app.page_mention WHERE page_id = $1", [p.page])).rowCount === 1, "the mention to be looked at");
    expect(await told()).toBe(0);
    // The same person writing it themselves tells Ben.
    const own = await open(server, p.page, p.ann);
    replaceBody(own.doc, { type: "doc", content: [mention("b1"), mention("b2")] }, "own");
    await until(async () => (await told()) === 1, "the person's own mention to be told");
  });

  it("doesn't gather changes from another chat, another token, or a token and a chat with the same key", async () => {
    const p = await place();
    await p.agent(p.ann, "one", CHAT);
    await p.agent(p.ann, "two", { via: "chat", key: "c_2" });
    await p.agent(p.ann, "three", { via: "mcp", key: "c_2" });
    await p.agent(p.ann, "four", TOKEN);
    expect((await kept(p.page)).map((v) => v[3])).toEqual([CHAT, { via: "chat", key: "c_2" }, { via: "mcp", key: "c_2" }, TOKEN]);
  });

  it("doesn't gather one person's agent changes into another's, even through a chat with the same key", async () => {
    const p = await place();
    await p.agent(p.ann, "ann's", CHAT);
    await p.agent(p.ben, "ben's", CHAT);
    const versions = await kept(p.page);
    expect(versions.map((v) => v[1])).toEqual([[p.ann], [p.ben]]);
    // Ann's version is the page as her agent left it.
    expect(versions.map((v) => v[2])).toEqual([["ann's"], ["ben's", "ann's"]]);
  });

  it("keeps neither version nor change when the page has moved to another process", async () => {
    const p = await place();
    await p.write(p.ben, "typed");
    await acquire(pool, p.page);
    await expect(p.agent(p.ann, "two")).rejects.toThrow(Fenced);
    expect(await history(pool, p.page)).toEqual([]);
    expect(await storedText(pool, p.page)).not.toContain("two");
  });

  it("stores no agent change whose version couldn't be kept", async () => {
    const p = await place();
    await pool.query(`CREATE FUNCTION page_bodies.refuse_a${n}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no version'; END $$`);
    await pool.query(`CREATE TRIGGER refuse_a${n} BEFORE INSERT ON page_bodies.page_history FOR EACH ROW WHEN (NEW.kind = 'agent' AND NEW.page_id = '${p.page}') EXECUTE FUNCTION page_bodies.refuse_a${n}()`);
    await expect(p.agent(p.ann, "one")).rejects.toThrow("no version");
    expect(await storedText(pool, p.page)).not.toContain("one");
    await pool.query(`DROP TRIGGER refuse_a${n} ON page_bodies.page_history`);
  });
});

describe("edge cases", () => {
  it("starts a new version once the interval has passed since the agent's last change", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    await pass(p.page, HISTORY_INTERVAL_MS + 1_000);
    await p.agent(p.ann, "two");
    expect((await kept(p.page)).map((v) => v[2])).toEqual([["one"], ["two", "one"]]);
  });

  it("keeps changes gathered for as long as the agent keeps writing, each less than the interval after the last", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    await pass(p.page, HISTORY_INTERVAL_MS - 60_000);
    await p.agent(p.ann, "two");
    await pass(p.page, HISTORY_INTERVAL_MS - 60_000);
    await p.agent(p.ann, "three");
    expect((await kept(p.page)).map((v) => v[2])).toEqual([["three", "two", "one"]]);
  });

  it("a compaction after an agent's change owes nothing, so the next change still joins its version", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    expect((await p.compact()).historyTaken).toBe(false);
    expect((await pool.query("SELECT unkept_authors FROM page_bodies.page_body WHERE page_id = $1", [p.page])).rows).toEqual([{ unkept_authors: null }]);
    await p.agent(p.ann, "two");
    expect((await kept(p.page)).map((v) => v[2])).toEqual([["two", "one"]]);
  });

  it("what someone typed after an agent's change and compacted is kept before the agent's next", async () => {
    const p = await place();
    await p.agent(p.ann, "one");
    await p.write(p.ben, "typed");
    await p.compact();
    await p.agent(p.ann, "two");
    expect(await kept(p.page)).toEqual([
      ["agent", [p.ann], ["one"], CHAT],
      ["edits", [p.ben], ["typed", "one"]],
      ["agent", [p.ann], ["two", "typed", "one"], CHAT],
    ]);
  });

  it("an agent writing on a page left as it was made keeps only its own version, with the page's title then", async () => {
    const p = await place();
    await pool.query("UPDATE app.page SET title = 'Renamed' WHERE id = $1", [p.page]);
    await p.agent(p.ann, "one");
    await pool.query("UPDATE app.page SET title = 'Again' WHERE id = $1", [p.page]);
    await p.agent(p.ann, "two");
    expect((await history(pool, p.page)).map((v) => [v.kind, v.title, v.authors])).toEqual([["agent", "Again", [p.ann]]]);
  });

  it("an agent's change with nobody named keeps its version with no authors", async () => {
    const p = await place();
    const snapshot = Y.encodeStateAsUpdate(p.doc);
    addParagraph(p.doc, "one");
    await append(pool, p.page, p.epoch, Y.encodeStateAsUpdate(p.doc), { author: null, spans: [], before: { kind: "agent", snapshot, agent: CHAT } });
    expect(await kept(p.page)).toEqual([["agent", [], ["one"], CHAT]]);
  });
});
