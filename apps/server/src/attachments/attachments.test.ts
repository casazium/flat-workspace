import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET, issueToken, LINK_AUDIENCE, LINK_VIEWER_NAME } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";
import { ATTACHMENT_ID, fileUsed, saveAttachment } from "./attachments.ts";
import { DiskFiles, workspaceFolder } from "./files.ts";

/**
 * Attachments through the API (M4 PR 1; decision 0060): uploading to a page you may edit, reading through any page
 * access (members, guests, read-only links), the size limit and the workspace's quota, the headers that keep a file
 * from running as this site, and the sweep of files nothing uses.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const MAX = 1024;
const QUOTA = 4096;
const WS = "w_attach";
const OTHER_WS = "w_attach_other";
let root: string;
let files: DiskFiles;
let app: FastifyInstance;
let bare: FastifyInstance;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-attachments-"));
  files = new DiskFiles(root);
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: MAX, quotaBytes: QUOTA } });
  bare = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  await ensureWorkspaceOn(pool, WS, "Attachments");
  await ensureWorkspace(pool, OTHER_WS, "Other");
});
afterAll(async () => {
  await app.close();
  await bare.close();
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

type Call = (method: string, url: string, payload?: Buffer | object, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
let count = 0;
/** A browser signed in to an account that joined a workspace with a role (guests join as members, then are made guests). */
type Browser = { call: Call; userId: string; cookie: () => string };
async function signedIn(role: "owner" | "member" | "guest", workspace = WS, to: FastifyInstance = app): Promise<Browser> {
  const n = ++count;
  const ip = `10.8.0.${n}`;
  const email = `attach${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, headers = {}) => {
    const all: Record<string, string> = { "x-real-ip": ip, origin: ORIGIN, ...headers };
    if (jar.size > 0) all["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await to.inject({ method: method as "POST", url, headers: all, ...(payload === undefined ? {} : { payload }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const pair = line.split(";")[0]!;
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role: role === "guest" ? "member" : role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { name: `Person ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  if (role === "guest") await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
  return { call, userId, cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
}

let pageN = 0;
async function page(workspace = WS, trashed = false): Promise<string> {
  const id = `p_attach_${++pageN}`;
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, trashed_at) VALUES ($1, $2, $1, 'a', CASE WHEN $3 THEN now() END)", [id, workspace, trashed]);
  return id;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4, 5]);
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
let unique = 0;
/** Bytes no other test uploads, so the quota and dedupe see a new file. */
const fresh = (size = 16) => Buffer.concat([Buffer.from(`f${++unique}:`), Buffer.alloc(Math.max(0, size - `f${unique}:`.length), 7)]).subarray(0, size);
const upload = (call: Call, pageId: string, body: Buffer, name?: string, type = "application/octet-stream") =>
  call("POST", `/api/attachments?page=${encodeURIComponent(pageId)}${name === undefined ? "" : `&name=${encodeURIComponent(name)}`}`, body, { "content-type": type });
const stored = async (workspace = WS) => Number((await pool.query<{ b: string }>("SELECT app.workspace_attachment_bytes($1) AS b", [workspace])).rows[0]!.b);
const filesOn = async (workspace = WS) => {
  const dir = join(root, "files", workspaceFolder(workspace));
  const prefixes = (await readdir(dir).catch(() => [] as string[])).filter((p) => p !== "workspace");
  return (await Promise.all(prefixes.map((p) => readdir(join(dir, p))))).flat();
};
const temps = async () => readdir(join(root, "tmp")).catch(() => [] as string[]);
const linkFor = async (pageId: string, createdBy: string, workspace = WS) => {
  const id = `l_attach_${++pageN}`;
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [id, pageId, workspace, createdBy]);
  return { id, token: issueToken({ sub: id, name: LINK_VIEWER_NAME }, { secret: DEV_SECRET, audience: LINK_AUDIENCE }) };
};
const anonymous = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });

let owner: Browser;
let member: Browser;
beforeAll(async () => {
  owner = await signedIn("owner");
  member = await signedIn("member");
});

describe("positive", () => {
  it("stores a member's image on their page and serves it inline, with headers that keep it inert", async () => {
    const p = await page();
    const res = await upload(member.call, p, PNG, "diagram.png");
    expect(res.statusCode).toBe(201);
    const saved = res.json<{ id: string; size: number; mediaType: string; name: string }>();
    expect(saved).toMatchObject({ size: PNG.length, mediaType: "image/png", name: "diagram.png" });
    expect(saved.id).toMatch(ATTACHMENT_ID);
    const got = await member.call("GET", `/api/attachments/${saved.id}`);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(PNG)).toBe(true);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["content-length"]).toBe(String(PNG.length));
    expect(got.headers["content-disposition"]).toBe(`inline; filename="diagram.png"; filename*=UTF-8''diagram.png`);
    expect(got.headers["x-content-type-options"]).toBe("nosniff");
    expect(got.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(got.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(got.headers["cache-control"]).toBe("private, no-cache");
    // Another member reads it too: every member may read a workspace page.
    expect((await owner.call("GET", `/api/attachments/${saved.id}`)).statusCode).toBe(200);
  });

  it("answers an unchanged file with 304, and still checks access first", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    const first = await member.call("GET", `/api/attachments/${id}`);
    const again = await member.call("GET", `/api/attachments/${id}`, undefined, { "if-none-match": first.headers["etag"] as string });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [p]);
    expect((await member.call("GET", `/api/attachments/${id}`, undefined, { "if-none-match": first.headers["etag"] as string })).statusCode).toBe(404);
  });

  it("sends any other file, SVG and HTML included, as a download that can't render", async () => {
    const p = await page();
    const svg = (await upload(member.call, p, SVG, "logo.svg", "application/octet-stream")).json<{ id: string; mediaType: string }>();
    expect(svg.mediaType).toBe("application/octet-stream");
    const got = await member.call("GET", `/api/attachments/${svg.id}`);
    expect(got.headers["content-type"]).toBe("application/octet-stream");
    expect(got.headers["content-disposition"]).toMatch(/^attachment; /);
    const html = (await upload(member.call, p, Buffer.from("<html><script>x</script>"), "page.html")).json<{ mediaType: string }>();
    expect(html.mediaType).toBe("application/octet-stream");
  });

  it("keeps one copy of the same file uploaded twice, and counts it once", async () => {
    const p = await page();
    const q = await page();
    const body = fresh(100);
    const before = await stored();
    const filesBefore = (await filesOn()).length;
    const a = (await upload(member.call, p, body, "a.bin")).json<{ id: string }>();
    const b = (await upload(owner.call, q, body, "b.bin")).json<{ id: string }>();
    expect(a.id).not.toBe(b.id);
    expect(await stored()).toBe(before + 100);
    expect((await filesOn()).length).toBe(filesBefore + 1);
    expect((await member.call("GET", `/api/attachments/${b.id}`)).rawPayload.equals(body)).toBe(true);
  });

  it("lets a guest read what is shared with them, and edit-shared guests upload", async () => {
    const shared = await page();
    const guest = await signedIn("guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [shared, guest.userId]);
    const { id } = (await upload(owner.call, shared, fresh())).json<{ id: string }>();
    expect((await guest.call("GET", `/api/attachments/${id}`)).statusCode).toBe(200);
    expect((await upload(guest.call, shared, fresh())).statusCode).toBe(201);
  });

  it("lets a read-only link's viewer read files on the linked page and its subpages, by the link's token in a header", async () => {
    const top = await page();
    const sub = `p_attach_sub_${++pageN}`;
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, $3, 'sub', 'b')", [sub, WS, top]);
    const { id } = (await upload(member.call, sub, PNG)).json<{ id: string }>();
    const { token } = await linkFor(top, member.userId);
    const got = await anonymous(`/api/attachments/${id}`, { authorization: `Bearer ${token}` });
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(PNG)).toBe(true);
  });

  it("sweeps files nothing uses once their pages are deleted for good, and keeps the rest", async () => {
    const gone = await page();
    const kept = await page();
    const body = fresh(40);
    const other = fresh(41);
    await upload(member.call, gone, body);
    await upload(member.call, kept, other);
    await pool.query("DELETE FROM app.page WHERE id = $1", [gone]);
    const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const before = (await filesOn()).length;
    // The week a file waits unused is tested in backups/files.test.ts; here, any file nothing uses may go.
    const swept = await files.sweep(async (ws, hash, remove) => !(await fileUsed(pool, ws, hash)) && (await remove(), true), 24 * 60 * 60 * 1000, future);
    expect(swept).toBeGreaterThanOrEqual(1);
    expect((await filesOn()).length).toBe(before - swept);
    const keptRow = (await pool.query<{ id: string }>("SELECT id FROM app.attachment WHERE page_id = $1", [kept])).rows[0]!;
    expect((await member.call("GET", `/api/attachments/${keptRow.id}`)).statusCode).toBe(200);
  });
});

describe("negative", () => {
  it("refuses both routes without a session, and reading without one or a link", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    expect((await app.inject({ method: "POST", url: `/api/attachments?page=${p}`, payload: PNG, headers: { "content-type": "application/octet-stream" } })).statusCode).toBe(401);
    expect((await anonymous(`/api/attachments/${id}`)).statusCode).toBe(401);
  });

  it("refuses bodies a cross-site form could send, and JSON", async () => {
    const p = await page();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/json"]) {
      const res = await upload(member.call, p, Buffer.from(type === "application/json" ? "{}" : "a=b"), "x", type);
      expect(res.statusCode, type).toBe(415);
    }
  });

  it("refuses an upload to a page you may only view, can't see, or that is in another workspace", async () => {
    const shared = await page();
    const guest = await signedIn("guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [shared, guest.userId]);
    expect((await upload(guest.call, shared, fresh())).statusCode).toBe(403);
    expect((await upload(guest.call, await page(), fresh())).statusCode).toBe(404);
    expect((await upload(member.call, await page(OTHER_WS), fresh())).statusCode).toBe(404);
    expect((await upload(member.call, "p_missing", fresh())).statusCode).toBe(404);
    expect((await upload(member.call, await page(WS, true), fresh())).statusCode).toBe(404);
    expect(await temps()).toEqual([]);
  });

  it("refuses a file over the limit, whether its length is declared or not, and keeps nothing", async () => {
    const p = await page();
    const before = await stored();
    expect((await upload(member.call, p, fresh(MAX + 1))).statusCode).toBe(413);
    // Sent in chunks without a length: counted as it arrives.
    const { Readable } = await import("node:stream");
    const chunks = Readable.from([fresh(MAX), fresh(10)]);
    const res = await app.inject({
      method: "POST",
      url: `/api/attachments?page=${p}`,
      payload: chunks,
      headers: { "content-type": "application/octet-stream", "x-real-ip": "10.8.9.9", cookie: member.cookie() },
    });
    expect(res.statusCode).toBe(413);
    expect(await stored()).toBe(before);
    expect(await temps()).toEqual([]);
  });

  it("refuses a new file past the workspace's storage, and keeps nothing", async () => {
    const ws = "w_attach_full";
    await ensureWorkspace(pool, ws, "Full");
    const someone = await signedIn("member", ws);
    const p = await page(ws);
    for (let i = 0; i < QUOTA / MAX; i++) expect((await upload(someone.call, p, fresh(MAX))).statusCode).toBe(201);
    expect(await stored(ws)).toBe(QUOTA);
    const files = (await filesOn(ws)).length;
    const res = await upload(someone.call, p, fresh(1));
    expect(res.statusCode).toBe(413);
    expect(res.json<{ error: string }>().error).toMatch(/storage is full/);
    expect((await filesOn(ws)).length).toBe(files);
    expect(await temps()).toEqual([]);
  });

  it("hides an attachment from anyone who can't read its page: other workspaces, removed members, Private pages, the trash", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    const stranger = await signedIn("member", OTHER_WS);
    expect((await stranger.call("GET", `/api/attachments/${id}`)).statusCode).toBe(404);
    const leaving = await signedIn("member");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [WS, leaving.userId]);
    expect((await leaving.call("GET", `/api/attachments/${id}`)).statusCode).toBe(404);
    const guest = await signedIn("guest");
    expect((await guest.call("GET", `/api/attachments/${id}`)).statusCode).toBe(404);
    const mine = await page();
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [mine, member.userId]);
    const privateFile = (await upload(member.call, mine, fresh())).json<{ id: string }>();
    expect((await member.call("GET", `/api/attachments/${privateFile.id}`)).statusCode).toBe(200);
    expect((await owner.call("GET", `/api/attachments/${privateFile.id}`)).statusCode).toBe(404);
  });

  it("refuses a revoked link, a link to another page, and a token that isn't a link's", async () => {
    const linked = await page();
    const elsewhere = await page();
    const { id } = (await upload(member.call, elsewhere, fresh())).json<{ id: string }>();
    const link = await linkFor(linked, member.userId);
    expect((await anonymous(`/api/attachments/${id}`, { authorization: `Bearer ${link.token}` })).statusCode).toBe(404);
    const onPage = (await upload(member.call, linked, fresh())).json<{ id: string }>();
    await pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [link.id]);
    expect((await anonymous(`/api/attachments/${onPage.id}`, { authorization: `Bearer ${link.token}` })).statusCode).toBe(404);
    const personal = issueToken({ sub: member.userId, name: "Member" }, { secret: DEV_SECRET });
    expect((await anonymous(`/api/attachments/${onPage.id}`, { authorization: `Bearer ${personal}` })).statusCode).toBe(401);
    expect((await anonymous(`/api/attachments/${onPage.id}`, { authorization: "Basic abc" })).statusCode).toBe(401);
  });

  it("gives the same 404 for an id that is malformed, unknown, or whose file is missing", async () => {
    expect((await member.call("GET", "/api/attachments/not-an-id")).statusCode).toBe(404);
    expect((await member.call("GET", `/api/attachments/a_${"x".repeat(24)}`)).statusCode).toBe(404);
    const p = await page();
    const body = fresh(30);
    const { id } = (await upload(member.call, p, body)).json<{ id: string }>();
    const hash = (await pool.query<{ h: string }>("SELECT content_hash AS h FROM app.attachment WHERE id = $1", [id])).rows[0]!.h;
    await rm(join(root, "files", workspaceFolder(WS), hash.slice(0, 2), hash));
    expect((await member.call("GET", `/api/attachments/${id}`)).statusCode).toBe(404);
  });

  it("answers 503 when the server has no file store", async () => {
    const someone = await signedIn("member", WS, bare);
    expect((await upload(someone.call, await page(), fresh())).statusCode).toBe(503);
    expect((await someone.call("GET", `/api/attachments/a_${"y".repeat(24)}`)).statusCode).toBe(503);
  });

  it("needs the page in the query, and nothing else there", async () => {
    expect((await member.call("POST", "/api/attachments", fresh(), { "content-type": "application/octet-stream" })).statusCode).toBe(400);
    expect((await member.call("POST", `/api/attachments?page=${await page()}&other=1`, fresh(), { "content-type": "application/octet-stream" })).statusCode).toBe(400);
  });
});

describe("edge cases", () => {
  it("takes an empty file, and a file of exactly the limit", async () => {
    const p = await page();
    const empty = await upload(member.call, p, Buffer.alloc(0), "empty.txt");
    expect(empty.statusCode).toBe(201);
    expect(empty.json<{ size: number; mediaType: string }>()).toMatchObject({ size: 0, mediaType: "application/octet-stream" });
    expect((await member.call("GET", `/api/attachments/${empty.json<{ id: string }>().id}`)).rawPayload.length).toBe(0);
    expect((await upload(member.call, p, fresh(MAX))).statusCode).toBe(201);
  });

  it("keeps a file's name without its path or control characters, in full Unicode, and names a nameless one", async () => {
    const p = await page();
    const named = async (name?: string) => (await upload(member.call, p, fresh(), name)).json<{ id: string; name: string }>();
    expect((await named("../../etc/passwd")).name).toBe("passwd");
    expect((await named("C:\\Users\\me\\report.pdf")).name).toBe("report.pdf");
    expect((await named("a\u0000b\u202Ec\n.txt")).name).toBe("abc.txt");
    expect((await named()).name).toBe("file");
    expect((await named("   ")).name).toBe("file");
    const unicode = await named("Résumé 履歴書 🎉.pdf");
    expect(unicode.name).toBe("Résumé 履歴書 🎉.pdf");
    const got = await member.call("GET", `/api/attachments/${unicode.id}`);
    expect(got.headers["content-disposition"]).toBe(`attachment; filename="R_sum_ ___ __.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%E5%B1%A5%E6%AD%B4%E6%9B%B8%20%F0%9F%8E%89.pdf`);
    expect([...(await named("😀".repeat(300))).name].length).toBe(127);
  });

  it("lets a file already stored in the workspace in, even when the workspace is full", async () => {
    const ws = "w_attach_known";
    await ensureWorkspace(pool, ws, "Known");
    const someone = await signedIn("member", ws);
    const p = await page(ws);
    const bodies = Array.from({ length: QUOTA / MAX }, () => fresh(MAX));
    for (const body of bodies) await upload(someone.call, p, body);
    expect((await upload(someone.call, p, bodies[0]!)).statusCode).toBe(201);
    expect(await stored(ws)).toBe(QUOTA);
  });

  it("lets only as many of several uploads at once in as the storage holds", async () => {
    const ws = "w_attach_race";
    await ensureWorkspace(pool, ws, "Race");
    const someone = await signedIn("member", ws);
    const p = await page(ws);
    const results = await Promise.all(Array.from({ length: 8 }, () => upload(someone.call, p, fresh(MAX))));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(QUOTA / MAX);
    expect(results.filter((r) => r.statusCode === 413)).toHaveLength(8 - QUOTA / MAX);
    expect(await stored(ws)).toBe(QUOTA);
    expect(await temps()).toEqual([]);
  });

  it("stops an upload whose access was revoked while it was being sent", async () => {
    const shared = await page();
    const guest = await signedIn("guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [shared, guest.userId]);
    const { PassThrough } = await import("node:stream");
    const body = new PassThrough();
    const sending = app.inject({
      method: "POST",
      url: `/api/attachments?page=${shared}`,
      payload: body,
      headers: { "content-type": "application/octet-stream", "x-real-ip": "10.8.9.8", cookie: guest.cookie() },
    });
    body.write(fresh(10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await pool.query("DELETE FROM app.page_share WHERE page_id = $1 AND user_id = $2", [shared, guest.userId]);
    body.end(fresh(10));
    expect((await sending).statusCode).toBe(404);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE page_id = $1", [shared])).rowCount).toBe(0);
    expect(await temps()).toEqual([]);
  });

  it("sweeps abandoned uploads and leaves recent ones and unknown folders", async () => {
    const tmp = join(root, "tmp");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(tmp, { recursive: true });
    await writeFile(join(tmp, "old"), "x");
    await writeFile(join(tmp, "new"), "x");
    const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    await utimes(join(tmp, "old"), past, past);
    const stray = join(root, "files", "not-a-workspace-folder", "ab");
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, "a".repeat(64)), "x");
    await utimes(join(stray, "a".repeat(64)), past, past);
    // Even told every file may go: a folder whose workspace can't be named is left, and so are files newer than a day.
    await files.sweep(async (_ws, _hash, remove) => (await remove(), true), 24 * 60 * 60 * 1000);
    expect(await temps()).toEqual(["new"]);
    expect(await readdir(stray)).toEqual(["a".repeat(64)]);
    await rm(join(tmp, "new"));
  });

  it("refuses to record a file on a page in another workspace, even when called directly", async () => {
    const elsewhere = await page(OTHER_WS);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [OTHER_WS, member.userId]);
    const { Readable } = await import("node:stream");
    const saved = await saveAttachment(pool, files, { userId: member.userId, pageId: elsewhere, name: "x", body: Readable.from([fresh()]), maxBytes: MAX, quotaBytes: QUOTA });
    const row = (await pool.query<{ workspace_id: string }>("SELECT workspace_id FROM app.attachment WHERE id = $1", [saved.id])).rows[0]!;
    expect(row.workspace_id).toBe(OTHER_WS);
    await expect(pool.query("UPDATE app.attachment SET workspace_id = $2 WHERE id = $1", [saved.id, WS])).rejects.toThrow(/is not/);
  });
});
