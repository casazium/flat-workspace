import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadPageAccess, memberAccess } from "./access.ts";
import { closeCode, PageSocket } from "./client.ts";
import { bodyText, memberRow, pageRow, storedText, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";
import { logLength } from "./store.ts";
import { paragraph } from "./testkit.ts";

/**
 * Who may open a page's body, through packages/access, a real server and Postgres (docs/design/m2-sync.md, "Page
 * bodies"; M2 PR 6a), and first-open bodies (M1 plan, PRs 3–4). The token names only the user.
 */

const db = await testDatabase();
const pool = db.pool;
const access = memberAccess(pool);
let n = 0;
const newId = (prefix = "p_access") => `${prefix}_${process.pid}_${++n}`;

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
/** A page in a fresh workspace, and that workspace's id. */
async function freshPage(): Promise<{ ws: string; id: string }> {
  const ws = newId("w_access");
  const id = newId();
  await pageRow(pool, id, ws);
  return { ws, id };
}

describe("positive", () => {
  it("lets owners, admins and members edit a page of their workspace", async () => {
    const { ws, id } = await freshPage();
    for (const role of ["owner", "admin", "member"] as const) {
      const user = newId(`u_${role}`);
      await memberRow(pool, user, role, ws);
      expect(await access({ userId: user }, id), role).toBe("edit");
    }
  });

  it("creates the body on first open, through the server, and saves a member's edits to it", async () => {
    const { ws, id } = await freshPage();
    await memberRow(pool, "alice", "member", ws);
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

  it("gives one token every workspace its user is in", async () => {
    const a = await freshPage();
    const b = await freshPage();
    const user = newId("u_two");
    await memberRow(pool, user, "member", a.ws);
    await memberRow(pool, user, "admin", b.ws);
    const server = await serve();
    const t = token(user);
    const pa = open(server, a.id, t);
    const pb = open(server, b.id, t);
    await until(() => pa.status === "open" && pb.status === "open", "both open");
  });
});

describe("negative", () => {
  it("refuses guests (until sharing arrives), removed members, strangers and members of another workspace", async () => {
    const { ws, id } = await freshPage();
    const other = newId("w_other");
    const guest = newId("u_guest");
    const removed = newId("u_removed");
    const elsewhere = newId("u_elsewhere");
    await memberRow(pool, guest, "guest", ws);
    await memberRow(pool, removed, "member", ws, true);
    await memberRow(pool, elsewhere, "owner", other);
    for (const user of [guest, removed, elsewhere, newId("u_stranger")]) expect(await access({ userId: user }, id), user).toBe("none");
  });

  it("refuses a trashed page and a page that doesn't exist, even to its owner", async () => {
    const { ws } = await freshPage();
    const trashed = newId();
    await pageRow(pool, trashed, ws, true);
    await memberRow(pool, "owner_t", "owner", ws);
    expect(await access({ userId: "owner_t" }, trashed)).toBe("none");
    expect(await access({ userId: "owner_t" }, newId())).toBe("none");
  });

  it("denies the connection with 4403 and creates no body for someone who isn't a member", async () => {
    const { id } = await freshPage();
    const server = await serve();
    const h = open(server, id, token(newId("u_outsider")));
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
  it("opens an existing body without replacing it, and a second member's open doesn't create a second body", async () => {
    const { ws, id } = await freshPage();
    await memberRow(pool, "alice", "member", ws);
    await memberRow(pool, "bob", "member", ws);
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

  it("follows the page's trash state, the member's removal and return, and a change of role, at each open", async () => {
    const { ws, id } = await freshPage();
    const user = newId("u_changing");
    await memberRow(pool, user, "member", ws);
    expect(await access({ userId: user }, id)).toBe("edit");
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [id]);
    expect(await access({ userId: user }, id)).toBe("none");
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [id]);
    await memberRow(pool, user, "member", ws, true);
    expect(await access({ userId: user }, id)).toBe("none");
    await memberRow(pool, user, "member", ws);
    expect(await access({ userId: user }, id)).toBe("edit");
    await memberRow(pool, user, "guest", ws);
    expect(await access({ userId: user }, id)).toBe("none");
  });

  it("matches the user exactly, not by prefix or case", async () => {
    const { ws, id } = await freshPage();
    await memberRow(pool, "u_exact", "member", ws);
    expect(await access({ userId: "u_exac" }, id)).toBe("none");
    expect(await access({ userId: "U_EXACT" }, id)).toBe("none");
    expect(await access({ userId: "u_exact" }, id)).toBe("edit");
  });

  it("decides a deep page, and stops at a cycle or a parent in another workspace instead of looping or lending access", async () => {
    const { ws, id: root } = await freshPage();
    await memberRow(pool, "u_deep", "member", ws);
    let parent = root;
    for (let i = 0; i < 30; i++) {
      const child = newId();
      await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) VALUES ($1, $2, $3, 'a')", [child, ws, parent]);
      parent = child;
    }
    expect(await loadPageAccess(pool, "u_deep", parent)).toBe("edit");
    // Corrupt data the server never writes: a two-page cycle, and a parent in another workspace.
    const a = newId();
    const b = newId();
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ($1, $3, 'a'), ($2, $3, 'b')", [a, b, ws]);
    await pool.query("UPDATE app.page SET parent_id = $2 WHERE id = $1", [a, b]);
    await pool.query("UPDATE app.page SET parent_id = $2 WHERE id = $1", [b, a]);
    expect(await loadPageAccess(pool, "u_deep", a)).toBe("edit");
    const foreign = await freshPage();
    await memberRow(pool, "u_foreign", "owner", foreign.ws);
    const stray = newId();
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) VALUES ($1, $2, $3, 'a')", [stray, ws, foreign.id]);
    expect(await loadPageAccess(pool, "u_deep", stray)).toBe("edit");
    expect(await loadPageAccess(pool, "u_foreign", stray)).toBe("none");
  });
});
