import { ACCESS_CHANNEL, notifyAccess } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { AUDIENCE, DEV_SECRET, issueToken, LINK_AUDIENCE, LINK_VIEWER_NAME } from "@workspace/tokens";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { linkViewAccess, loadLinkAccess, memberAccess } from "./access.ts";
import { PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, bodyText, memberRow, pageRow, sleep, storedText, token, until } from "./harness.ts";
import { startPageServer, TOO_MANY, type PageServer, type ServerOptions } from "./server.ts";

/**
 * Read-only links' viewers on apps/sync (docs/design/m2-sync.md, "Read-only links"; M2 PR 12b). A link's sync token
 * names the link, not a person. Its connections are read-only, open only the linked page and the pages under it,
 * send and receive no presence, are capped per page, and close when the link, its page or the workspace's switch
 * changes.
 */

const db = await testDatabase();
const pool = db.pool;
let n = 0;
const newId = (prefix: string) => `${prefix}_${process.pid}_${++n}`;

const servers: PageServer[] = [];
const sockets: PageSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop();
});
afterAll(() => db.drop());

async function serve(options: Partial<ServerOptions> = {}): Promise<PageServer> {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), linkAccess: linkViewAccess(pool), retryBaseMs: 5, listenRetryMs: 50, ...options });
  servers.push(server);
  return server;
}

const linkToken = (linkId: string, { lifetimeS = 600, secret = DEV_SECRET, audience = LINK_AUDIENCE, now = Date.now() } = {}) =>
  issueToken({ sub: linkId, name: LINK_VIEWER_NAME }, { secret, audience, lifetimeS, now });

function open(server: PageServer, pageId: string, bearer: string): PageHandle {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(pageId, bearer);
}
async function opened(server: PageServer, pageId: string, bearer: string, label = "the viewer opens the page"): Promise<PageHandle> {
  const h = open(server, pageId, bearer);
  await until(() => h.status === "open", label);
  return h;
}
async function denied(server: PageServer, pageId: string, bearer: string): Promise<PageHandle> {
  const h = open(server, pageId, bearer);
  await until(() => h.status !== "connecting", "the server answers");
  return h;
}

/**
 * A workspace with an owner, a page `top` with `child` under it and a `sibling` beside it, and a live link on `top`
 * made by the owner.
 */
async function linked(): Promise<{ ws: string; owner: string; top: string; child: string; sibling: string; link: string }> {
  const ws = newId("w_link");
  const owner = newId("u_owner");
  const [top, child, sibling] = [newId("p_top"), newId("p_child"), newId("p_sibling")];
  await memberRow(pool, owner, "owner", ws);
  for (const id of [top, sibling]) await pageRow(pool, id, ws);
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) VALUES ($1, $2, $3, 'a')", [child, ws, top]);
  const link = newId("l");
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [link, top, ws, owner]);
  await pool.query("INSERT INTO app.page_link_token (link_id, token_hash) VALUES ($1, $2)", [link, createHash("sha256").update(randomBytes(32)).digest("hex")]);
  return { ws, owner, top, child, sibling, link };
}

describe("positive", () => {
  it("opens the linked page and the pages under it read-only, and follows members' edits live", async () => {
    const { owner, top, child, link } = await linked();
    const server = await serve();
    const editor = await opened(server, top, token(owner), "the owner opens the page");
    addParagraph(editor.doc, "b_before");
    await until(() => editor.saved, "the owner's edit is saved");

    const viewer = await opened(server, top, linkToken(link));
    expect(viewer.readOnly).toBe(true);
    expect(bodyText(viewer.doc)).toContain("b_before");
    addParagraph(editor.doc, "b_live");
    await until(() => bodyText(viewer.doc).includes("b_live"), "the viewer sees the new paragraph");

    const below = await opened(server, child, linkToken(link), "the viewer opens a page under the linked one");
    expect(below.readOnly).toBe(true);
  });

  it("sends a link's viewer nobody's presence, and nobody the viewer's", async () => {
    const { owner, top, link } = await linked();
    const server = await serve();
    const member = await opened(server, top, token(owner), "the owner opens the page");
    member.provider.setAwarenessField("cursor", { at: 1 });
    const viewer = await opened(server, top, linkToken(link));
    viewer.provider.setAwarenessField("cursor", { at: 2 });
    // Something that does reach the viewer after the presence was sent: a document update.
    addParagraph(member.doc, "b_after");
    await until(() => bodyText(viewer.doc).includes("b_after"), "the viewer gets the later update");
    await sleep(100);
    expect([...viewer.provider.awareness!.getStates().keys()]).toEqual([viewer.doc.clientID]);
    expect(member.provider.awareness!.getStates().has(viewer.doc.clientID)).toBe(false);
  });

  it("closes viewers when the link is revoked, even on a page under the linked one", async () => {
    const { top, child, link } = await linked();
    const server = await serve();
    const onTop = await opened(server, top, linkToken(link));
    const below = await opened(server, child, linkToken(link));
    await pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [link]);
    // apps/server names the link's own page (M2 PR 12a), not the page the viewer has open.
    await notifyAccess(pool, { pages: [top] });
    await until(() => onTop.status === "revoked" && below.status === "revoked", "both viewers close");
    expect(onTop.purged && below.purged).toBe(true);
    expect((await denied(server, child, linkToken(link))).status).toBe("denied");
  });

  it("closes viewers, on the linked page and under it, when the link's maker is removed, at the notice naming them", async () => {
    const { ws, owner, top, child, link } = await linked();
    const server = await serve();
    const onTop = await opened(server, top, linkToken(link));
    const below = await opened(server, child, linkToken(link));
    await memberRow(pool, owner, "owner", ws, true);
    // What apps/server sends for a change to someone's membership: their id, no page.
    await notifyAccess(pool, { users: [owner] });
    await until(() => onTop.status === "revoked" && below.status === "revoked", "both viewers close without sending anything");
    expect(onTop.purged && below.purged).toBe(true);
  });

  it("closes viewers when links are switched off for the workspace, and lets them in again when switched on", async () => {
    const { ws, top, link } = await linked();
    const server = await serve();
    const viewer = await opened(server, top, linkToken(link));
    await pool.query("UPDATE app.workspace SET links_enabled = false WHERE id = $1", [ws]);
    await notifyAccess(pool, { workspace: ws });
    await until(() => viewer.status === "revoked", "the viewer closes");
    expect((await denied(server, top, linkToken(link))).status).toBe("denied");
    await pool.query("UPDATE app.workspace SET links_enabled = true WHERE id = $1", [ws]);
    await opened(server, top, linkToken(link), "a viewer opens again once links are back on");
  });
});

describe("negative", () => {
  it("refuses a sibling page, another workspace's page, and a page that doesn't exist", async () => {
    const { sibling, link } = await linked();
    const other = await linked();
    const server = await serve();
    for (const pageId of [sibling, other.top, newId("p_none")]) {
      const h = await denied(server, pageId, linkToken(link));
      expect(h.status).toBe("denied");
      expect(h.reason).toMatch(/^4403/);
    }
  });

  it("refuses a revoked, unknown or switched-off link, a trashed or Private page, and a link whose maker left", async () => {
    const server = await serve();
    const cases: Array<(l: Awaited<ReturnType<typeof linked>>) => Promise<unknown>> = [
      (l) => pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [l.link]),
      (l) => pool.query("DELETE FROM app.page_link WHERE id = $1", [l.link]),
      (l) => pool.query("UPDATE app.workspace SET links_enabled = false WHERE id = $1", [l.ws]),
      (l) => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [l.top]),
      (l) => pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [l.top, l.owner]),
      (l) => memberRow(pool, l.owner, "owner", l.ws, true),
      (l) => memberRow(pool, l.owner, "guest", l.ws),
    ];
    for (const change of cases) {
      const l = await linked();
      await change(l);
      const h = await denied(server, l.top, linkToken(l.link));
      expect(h.status).toBe("denied");
      expect(h.reason).toMatch(/^4403/);
    }
  });

  it("refuses a write over a link and keeps the page as it was", async () => {
    const { owner, top, link } = await linked();
    const server = await serve();
    const member = await opened(server, top, token(owner), "the owner opens the page");
    addParagraph(member.doc, "b_kept");
    await until(() => member.saved, "the owner's edit is saved");
    const viewer = await opened(server, top, linkToken(link));
    addParagraph(viewer.doc, "b_forged");
    await until(() => viewer.status !== "open", "the server stops the viewer's write");
    await sleep(100);
    expect(await storedText(pool, top)).toContain("b_kept");
    expect(await storedText(pool, top)).not.toContain("b_forged");
    expect(bodyText(member.doc)).not.toContain("b_forged");
  });

  it("refuses link tokens where links aren't served, signed with another secret, or passed off as a person's", async () => {
    const { owner, top, link } = await linked();
    const plain = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool) });
    servers.push(plain);
    expect((await denied(plain, top, linkToken(link))).reason).toMatch(/^4401/);
    const server = await serve();
    expect((await denied(server, top, linkToken(link, { secret: `${DEV_SECRET}-other` }))).reason).toMatch(/^4401/);
    // A person's token with the link's id as its user is a person's token, and that person isn't a member.
    expect((await denied(server, top, token(link))).reason).toMatch(/^4403/);
    // And a link token naming a person opens nothing for them.
    expect((await denied(server, top, linkToken(owner))).reason).toMatch(/^4403/);
    // A person's expired token is refused for its own reason, not retried as a link's.
    expect((await denied(server, top, token(owner, 60, { now: Date.now() - 120_000 }))).reason).toBe("4401 expired");
    expect((await denied(server, top, linkToken(link, { lifetimeS: 60, now: Date.now() - 120_000 }))).reason).toBe("4401 expired");
  });

  it("refuses with 4401 a person's or a link's token signed the way it was before M7 PR 6f, with the secret itself", async () => {
    const { owner, top, link } = await linked();
    const server = await serve();
    /** As issueToken signed before each audience had its own key: HMAC with the secret as is. */
    const old = (sub: string, aud: string) => {
      const iat = Math.floor(Date.now() / 1000);
      const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "m1" })).toString("base64url");
      const p = Buffer.from(JSON.stringify({ sub, name: "Old", aud, iat, exp: iat + 600 })).toString("base64url");
      return `${h}.${p}.${createHmac("sha256", DEV_SECRET).update(`${h}.${p}`).digest("base64url")}`;
    };
    expect((await denied(server, top, old(owner, AUDIENCE))).reason).toBe("4401 bad signature");
    expect((await denied(server, top, old(link, LINK_AUDIENCE))).reason).toBe("4401 bad signature");
  });

  it("drops presence a link's viewer sends, even forged with a user's name", async () => {
    const { owner, top, link } = await linked();
    const server = await serve();
    const member = await opened(server, top, token(owner), "the owner opens the page");
    const viewer = await opened(server, top, linkToken(link));
    viewer.provider.setAwarenessField("user", { id: owner, name: "Owner" });
    addParagraph(member.doc, "b_marker");
    await until(() => bodyText(viewer.doc).includes("b_marker"), "traffic flows both ways");
    await sleep(100);
    expect(member.provider.awareness!.getStates().has(viewer.doc.clientID)).toBe(false);
  });
});

describe("edge cases", () => {
  it("lets exactly the cap of viewers onto a page, refuses one more with 4429, and lets one in when another leaves", async () => {
    const { top, child, link } = await linked();
    const server = await serve({ maxLinkViewers: 2 });
    const first = await opened(server, top, linkToken(link));
    await opened(server, top, linkToken(link));
    const third = await denied(server, top, linkToken(link));
    expect(third.status).toBe("blocked");
    expect(third.reason).toMatch(new RegExp(`^${TOO_MANY}`));
    // The cap is per page: the page under it has room.
    await opened(server, child, linkToken(link), "a viewer opens the page under it");
    first.close();
    await sleep(200);
    await opened(server, top, linkToken(link), "a viewer takes the freed place");
  });

  it("lets only the cap in when viewers arrive together, checking again once the page has loaded", async () => {
    const { top, link } = await linked();
    const slow = linkViewAccess(pool);
    const server = await serve({ maxLinkViewers: 1, linkAccess: async (l, p) => (await sleep(150), slow(l, p)) });
    const both = [open(server, top, linkToken(link)), open(server, top, linkToken(link))];
    // The one closed after loading tries again and is refused at the door.
    await until(() => both.some((h) => h.status === "blocked"), "one of them is refused");
    await sleep(300);
    expect(both.map((h) => h.status).sort()).toEqual(["blocked", "open"]);
    expect(both.find((h) => h.status === "blocked")!.reason).toMatch(new RegExp(`^${TOO_MANY}`));
  });

  it("checks a viewer again at its next message after a notice that didn't name its page", async () => {
    const { top, link } = await linked();
    const server = await serve();
    const viewer = await opened(server, top, linkToken(link));
    await pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [link]);
    await notifyAccess(pool, { pages: [newId("p_elsewhere")] });
    await sleep(200);
    expect(viewer.status).toBe("open");
    viewer.provider.forceSync();
    await until(() => viewer.status === "revoked", "the viewer's next message finds the link revoked");
  });

  it("leaves viewers open at a notice naming someone else, without checking them", async () => {
    const { ws, top, link } = await linked();
    const other = newId("u_other");
    await memberRow(pool, other, "admin", ws);
    let checks = 0;
    const check = linkViewAccess(pool);
    const server = await serve({ linkAccess: (l, p) => (checks++, check(l, p)) });
    const viewer = await opened(server, top, linkToken(link));
    const before = checks;
    await notifyAccess(pool, { users: [other] });
    await sleep(200);
    expect([viewer.status, checks - before]).toEqual(["open", 0]);
    // Notices do arrive: one naming the page checks the viewer.
    await notifyAccess(pool, { pages: [top] });
    await until(() => checks > before, "a notice naming the page checks the viewer");
    expect(viewer.status).toBe("open");
  });

  it("checks a viewer again when a notice lands while its page loads", async () => {
    const { top, link } = await linked();
    const check = linkViewAccess(pool);
    let first = true;
    const server = await serve({
      linkAccess: async (l, p) => {
        const answer = await check(l, p);
        if (first) {
          first = false;
          // Revoked after the check answered, before the connection is in the list a notice would reach.
          await pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [link]);
          await notifyAccess(pool, { pages: [newId("p_elsewhere")] });
          await sleep(150);
        }
        return answer;
      },
    });
    const viewer = open(server, top, linkToken(link));
    await until(() => viewer.status === "revoked" || viewer.status === "denied", "the viewer is closed");
  });

  it("follows a link handed to a new maker: the old maker's notice leaves its viewers open, the new one's closes them", async () => {
    const { ws, owner, top, link } = await linked();
    const heir = newId("u_heir");
    await memberRow(pool, heir, "admin", ws);
    const server = await serve();
    const viewer = await opened(server, top, linkToken(link));
    // As deleting an account does: its links pass to an admin, and the link's own page is named.
    await pool.query("UPDATE app.page_link SET created_by = $2 WHERE id = $1", [link, heir]);
    await notifyAccess(pool, { pages: [top] });
    await sleep(200);
    // The old maker made a guest no longer concerns the link: its notice leaves the viewer as it was.
    await memberRow(pool, owner, "guest", ws);
    await notifyAccess(pool, { users: [owner] });
    await sleep(200);
    expect(viewer.status).toBe("open");
    await memberRow(pool, heir, "guest", ws);
    await notifyAccess(pool, { users: [heir] });
    await until(() => viewer.status === "revoked", "the viewer closes once the new maker can't make links");
  });

  it("closes a viewer when its token expires", async () => {
    const { top, link } = await linked();
    const server = await serve();
    const viewer = await opened(server, top, linkToken(link, { lifetimeS: 2 }));
    await until(() => viewer.status === "expired", "the viewer's token runs out", 5_000);
  });

  it("closes a viewer on a page moved out from under the linked one, and keeps one a notice doesn't concern", async () => {
    const { top, child, sibling, link } = await linked();
    const server = await serve();
    const onTop = await opened(server, top, linkToken(link));
    const below = await opened(server, child, linkToken(link));
    await notifyAccess(pool, { pages: [newId("p_elsewhere")] });
    await pool.query("UPDATE app.page SET parent_id = $2 WHERE id = $1", [child, sibling]);
    await notifyAccess(pool, { pages: [child] });
    await until(() => below.status === "revoked", "the viewer of the moved page closes");
    expect(onTop.status).toBe("open");
  });

  it("checks viewers again after the listener reconnects, catching a revocation it missed", async () => {
    const { top, link } = await linked();
    const server = await serve();
    const viewer = await opened(server, top, linkToken(link));
    const { rows } = await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = $1", [`LISTEN ${ACCESS_CHANNEL}`]);
    await pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [link]);
    await pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
    await until(() => viewer.status === "revoked", "the viewer closes once the listener is back");
  });

  it("answers a link's level and its page from the database, for any page", async () => {
    const { owner, top, child, sibling, link } = await linked();
    expect(await loadLinkAccess(pool, link, top)).toEqual({ level: "view", root: top, maker: owner });
    expect(await loadLinkAccess(pool, link, child)).toEqual({ level: "view", root: top, maker: owner });
    expect(await loadLinkAccess(pool, link, sibling)).toEqual({ level: "none", root: top, maker: owner });
    expect(await loadLinkAccess(pool, newId("l_none"), top)).toEqual({ level: "none", root: null, maker: null });
  });
});
