import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { replaceBody, yDocToDoc } from "@workspace/editor";
import { memberAccess } from "@workspace/sync/access";
import { PageSocket } from "@workspace/sync/client";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import * as Y from "yjs";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as editor from "@workspace/editor";
import { createInvite, ensureWorkspace } from "./invites.ts";
import { buildApp } from "./app.ts";
import { RESTORES_PER_MINUTE, VERSIONS_PAGE, type VersionBody, type VersionView } from "./history.ts";
import { syncBodies } from "./imports/bodies.ts";
import { storedBody } from "./imports/earlier.ts";
import { memoryTransport } from "./mail.ts";

/**
 * Page history's routes (M5 PR 4; decision 0068), against a real page service: who may list, read and restore a page's
 * versions, and what a restore does to the page, its title and whoever has it open.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let sync: PageServer;
let app: FastifyInstance;
/** The same API, with no page service to restore through, and with one nobody answers at. */
let without: FastifyInstance;
let away: FastifyInstance;
const build = (url: string | null) =>
  buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ...(url === null ? {} : { bodies: syncBodies({ url, secret: DEV_SECRET, timeoutMs: url === sync.url ? 10_000 : 200 }) }) });

beforeAll(async () => {
  // Every compaction keeps a version, and pages are compacted as soon as they are quiet.
  sync = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5 });
  app = build(sync.url);
  without = build(null);
  away = build("ws://127.0.0.1:9");
});
afterAll(async () => {
  for (const a of [app, without, away]) await a.close();
  await sync.stop();
  await db.drop();
});

type Call = (method: "GET" | "POST", url: string, payload?: object, at?: FastifyInstance) => Promise<LightMyRequestResponse>;
type Person = { call: Call; id: string; name: string };
let count = 0;
async function signedIn(role: "owner" | "member" | "guest", workspace: string): Promise<Person> {
  const n = ++count;
  const email = `history${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, at = app) => {
    const headers: Record<string, string> = { "x-real-ip": `10.9.0.${n}`, origin: ORIGIN };
    if (jar.size > 0) headers["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await at.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, id, name: `Person ${n}` };
}

let placed = 0;
const json = <T = any>(res: LightMyRequestResponse): T => res.json() as T;
const body = (...lines: string[]) => ({ type: "doc", content: lines.map((l) => ({ type: "paragraph", attrs: { id: `b-${l}` }, content: [{ type: "text", text: l }] })) });
const bytes = (doc: object) => Buffer.from(editor.encodeDoc(editor.jsonToYDoc(doc)));

/** A workspace with a page titled "Now" that reads "now", and its people. */
async function place(roles: ReadonlyArray<"owner" | "member" | "guest"> = ["member"]) {
  const ws = `w_history_${++placed}`;
  await ensureWorkspace(pool, ws, `History ${placed}`);
  const people: Person[] = [];
  for (const role of roles) people.push(await signedIn(role, ws));
  const page = `pg_history_${placed}`;
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, created_by) VALUES ($1, $2, 'Now', 'a', $3)", [page, ws, people[0]!.id]);
  await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [page, bytes(body("now"))]);
  return { ws, page, people, url: `/api/pages/${page}/history` };
}
const share = (page: string, person: Person, level: string) =>
  pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, $3) ON CONFLICT (page_id, user_id) DO UPDATE SET level = EXCLUDED.level", [page, person.id, level]);

type Keep = { doc?: object; raw?: Buffer; title?: string | null; kind?: string; authors?: string[]; minutesAgo?: number; expired?: boolean; note?: object | null };
/** A version of the page, as the page service keeps them. Returns its id. */
async function keep(page: string, { doc = body("old"), raw, title = "Then", kind = "edits", authors = [], minutesAgo = 60, expired = false, note = null }: Keep = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    // Expired: older than the seven days Free keeps, which a workspace without a plan is on.
    `INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, title, kind, authors, note)
     VALUES ($1, now() - CASE WHEN $7 THEN interval '7 days 1 minute' ELSE make_interval(mins => $2) END, $3, $4, $5, $6, $8) RETURNING id`,
    [page, minutesAgo, raw ?? bytes(doc), title, kind, authors, expired, note === null ? null : JSON.stringify(note)],
  );
  return rows[0]!.id;
}
const list = async (p: Person, url: string) => json<{ versions: VersionView[]; more: boolean }>(await p.call("GET", url));
const titleOf = async (page: string) => (await pool.query<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [page])).rows[0]!.title;
async function textNow(page: string): Promise<string> {
  const [snapshot, ...updates] = (await storedBody(pool, page))!;
  const doc = yDocToDoc(editor.decodeDoc(snapshot!, ...updates));
  return doc.textBetween(0, doc.content.size, "|");
}

/** Someone with the page open in an editor. */
async function editing<T>(page: string, person: Person, run: (handle: ReturnType<PageSocket["open"]>) => Promise<T>): Promise<T> {
  const socket = new PageSocket(sync.url);
  try {
    const handle = socket.open(page, issueToken({ sub: person.id, name: person.name }, { secret: DEV_SECRET }));
    await vi.waitFor(() => expect(handle.status).toBe("open"), 5_000);
    return await run(handle);
  } finally {
    socket.destroy();
  }
}

describe("positive", () => {
  it("lists a page's versions newest first, with their labels, titles and who edited", async () => {
    const { page, url, people } = await place(["member", "member"]);
    const [ann, ben] = people as [Person, Person];
    const first = await keep(page, { authors: [ann.id, ben.id], minutesAgo: 90 });
    const second = await keep(page, { kind: "restore", title: null, minutesAgo: 30 });
    const { versions, more } = await list(ann, url);
    expect(more).toBe(false);
    expect(versions).toEqual([
      { id: second, takenAt: expect.any(String), kind: "restore", title: null, authors: [] },
      { id: first, takenAt: expect.any(String), kind: "edits", title: "Then", authors: [{ id: ann.id, name: ann.name }, { id: ben.id, name: ben.name }] },
    ]);
    expect(Date.now() - Date.parse(versions[1]!.takenAt)).toBeGreaterThan(89 * 60_000);
  });

  it("reads one version, as our document", async () => {
    const { page, url, people } = await place();
    const id = await keep(page, { doc: body("one", "two"), authors: [people[0]!.id] });
    const version = json<VersionBody>(await people[0]!.call("GET", `${url}/${id}`));
    expect(version).toMatchObject({ id, title: "Then", kind: "edits", authors: [{ name: people[0]!.name }] });
    expect(editor.parseDoc(version.doc).textBetween(0, 10, "|")).toBe("one|two");
  });

  it("restores a version's text and title while someone else has the page open, and keeps what was there to go back to", async () => {
    const { page, url, people } = await place(["member", "member"]);
    const [ann, ben] = people as [Person, Person];
    const id = await keep(page);
    await editing(page, ben, async (handle) => {
      replaceBody(handle.doc, body("now", "ben's line"));
      await vi.waitFor(() => expect(handle.saved).toBe(true), 5_000);
      const res = await ann.call("POST", `${url}/${id}/restore`, {});
      expect(json(res)).toEqual({ outcome: "restored" });
      await vi.waitFor(() => expect(yDocToDoc(handle.doc).textContent).toBe("old"), 5_000);
      expect(handle.status).toBe("open");
    });
    expect(await titleOf(page)).toBe("Then");
    expect(await textNow(page)).toBe("old");
    const before = (await list(ann, url)).versions[0]!;
    expect(before).toMatchObject({ kind: "restore", title: "Now", authors: [{ id: ben.id, name: ben.name }] });
    // Restoring that one undoes it.
    expect(json(await ann.call("POST", `${url}/${before.id}/restore`, {}))).toEqual({ outcome: "restored" });
    expect(await textNow(page)).toBe("now|ben's line");
    expect(await titleOf(page)).toBe("Now");
  });

  it("keeps what someone wrote offline before the restore, in the block they wrote it in", async () => {
    const { page, url, people } = await place(["member", "member"]);
    const [ann, ben] = people as [Person, Person];
    const id = await keep(page, { doc: body("plan", "notes") });
    let offline!: Y.Doc;
    await editing(page, ben, async (handle) => {
      const now = body("new", "plan", "notes").content.map((b) => (b.attrs.id === "b-new" ? b : { ...b, content: [{ type: "text", text: `${b.content[0]!.text}, edited` }] }));
      replaceBody(handle.doc, { type: "doc", content: now });
      await vi.waitFor(() => expect(handle.saved).toBe(true), 5_000);
      offline = editor.decodeDoc(editor.encodeDoc(handle.doc));
    });
    for (const [at, words] of [[1, " one"], [2, " two"]] as const) {
      const text = (offline.getXmlFragment(editor.BODY).get(at) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(text.length, words);
    }
    expect(json(await ann.call("POST", `${url}/${id}/restore`, {}))).toEqual({ outcome: "restored" });
    await editing(page, ben, async (handle) => {
      Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(offline));
      await vi.waitFor(() => expect(handle.saved).toBe(true), 5_000);
    });
    expect(await textNow(page)).toBe("plan one|notes two");
  });

  it("lets a guest who can edit the page do it too", async () => {
    const { page, url, people } = await place(["owner", "guest"]);
    const guest = people[1]!;
    await share(page, guest, "edit");
    const id = await keep(page);
    expect((await list(guest, url)).versions).toHaveLength(1);
    expect(json(await guest.call("POST", `${url}/${id}/restore`, {}))).toEqual({ outcome: "restored" });
    // The title too, through the guest's own rows.
    expect([await titleOf(page), await textNow(page)]).toEqual(["Then", "old"]);
  });
});

describe("negative", () => {
  it("answers nobody who can't edit the page: not signed in, outside, unshared, viewing or commenting", async () => {
    const { page, url, people } = await place(["owner", "guest"]);
    const guest = people[1]!;
    const outsider = (await place()).people[0]!;
    const id = await keep(page);
    const statuses = async (p: Person | null) => {
      const call: Call = p?.call ?? ((method, at, payload) => app.inject({ method, url: at, ...(payload === undefined ? {} : { payload }) }));
      const all = [await call("GET", url), await call("GET", `${url}/${id}`), await call("POST", `${url}/${id}/restore`, {})];
      for (const res of all) expect(res.body).not.toContain("Then");
      return all.map((r) => r.statusCode);
    };
    expect(await statuses(null)).toEqual([401, 401, 401]);
    expect(await statuses(outsider)).toEqual([404, 404, 404]);
    expect(await statuses(guest)).toEqual([404, 404, 404]);
    for (const level of ["view", "comment"]) {
      await share(page, guest, level);
      expect(await statuses(guest), level).toEqual([403, 403, 403]);
    }
    expect(await textNow(page)).toBe("now");
  });

  it("finds no version that expired, is of another page, or isn't an id, though the asker can edit both pages", async () => {
    const { page, url, people } = await place();
    const me = people[0]!;
    const other = `${page}_other`;
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) SELECT $2, workspace_id, 'b' FROM app.page WHERE id = $1", [page, other]);
    await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [other, bytes(body("other"))]);
    for (const id of [await keep(page, { expired: true }), await keep(other), "nope", "a%00b", "00000000-0000-0000-0000-000000000000"]) {
      expect((await me.call("GET", `${url}/${id}`)).statusCode, id).toBe(404);
      expect((await me.call("POST", `${url}/${id}/restore`, {})).statusCode, id).toBe(404);
    }
    expect((await list(me, url)).versions).toEqual([]);
  });

  it("doesn't tell a guest who the other guests are, or who isn't in the workspace", async () => {
    const { page, url, people } = await place(["owner", "guest", "guest"]);
    const [ann, gus, gia] = people as [Person, Person, Person];
    for (const g of [gus, gia]) await share(page, g, "edit");
    // An account in no way in the workspace is hidden as a guest is; an id with no account is a deleted account (M7 PR 4).
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_outside', 'Out', 'out@example.test', true) ON CONFLICT DO NOTHING`);
    await keep(page, { authors: [ann.id, gus.id, gia.id, "u_outside", "u_gone"] });
    const hidden = { id: null, name: null };
    const deleted = { id: null, name: null, deleted: true };
    expect((await list(gus, url)).versions[0]!.authors).toEqual([{ id: ann.id, name: ann.name }, { id: gus.id, name: gus.name }, hidden, hidden, deleted]);
    expect((await list(ann, url)).versions[0]!.authors).toEqual([...[ann, gus, gia].map((p) => ({ id: p.id, name: p.name })), hidden, deleted]);
  });

  it("shows an AI tool's name only where its author is shown: not a hidden guest's token to another guest", async () => {
    const { page, url, people } = await place(["owner", "guest", "guest"]);
    const [ann, gus, gia] = people as [Person, Person, Person];
    for (const g of [gus, gia]) await share(page, g, "edit");
    const note = (key: string) => ({ via: "mcp", key, name: "Gia's laptop" });
    const giaVersion = await keep(page, { kind: "agent", authors: [gia.id], minutesAgo: 30, note: note("t_gia") });
    const annVersion = await keep(page, { kind: "agent", authors: [ann.id], minutesAgo: 20, note: note("t_ann") });
    const agents = async (p: Person) => Object.fromEntries((await list(p, url)).versions.map((v) => [v.id, v.agent]));
    expect(await agents(gus)).toEqual({ [giaVersion]: { via: "mcp", name: null }, [annVersion]: { via: "mcp", name: "Gia's laptop" } });
    expect(await agents(ann)).toEqual({ [giaVersion]: { via: "mcp", name: "Gia's laptop" }, [annVersion]: { via: "mcp", name: "Gia's laptop" } });
  });

  it("changes nothing, the title included, when the page service can't take the restore", async () => {
    const { page, url, people } = await place();
    const id = await keep(page);
    const res = await people[0]!.call("POST", `${url}/${id}/restore`, {}, away);
    expect(res.statusCode).toBe(409);
    expect(json(res).error).toMatch(/^the version couldn't be restored: /);
    expect([await titleOf(page), await textNow(page)]).toEqual(["Now", "now"]);
    expect((await people[0]!.call("POST", `${url}/${id}/restore`, {}, without)).statusCode).toBe(503);
  });

  it("refuses a version that can't be read, and a request with a body it doesn't know", async () => {
    const { page, url, people } = await place();
    const broken = await keep(page, { raw: Buffer.from([1, 2, 3]) });
    const res = await people[0]!.call("GET", `${url}/${broken}`);
    expect([res.statusCode, json(res).error]).toEqual([422, "this version can't be read"]);
    expect((await people[0]!.call("POST", `${url}/${broken}/restore`, {})).statusCode).toBe(422);
    const id = await keep(page);
    expect((await people[0]!.call("POST", `${url}/${id}/restore`, { title: "x" })).statusCode).toBe(400);
    for (const query of ["limit=5000", "after=nope", "after=%00"]) expect((await people[0]!.call("GET", `${url}?${query}`)).statusCode, query).toBe(400);
  });
});

describe("edge cases", () => {
  it(`takes ${RESTORES_PER_MINUTE} restores of a page a minute from one person, then refuses, while others still restore`, async () => {
    const { page, url, people } = await place(["member", "member"]);
    const [ann, ben] = people as [Person, Person];
    const id = await keep(page);
    // Restores of versions that don't exist are refused before they count.
    for (let i = 0; i < RESTORES_PER_MINUTE + 2; i++) expect((await ann.call("POST", `${url}/v_missing${i}/restore`, {})).statusCode).toBe(404);
    for (let i = 0; i < RESTORES_PER_MINUTE; i++) expect((await ann.call("POST", `${url}/${id}/restore`, {})).statusCode).toBe(200);
    const refused = await ann.call("POST", `${url}/${id}/restore`, {});
    expect(refused.statusCode).toBe(429);
    expect(json(refused).error).toBe("too many restores of this page; try again in a minute");
    expect((await ben.call("POST", `${url}/${id}/restore`, {})).statusCode).toBe(200);
  }, 30_000);

  it("pages through a long history, each version once", async () => {
    const { page, url, people } = await place();
    for (let i = 0; i < VERSIONS_PAGE + 2; i++) await keep(page, { minutesAgo: i + 1 });
    const first = await list(people[0]!, url);
    expect([first.versions.length, first.more]).toEqual([VERSIONS_PAGE, true]);
    const rest = await list(people[0]!, `${url}?after=${first.versions.at(-1)!.id}`);
    expect([rest.versions.length, rest.more]).toEqual([2, false]);
    expect(new Set([...first.versions, ...rest.versions].map((v) => v.id)).size).toBe(VERSIONS_PAGE + 2);
    // Exactly a page of them: no more after it.
    await pool.query("DELETE FROM page_bodies.page_history WHERE id = ANY($1)", [rest.versions.map((v) => v.id)]);
    expect((await list(people[0]!, url)).more).toBe(false);
  });

  it("says a page already reads the same, and still puts back a title that differs", async () => {
    const { page, url, people } = await place();
    const same = await keep(page, { doc: body("now"), title: "Now" });
    expect(json(await people[0]!.call("POST", `${url}/${same}/restore`, {}))).toEqual({ outcome: "same" });
    const titled = await keep(page, { doc: body("now"), title: "Earlier title" });
    expect(json(await people[0]!.call("POST", `${url}/${titled}/restore`, {}))).toEqual({ outcome: "restored" });
    expect(await titleOf(page)).toBe("Earlier title");
  });

  it("leaves the title alone when the version is from before titles were kept", async () => {
    const { page, url, people } = await place();
    const id = await keep(page, { title: null });
    expect(json(await people[0]!.call("POST", `${url}/${id}/restore`, {}))).toEqual({ outcome: "restored" });
    expect([await titleOf(page), await textNow(page)]).toEqual(["Now", "old"]);
  });

  it("says so when the text went back but the title couldn't", async () => {
    const { page, url, people } = await place();
    // Longer than a title may be: the rename is refused as the person's own would be.
    const id = await keep(page, { title: "x".repeat(5_000) });
    const res = await people[0]!.call("POST", `${url}/${id}/restore`, {});
    expect(res.statusCode).toBe(409);
    expect(json(res).error).toContain("the page's text was restored, but its title couldn't be");
    expect([await titleOf(page), await textNow(page)]).toEqual(["Now", "old"]);
  });

  it("restores an empty page over a written one, and back", async () => {
    const { page, url, people } = await place();
    const empty = await keep(page, { doc: { type: "doc", content: [{ type: "paragraph" }] }, title: "" });
    expect((await people[0]!.call("POST", `${url}/${empty}/restore`, {})).statusCode).toBe(200);
    expect([await titleOf(page), await textNow(page)]).toEqual(["", ""]);
    const [before] = (await list(people[0]!, url)).versions;
    expect((await people[0]!.call("POST", `${url}/${before!.id}/restore`, {})).statusCode).toBe(200);
    expect([await titleOf(page), await textNow(page)]).toEqual(["Now", "now"]);
  });
});
