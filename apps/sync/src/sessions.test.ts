import { notifyAccess } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { memberAccess } from "./access.ts";
import { closeCode, PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, memberRow, pageRow, until } from "./harness.ts";
import { EXPIRED, startPageServer, type PageServer } from "./server.ts";

/**
 * A person's token names the browser session it came from (M7 PR 6b; docs/design/m7-6b-sessions.md), and apps/sync
 * closes that browser's connections when the session ends: signed out, ended from the list, ended by signing in
 * again, or by the operator. It closes with EXPIRED, so the app asks for a token, is refused, and goes to sign-in.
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

async function serve(): Promise<PageServer> {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5, listenRetryMs: 50 });
  servers.push(server);
  return server;
}

/** A member of a fresh workspace with a page, and a session of theirs that ends in `endsInS` seconds. */
async function person(endsInS = 3600): Promise<{ user: string; page: string; sid: string }> {
  const user = newId("u_ses");
  const ws = newId("w_ses");
  const page = newId("p_ses");
  await pageRow(pool, page, ws);
  await memberRow(pool, user, "member", ws);
  const sid = await sessionRow(user, endsInS);
  return { user, page, sid };
}
async function sessionRow(user: string, endsInS = 3600): Promise<string> {
  const sid = newId("s");
  await pool.query(`INSERT INTO auth."session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES ($1, now() + make_interval(secs => $2), $1 || '_token', now(), now(), $3)`, [sid, endsInS, user]);
  return sid;
}
const tokenFor = (user: string, sid?: string) => issueToken({ sub: user, name: "Sam" }, { secret: DEV_SECRET, lifetimeS: 600, ...(sid === undefined ? {} : { sid }) });

function open(server: PageServer, page: string, token: string): PageHandle {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(page, token);
}
async function opened(server: PageServer, page: string, token: string): Promise<PageHandle> {
  const h = open(server, page, token);
  await until(() => h.status === "open", "the page opens");
  return h;
}
const endSession = (sid: string) => pool.query('DELETE FROM auth."session" WHERE id = $1', [sid]);

describe("positive", () => {
  it("closes a connection with EXPIRED when its session ends, and leaves the person's other session open", async () => {
    const { user, page, sid } = await person();
    const other = await sessionRow(user);
    const server = await serve();
    const ended = await opened(server, page, tokenFor(user, sid));
    const kept = await opened(server, page, tokenFor(user, other));
    await endSession(sid);
    await notifyAccess(pool, { users: [user] });
    await until(() => ended.status === "expired", "the ended session's page closes");
    expect(closeCode(ended.reason ?? "")).toBe(EXPIRED);
    addParagraph(kept.doc, "still here");
    await until(() => kept.saved, "the other session still saves");
    expect(kept.status).toBe("open");
  });

  it("opens a page for a token whose session is live, and for one that names none", async () => {
    const { user, page, sid } = await person();
    const server = await serve();
    await opened(server, page, tokenFor(user, sid));
    // Tokens made on the server, for imports, restores and agents, have no browser session.
    await opened(server, page, tokenFor(user));
  });
});

describe("negative", () => {
  it("refuses to open a page with an ended session's token, an expired one's, or one naming another person's session", async () => {
    const { user, page, sid } = await person();
    const lapsed = await sessionRow(user, -1);
    const someone = await person();
    await endSession(sid);
    const server = await serve();
    for (const token of [tokenFor(user, sid), tokenFor(user, lapsed), tokenFor(user, someone.sid), tokenFor(user, "s_never")]) {
      const h = open(server, page, token);
      await until(() => h.status !== "connecting", "the open is answered");
      // Refused at the handshake, as any token is that the server won't take: the client says denied, with EXPIRED's code.
      expect([h.status, closeCode(h.reason ?? "")]).toEqual(["denied", EXPIRED]);
    }
  });
});

describe("edge cases", () => {
  it("keeps a connection whose session lives on through a notice, and one without a session through its end", async () => {
    const { user, page, sid } = await person();
    const gone = await sessionRow(user);
    const server = await serve();
    const live = await opened(server, page, tokenFor(user, sid));
    const serverMade = await opened(server, page, tokenFor(user));
    const witness = await opened(server, page, tokenFor(user, gone));
    // The notice re-checks all three; the ended one closing shows the check ran for the others too.
    await endSession(gone);
    await notifyAccess(pool, { users: [user] });
    await until(() => witness.status === "expired", "the ended session's page closes");
    addParagraph(live.doc, "still live");
    await until(() => live.saved, "the live session still saves");
    expect([live.status, serverMade.status]).toEqual(["open", "open"]);
    await endSession(sid);
    await notifyAccess(pool, { users: [user] });
    await until(() => live.status === "expired", "the ended session's page closes");
    addParagraph(serverMade.doc, "no session to end");
    await until(() => serverMade.saved, "the token without a session still saves");
  });

  it("closes a connection whose session ran out, at the next notice", async () => {
    const { user, page, sid } = await person();
    const server = await serve();
    const h = await opened(server, page, tokenFor(user, sid));
    await pool.query(`UPDATE auth."session" SET "expiresAt" = now() - interval '1 second' WHERE id = $1`, [sid]);
    await notifyAccess(pool, { users: [user] });
    await until(() => h.status === "expired", "the page closes once its session has run out");
  });
});
