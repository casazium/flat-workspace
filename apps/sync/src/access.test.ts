import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { workspaceAccess } from "./access.ts";
import { closeCode, PageSocket } from "./client.ts";
import { bodyText, pageRow, storedText, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";
import { logLength } from "./store.ts";
import { paragraph } from "./testkit.ts";

/** M1's access rule and first-open bodies, through a real server and Postgres (docs/design/m1-editor.md, PRs 3–4). */

const db = await testDatabase();
const pool = db.pool;
const access = workspaceAccess(pool);
let n = 0;
const newId = () => `p_access_${process.pid}_${++n}`;

const servers: PageServer[] = [];
const sockets: PageSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop();
});
afterAll(() => db.drop());

async function serve(): Promise<PageServer> {
  const server = await startPageServer({ pool, tokenSecret: DEV_SECRET, access, retryBaseMs: 5 });
  servers.push(server);
  return server;
}
function open(server: PageServer, id: string, t = token("alice")) {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(id, t);
}
const bodyRows = async (id: string) => (await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [id])).rowCount;

describe("positive", () => {
  it("lets a member edit a page of their workspace that isn't trashed", async () => {
    const id = newId();
    await pageRow(pool, id);
    expect(await access({ userId: "alice", workspaceId: "w_test" }, id)).toBe("edit");
  });

  it("creates the body on first open, through the server, and saves edits to it", async () => {
    const id = newId();
    await pageRow(pool, id);
    expect(await bodyRows(id)).toBe(0);
    const server = await serve();
    const h = open(server, id);
    await until(() => h.status === "open", "open");
    expect(await bodyRows(id)).toBe(1);
    expect(bodyText(h.doc)).toBe("");
    h.doc.transact(() => h.doc.getXmlFragment("body").insert(0, [paragraph("b_first", "first words")]));
    await until(() => h.saved, "saved");
    expect(await storedText(pool, id)).toContain("first words");
  });
});

describe("negative", () => {
  it("refuses a page of another workspace, a trashed page and a page that doesn't exist", async () => {
    const other = newId();
    const trashed = newId();
    await pageRow(pool, other, "w_other");
    await pageRow(pool, trashed, "w_test", true);
    const me = { userId: "alice", workspaceId: "w_test" };
    expect(await access(me, other)).toBe("none");
    expect(await access(me, trashed)).toBe("none");
    expect(await access(me, newId())).toBe("none");
  });

  it("denies the connection with 4403 and creates no body for a page the token's workspace doesn't own", async () => {
    const id = newId();
    await pageRow(pool, id, "w_other");
    const server = await serve();
    const h = open(server, id);
    await until(() => h.status === "denied", "denial");
    expect(closeCode(h.reason ?? "")).toBe(4403);
    expect(await bodyRows(id)).toBe(0);
  });

  it("denies a page that has no row at all, rather than creating a body for it", async () => {
    const id = newId();
    const server = await serve();
    const h = open(server, id);
    await until(() => h.status === "denied", "denial");
    expect(await bodyRows(id)).toBe(0);
  });
});

describe("edge cases", () => {
  it("opens an existing body without replacing it, and a second open doesn't create a second body", async () => {
    const id = newId();
    await pageRow(pool, id);
    const server = await serve();
    const a = open(server, id);
    await until(() => a.status === "open", "first open");
    a.doc.transact(() => a.doc.getXmlFragment("body").insert(0, [paragraph("b_kept", "kept")]));
    await until(() => a.saved, "saved");
    const b = open(server, id, token("bob"));
    await until(() => b.status === "open" && bodyText(b.doc).includes("kept"), "second open sees the text");
    expect(await bodyRows(id)).toBe(1);
    expect(await logLength(pool, id)).toBeGreaterThan(0);
  });

  it("refuses a page moved to the trash at the next open", async () => {
    const id = newId();
    await pageRow(pool, id);
    expect(await access({ userId: "alice", workspaceId: "w_test" }, id)).toBe("edit");
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [id]);
    expect(await access({ userId: "alice", workspaceId: "w_test" }, id)).toBe("none");
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [id]);
    expect(await access({ userId: "alice", workspaceId: "w_test" }, id)).toBe("edit");
  });

  it("matches the workspace exactly, not by prefix or case", async () => {
    const id = newId();
    await pageRow(pool, id, "w_test");
    expect(await access({ userId: "alice", workspaceId: "w_tes" }, id)).toBe("none");
    expect(await access({ userId: "alice", workspaceId: "W_TEST" }, id)).toBe("none");
  });
});
