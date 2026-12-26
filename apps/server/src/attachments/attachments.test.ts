import { testDatabase } from "@workspace/db/testing";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET, issueToken, LINK_AUDIENCE, LINK_VIEWER_NAME } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { createHash } from "node:crypto";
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
import { lookForFiles } from "./shown.ts";
import { clamd } from "../scan/clamd.ts";
import { eicar, EICAR_SIGNATURE, fakeClamd, type FakeClamd } from "../scan/fake-clamd.ts";
import { scanning, type Scanning } from "../scan/scanning.ts";
import { fileDeletable } from "./attachments.ts";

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
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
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

  it("serves an image under a name that ends in its type's extension, whatever it was sent as (M7 PR 6d)", async () => {
    const p = await page();
    const saved = (await upload(member.call, p, PNG, "notes.html")).json<{ id: string; name: string }>();
    expect(saved.name).toBe("notes.html.png");
    const got = await member.call("GET", `/api/attachments/${saved.id}`);
    expect(got.headers["content-disposition"]).toBe(`inline; filename="notes.html.png"; filename*=UTF-8''notes.html.png`);
    // A download keeps the name it came with.
    expect((await upload(member.call, p, fresh(), "notes.html")).json<{ name: string }>().name).toBe("notes.html");
  });

  it("answers an unchanged file with 304, and still checks access first", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    const first = await member.call("GET", `/api/attachments/${id}`);
    const again = await member.call("GET", `/api/attachments/${id}`, undefined, { "if-none-match": first.headers["etag"] as string });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [p]);
    await lookForFiles(pool, WS);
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
    // Their rows outlive the page by a week (removed.test.ts and shown.test.ts), then go.
    await pool.query("DELETE FROM app.attachment WHERE workspace_id = $1 AND page_id IS NULL", [WS]);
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

/**
 * Malware scanning of uploads and downloads (M7 PR 6c; docs/design/m7-6c-scanning.md): a second app whose files are
 * checked by a stand-in clamd. Every upload is checked; one with malware is refused with nothing kept; while the
 * scanner can't check files, uploads are refused; a file found infected can't be downloaded, a cached copy included.
 */
let clam: FakeClamd;
let checking: Scanning;
let scanned: FastifyInstance;
const WS_SCAN = "w_attach_scan";
const logged: string[] = [];
let scanOwner: Browser;
let scanMember: Browser;
beforeAll(async () => {
  clam = await fakeClamd();
  checking = scanning(clamd({ host: clam.host, port: clam.port, connectMs: 500, timeoutMs: 1000 }), { log: { info: () => {}, warn: () => {}, error: () => {} } });
  scanned = buildApp({
    pool,
    tokenSecret: DEV_SECRET,
    production: false,
    publicUrl: ORIGIN,
    mail,
    files,
    attachmentLimits: { maxBytes: MAX, quotaBytes: QUOTA },
    scanning: checking,
    logger: { level: "warn", stream: { write: (line: string) => void logged.push(line) } },
  });
  await ensureWorkspaceOn(pool, WS_SCAN, "Scanned");
  scanOwner = await signedIn("owner", WS_SCAN, scanned);
  scanMember = await signedIn("member", WS_SCAN, scanned);
});
afterAll(async () => {
  await scanned.close();
  await clam.close();
});
const verdictRow = async (hash: string) =>
  (await pool.query<{ verdict: string; signature: string | null; engine: string | null }>("SELECT verdict, signature, engine FROM app.file_scan WHERE workspace_id = $1 AND content_hash = $2", [WS_SCAN, hash])).rows[0];
const hashOf = async (id: string) => (await pool.query<{ content_hash: string }>("SELECT content_hash FROM app.attachment WHERE id = $1", [id])).rows[0]!.content_hash;
const infect = (hash: string, signature = "Found.Later-1") =>
  pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) VALUES ($1, $2, 'infected', $3, now()) ON CONFLICT (workspace_id, content_hash) DO UPDATE SET verdict = 'infected', signature = $3, scanned_at = now()", [WS_SCAN, hash, signature]);

describe("positive, malware scanning (M7 PR 6c)", () => {
  it("checks every upload, keeps a clean one and records its verdict with the engine", async () => {
    clam.behaviour = { kind: "answer" };
    await checking.probe();
    const body = fresh();
    const before = clam.files.length;
    const res = await upload(scanMember.call, await page(WS_SCAN), body, "notes.txt");
    expect(res.statusCode).toBe(201);
    expect(clam.files.length).toBe(before + 1);
    expect(clam.files.at(-1)!.equals(body)).toBe(true);
    const { id } = res.json<{ id: string }>();
    expect(await verdictRow(await hashOf(id))).toEqual({ verdict: "clean", signature: null, engine: expect.stringMatching(/^ClamAV /) as unknown as string });
    expect((await scanMember.call("GET", `/api/attachments/${id}`)).statusCode).toBe(200);
    expect((await scanMember.call("GET", `/api/attachments/${id}/state`)).json()).toEqual({ malware: false });
  });

  it("refuses an upload with malware with 422, keeps nothing, and logs who and what without the file's name", async () => {
    clam.behaviour = { kind: "answer" };
    const p = await page(WS_SCAN);
    const before = await filesOn(WS_SCAN);
    const res = await upload(scanMember.call, p, eicar(), "secret-plans.com");
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: `this file holds malware (${EICAR_SIGNATURE}), so it wasn't added` });
    expect(await filesOn(WS_SCAN)).toEqual(before);
    expect(await temps()).toEqual([]);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE page_id = $1", [p])).rowCount).toBe(0);
    expect(await verdictRow(createHash("sha256").update(eicar()).digest("hex"))).toBeUndefined();
    const line = logged.find((l) => l.includes("an upload holds malware"));
    expect(line).toBeDefined();
    expect(line).toContain(EICAR_SIGNATURE);
    expect(line).toContain(scanMember.userId);
    expect(line).toContain(WS_SCAN);
    expect(line).not.toContain("secret-plans");
  });

  it("refuses to serve a file found infected later, even to a browser holding its ETag, and says why on /state", async () => {
    clam.behaviour = { kind: "answer" };
    const { id } = (await upload(scanMember.call, await page(WS_SCAN), fresh())).json<{ id: string }>();
    const first = await scanMember.call("GET", `/api/attachments/${id}`);
    const etag = first.headers["etag"] as string;
    expect((await scanMember.call("GET", `/api/attachments/${id}`, undefined, { "if-none-match": etag })).statusCode).toBe(304);
    await infect(await hashOf(id));
    const cached = await scanMember.call("GET", `/api/attachments/${id}`, undefined, { "if-none-match": etag });
    expect(cached.statusCode).toBe(403);
    expect(cached.json()).toEqual({ error: "this file was found to hold malware, so it can't be downloaded" });
    expect((await scanOwner.call("GET", `/api/attachments/${id}`)).statusCode).toBe(403);
    const state = await scanMember.call("GET", `/api/attachments/${id}/state`);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toEqual({ malware: true });
    expect(state.headers["cache-control"]).toBe("private, no-store");
  });

  it("refuses a read-only link's viewer an infected file too, and tells it so on /state", async () => {
    clam.behaviour = { kind: "answer" };
    const p = await page(WS_SCAN);
    const { id } = (await upload(scanMember.call, p, fresh())).json<{ id: string }>();
    const link = await linkFor(p, scanMember.userId, WS_SCAN);
    const auth = { authorization: `Bearer ${link.token}` };
    expect((await scanned.inject({ method: "GET", url: `/api/attachments/${id}/state`, headers: auth })).json()).toEqual({ malware: false });
    await infect(await hashOf(id));
    expect((await scanned.inject({ method: "GET", url: `/api/attachments/${id}`, headers: auth })).statusCode).toBe(403);
    expect((await scanned.inject({ method: "GET", url: `/api/attachments/${id}/state`, headers: auth })).json()).toEqual({ malware: true });
  });

  it("reports the scanner on /api/health, and stays healthy while it is down", async () => {
    clam.behaviour = { kind: "answer" };
    await checking.probe();
    const up = await scanned.inject({ method: "GET", url: "/api/health" });
    expect(up.statusCode).toBe(200);
    expect(up.json<{ malwareScanner: { scanner: string } }>().malwareScanner.scanner).toBe("ok");
    const down = await fakeClamd();
    const dead = scanning(clamd({ host: down.host, port: down.port, connectMs: 200, timeoutMs: 200 }), { log: { info: () => {}, warn: () => {}, error: () => {} } });
    await down.close();
    await dead.probe();
    const sick = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, scanning: dead });
    const res = await sick.inject({ method: "GET", url: "/api/health" });
    await sick.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, malwareScanner: { scanner: "down", signaturesDays: null } });
    expect((await app.inject({ method: "GET", url: "/api/health" })).json()).toMatchObject({ malwareScanner: { scanner: "off" } });
  });
});

describe("negative, malware scanning (M7 PR 6c)", () => {
  it("refuses every upload with 503 while the scanner can't check files, and keeps nothing", async () => {
    clam.behaviour = { kind: "hang-up" };
    const p = await page(WS_SCAN);
    const body = fresh();
    const res = await upload(scanMember.call, p, body);
    clam.behaviour = { kind: "answer" };
    expect(await verdictRow(createHash("sha256").update(body).digest("hex"))).toBeUndefined();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "files can't be checked for malware right now; try again in a minute" });
    expect(await temps()).toEqual([]);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE page_id = $1", [p])).rowCount).toBe(0);
  });

  it("refuses with 503 when clamd refuses the file, as at its size limit", async () => {
    clam.behaviour = { kind: "limit", limit: 8 };
    const res = await upload(scanMember.call, await page(WS_SCAN), fresh(64));
    clam.behaviour = { kind: "answer" };
    expect(res.statusCode).toBe(503);
  });

  it("checks access before anything is scanned: a guest without the page is refused and clamd sees nothing", async () => {
    const guest = await signedIn("guest", WS_SCAN, scanned);
    const before = clam.files.length;
    const res = await upload(guest.call, await page(WS_SCAN), fresh());
    expect(res.statusCode).toBe(404);
    expect(clam.files.length).toBe(before);
  });

  it("answers /state as a download would to someone who may not read the file, or for no such file", async () => {
    const { id } = (await upload(scanMember.call, await page(WS_SCAN), fresh())).json<{ id: string }>();
    const outsider = await signedIn("member");
    expect((await outsider.call("GET", `/api/attachments/${id}/state`)).statusCode).toBe(404);
    expect((await scanMember.call("GET", "/api/attachments/a_nosuchthing0000000000/state")).statusCode).toBe(404);
    expect((await scanMember.call("GET", "/api/attachments/bad id/state")).statusCode).toBe(404);
    expect((await anonymous(`/api/attachments/${id}/state`)).statusCode).toBe(401);
    expect((await anonymous(`/api/attachments/${id}/state`, { authorization: "Bearer nope" })).statusCode).toBe(401);
  });
});

describe("edge cases, malware scanning (M7 PR 6c)", () => {
  it("refuses a person's third upload at once with 429 while two are being checked", async () => {
    clam.behaviour = { kind: "silent" };
    const p = await page(WS_SCAN);
    const before = clam.files.length;
    const first = upload(scanMember.call, p, fresh());
    const second = upload(scanMember.call, p, fresh());
    // Both are with clamd before the third is sent.
    await expect.poll(() => clam.files.length).toBe(before + 2);
    const third = await upload(scanMember.call, p, fresh());
    expect(third.statusCode).toBe(429);
    expect(third.json()).toEqual({ error: "you have files being checked already; try again in a moment" });
    // The two held ones time out and are refused, and the person may upload again.
    expect((await first).statusCode).toBe(503);
    expect((await second).statusCode).toBe(503);
    clam.behaviour = { kind: "answer" };
    expect((await upload(scanMember.call, p, fresh())).statusCode).toBe(201);
  });

  it("discards the file and answers 500 when the check fails some other way", async () => {
    const broken: Scanning = { ...checking, check: () => Promise.reject(new Error("EMFILE")) };
    const odd = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: MAX, quotaBytes: QUOTA }, scanning: broken });
    const someone = await signedIn("member", WS_SCAN, odd);
    const p = await page(WS_SCAN);
    const res = await upload(someone.call, p, fresh());
    await odd.close();
    expect(res.statusCode).toBe(500);
    expect(await temps()).toEqual([]);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE page_id = $1", [p])).rowCount).toBe(0);
  });

  it("keeps an empty upload after checking it", async () => {
    clam.behaviour = { kind: "answer" };
    const before = clam.files.length;
    const res = await upload(scanMember.call, await page(WS_SCAN), Buffer.alloc(0));
    expect(res.statusCode).toBe(201);
    expect(clam.files.length).toBe(before + 1);
    expect(clam.files.at(-1)!.length).toBe(0);
  });

  it("scans the same bytes again on every upload, rather than trusting an earlier verdict", async () => {
    clam.behaviour = { kind: "answer" };
    const body = fresh();
    const a = (await upload(scanMember.call, await page(WS_SCAN), body)).json<{ id: string }>();
    await infect(await hashOf(a.id));
    const before = clam.files.length;
    clam.decide = (f) => (f.equals(body) ? "Found.Later-1" : f.equals(eicar()) ? EICAR_SIGNATURE : null);
    let again: LightMyRequestResponse;
    try {
      again = await upload(scanMember.call, await page(WS_SCAN), body);
    } finally {
      clam.decide = (f) => (f.equals(eicar()) ? EICAR_SIGNATURE : null);
    }
    expect(clam.files.length).toBe(before + 1);
    expect(again.statusCode).toBe(422);
    expect(await verdictRow(await hashOf(a.id))).toMatchObject({ verdict: "infected", signature: "Found.Later-1" });
  });

  it("serves a file stored before scanning began, with no verdict, as before", async () => {
    const { id } = (await upload(member.call, await page(), fresh())).json<{ id: string }>();
    const hash = await hashOf(id);
    expect((await pool.query("SELECT 1 FROM app.file_scan WHERE content_hash = $1", [hash])).rowCount).toBe(0);
    expect((await member.call("GET", `/api/attachments/${id}`)).statusCode).toBe(200);
    expect((await member.call("GET", `/api/attachments/${id}/state`)).json()).toEqual({ malware: false });
  });

  it("forgets a file's verdict when the sweep removes the file, so the same bytes added later are judged afresh", async () => {
    const hash = "e".repeat(64);
    await pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) VALUES ($1, $2, 'infected', 'S', now())", [WS_SCAN, hash]);
    const t0 = new Date("2026-01-01T00:00:00Z");
    expect(await fileDeletable(pool, WS_SCAN, hash, { now: t0, days: 1 })).toBe(false);
    expect((await pool.query("SELECT 1 FROM app.file_scan WHERE content_hash = $1", [hash])).rowCount).toBe(1);
    expect(await fileDeletable(pool, WS_SCAN, hash, { now: new Date(t0.getTime() + 2 * 86_400_000), days: 1 })).toBe(true);
    expect((await pool.query("SELECT 1 FROM app.file_scan WHERE content_hash = $1", [hash])).rowCount).toBe(0);
  });

  it("answers a member, a guest and a link's viewer that a deleted file isn't there, by the words the app looks for (decision 0151)", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    const guest = await signedIn("guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [p, guest.userId]);
    const { token } = await linkFor(p, owner.userId);
    const ask = async () => [await member.call("GET", `/api/attachments/${id}/state`), await guest.call("GET", `/api/attachments/${id}/state`), await anonymous(`/api/attachments/${id}/state`, { authorization: `Bearer ${token}` })];
    expect((await ask()).map((r) => r.statusCode)).toEqual([200, 200, 200]);
    await pool.query("DELETE FROM app.attachment WHERE id = $1", [id]);
    for (const answer of await ask()) expect([answer.statusCode, answer.json()]).toEqual([404, { error: "attachment not found" }]);
  });
});

/** Files whose own page is in the trash or gone, through the API (decision 0159); shown.test.ts has the rules. */
const body = (pageId: string, ...ids: string[]) =>
  pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot, compacted_at) VALUES ($1, $2, now() - interval '1 day') ON CONFLICT (page_id) DO UPDATE SET snapshot = EXCLUDED.snapshot", [
    pageId,
    Buffer.from(encodeDoc(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "t" } }, ...ids.map((id) => ({ type: "image", attrs: { id: `b_${id}`, attachmentId: id, url: null, alt: "x" } }))] }))),
  ]);

describe("positive, files that outlive their page (decision 0159)", () => {
  it("says a copy is being looked for, on both routes, then gives it", async () => {
    const [from, to] = [await page(), await page()];
    const { id } = (await upload(member.call, from, PNG, "x.png")).json<{ id: string }>();
    await body(to, id);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    for (const path of ["", "/state"]) {
      const waiting = await member.call("GET", `/api/attachments/${id}${path}`);
      expect([waiting.statusCode, waiting.json<{ error: string }>().error]).toEqual([503, "this file is being looked for: ask again in a moment"]);
    }
    await lookForFiles(pool, WS);
    const got = await member.call("GET", `/api/attachments/${id}`);
    expect([got.statusCode, got.rawPayload.equals(PNG)]).toEqual([200, true]);
    expect((await member.call("GET", `/api/attachments/${id}/state`)).json()).toEqual({ malware: false });
    const viewer = await linkFor(to, member.userId);
    expect((await anonymous(`/api/attachments/${id}`, { authorization: `Bearer ${viewer.token}` })).statusCode).toBe(200);
  });

  it("gives a file by the version that shows it", async () => {
    const [from, to] = [await page(), await page()];
    const { id } = (await upload(member.call, from, PNG, "x.png")).json<{ id: string }>();
    await body(to, id);
    const { rows } = await pool.query<{ id: string }>("INSERT INTO page_bodies.page_history (page_id, snapshot, kind) SELECT page_id, snapshot, 'edits' FROM page_bodies.page_body WHERE page_id = $1 RETURNING id", [to]);
    await body(to);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, WS);
    await pool.query("UPDATE page_bodies.page_body SET compacted_at = now() - interval '1 day'");
    const at = async (query: string) => [(await member.call("GET", `/api/attachments/${id}${query}`)).statusCode, (await member.call("GET", `/api/attachments/${id}/state${query}`)).statusCode];
    expect(await at(`?version=${rows[0]!.id}`)).toEqual([200, 200]);
    expect(await at("")).toEqual([404, 404]);
  });
});

describe("negative, files that outlive their page (decision 0159)", () => {
  it("refuses one found to hold malware wherever it is shown", async () => {
    const [from, to] = [await page(), await page()];
    const { id } = (await upload(member.call, from, fresh(), "x.bin")).json<{ id: string }>();
    await body(to, id);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, WS);
    await pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) SELECT workspace_id, content_hash, 'infected', 'Test.Sig', now() FROM app.attachment WHERE id = $1 ON CONFLICT (workspace_id, content_hash) DO UPDATE SET verdict = 'infected', signature = 'Test.Sig'", [id]);
    expect((await member.call("GET", `/api/attachments/${id}`)).statusCode).toBe(403);
    expect((await member.call("GET", `/api/attachments/${id}/state`)).json()).toEqual({ malware: true });
  });
});

describe("edge cases, files that outlive their page (decision 0159)", () => {
  it("counts bytes uploaded again that only a deleted page's file held", async () => {
    const [from, to] = [await page(), await page()];
    const bytes = fresh(100);
    const { id } = (await upload(member.call, from, bytes)).json<{ id: string }>();
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, WS);
    const before = await stored();
    expect((await pool.query("SELECT after_page FROM app.attachment WHERE id = $1", [id])).rows).toEqual([{ after_page: "alone" }]);
    expect((await upload(member.call, to, bytes)).statusCode).toBe(201);
    expect(await stored()).toBe(before + 100);
  });

  it("refuses such an upload when the workspace is full, though the bytes are still on the disk", async () => {
    const ws = "w_attach_full_again";
    await ensureWorkspace(pool, ws, "Full");
    const someone = await signedIn("member", ws);
    const [from, to] = [await page(ws), await page(ws)];
    const bytes = fresh(1000);
    expect((await upload(someone.call, from, bytes)).statusCode).toBe(201);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, ws);
    expect(await stored(ws)).toBe(0);
    for (let i = 0; i < 4; i++) expect((await upload(someone.call, to, fresh(900))).statusCode).toBe(201);
    expect((await upload(someone.call, to, bytes)).statusCode).toBe(413);
  });

  it("takes a version given twice, or empty, as none", async () => {
    const p = await page();
    const { id } = (await upload(member.call, p, fresh())).json<{ id: string }>();
    for (const query of ["?version=", "?version=a&version=b"]) expect((await member.call("GET", `/api/attachments/${id}${query}`)).statusCode).toBe(200);
  });
});

/** A page's own copy of a pasted file, through the API (decision 0160); copies.test.ts has the rules. */
const paste = (call: Call, id: string, pageId: unknown, headers: Record<string, string> = {}) => call("POST", `/api/attachments/${id}/copies`, { page: pageId } as object, headers);

describe("positive, pasted files (decision 0160)", () => {
  it("answers with the page's own copy, which opens as the file does", async () => {
    const [from, to] = [await page(), await page()];
    const { id } = (await upload(member.call, from, PNG, "x.png")).json<{ id: string }>();
    const made = await paste(member.call, id, to);
    expect(made.statusCode).toBe(200);
    const copy = made.json<{ id: string }>();
    expect(copy).toEqual({ id: expect.stringMatching(ATTACHMENT_ID), name: "x.png", size: PNG.length, mediaType: "image/png" });
    expect(copy.id).not.toBe(id);
    const got = await member.call("GET", `/api/attachments/${copy.id}`);
    expect([got.statusCode, got.headers["content-type"], got.rawPayload.equals(PNG)]).toEqual([200, "image/png", true]);
  });
});

describe("negative, pasted files (decision 0160)", () => {
  it("refuses someone signed out, a link's viewer, another site's form, and a page that isn't given", async () => {
    const [from, to] = [await page(), await page()];
    const { id } = (await upload(member.call, from, fresh(), "x.bin")).json<{ id: string }>();
    const url = `/api/attachments/${id}/copies`;
    expect((await app.inject({ method: "POST", url, payload: { page: to } })).statusCode).toBe(401);
    const viewer = await linkFor(from, member.userId);
    expect((await app.inject({ method: "POST", url, payload: { page: to }, headers: { authorization: `Bearer ${viewer.token}` } })).statusCode).toBe(401);
    for (const type of ["application/x-www-form-urlencoded", "text/plain", "multipart/form-data; boundary=x"]) {
      expect((await member.call("POST", url, Buffer.from(`page=${to}`), { "content-type": type })).statusCode).toBeGreaterThanOrEqual(400);
    }
    for (const bad of [undefined, "", "x".repeat(201), 5]) expect((await paste(member.call, id, bad)).statusCode).toBe(400);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE page_id = $1", [to])).rowCount).toBe(0);
  });

  it("answers 503 when the server has no file store, and 404 for a file or a page it won't tell of", async () => {
    const on = await signedIn("member", WS, bare);
    expect((await paste(on.call, "a_nothing0000000000000", "p_x")).statusCode).toBe(503);
    const p = await page();
    expect((await paste(member.call, "a_nothing0000000000000", p)).json()).toEqual({ error: "attachment not found" });
    expect((await paste(member.call, "a_nothing0000000000000", "p_none")).json()).toEqual({ error: "page not found" });
  });
});

describe("edge cases, pasted files (decision 0160)", () => {
  it("copies into another workspace of the person's, within its storage", async () => {
    const ws = "w_attach_paste";
    await ensureWorkspace(pool, ws, "Paste");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws, member.userId]);
    const { id } = (await upload(member.call, await page(), fresh(900))).json<{ id: string }>();
    const to = await page(ws);
    expect((await paste(member.call, id, to)).statusCode).toBe(200);
    expect(await stored(ws)).toBe(900);
    expect(await filesOn(ws)).toHaveLength(1);
    for (let i = 0; i < 3; i++) expect((await upload(member.call, to, fresh(1000))).statusCode).toBe(201);
    const { id: more } = (await upload(member.call, await page(), fresh(900))).json<{ id: string }>();
    expect((await paste(member.call, more, to)).statusCode).toBe(413);
    expect(await temps()).toEqual([]);
  });
});
