import { loadPageAccess } from "@workspace/db/access";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import * as editor from "@workspace/editor";
import { isKey } from "@workspace/schema/order";
import { addDays, instantiate, templateById, TEMPLATES } from "@workspace/templates";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { LinkLimiter } from "../links.ts";
import { createInvite } from "../invites.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";
import { afterKeyOf, copyTemplate, derived, operationsOf, plausibleDay, TemplateRequestError } from "./copy.ts";

/**
 * `POST /api/templates` (M1b PR 4, decision 0075): who may copy, where a copy goes, that it's written whole through
 * the member's own checks or not at all, and that asking twice makes one copy.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_templates";
const OTHER_WS = "w_templates_other";
// Noon UTC today, so the person's day is the server's, give or take one. Today, not a fixed day: the route reads the
// real clock, so a fixed day stops being plausible once it is two days old.
const TODAY = new Date().toISOString().slice(0, 10);
const NOW = Date.parse(`${TODAY}T12:00:00Z`);
const TOMORROW = addDays(TODAY, 1);
let now = NOW;
const rowsWritten: number[] = [];
let app: FastifyInstance;

type Person = { ask: (body: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>; cookie: () => string; id: string; role: "owner" | "member" | "guest" };
let count = 0;
async function signedIn(role: "owner" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `templates${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (url: string, payload: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: "POST", url, headers: h, payload: payload as object });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await raw("/api/invites/start", { invite: secret });
  await raw("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("/api/invites/redeem", { terms: TERMS_VERSION, name: `Copier ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { ask: (body, headers = { "x-workspace-id": workspace }) => raw("/api/templates", body, headers), cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "), id, role };
}

let member: Person;
let other: Person;
let guest: Person;
let stranger: Person;
let requests = 0;
/** A request id of its own for each request, unless a test gives one. */
const fresh = () => `request-${String(++requests).padStart(8, "0")}`;
const body = (over: Record<string, unknown> = {}) => ({ requestId: fresh(), template: "meeting-notes", destination: "top", today: TODAY, ...over });
const pages = async (workspace = WS) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM app.page WHERE workspace_id = $1", [workspace])).rows[0]!.n);
/** The workspace's last top page's key, as the copy reads it (sort keys only). */
const lastTopKey = async () =>
  (await pool.query<{ key: string }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = 'workspace' AND sort_key ~ '^[0-9A-Za-z]{1,200}$'`, [WS])).rows[0]!.key;
const pageOf = async (id: string) =>
  (await pool.query<{ parent_id: string | null; scope: string; owner_id: string | null; kind: string; title: string; sort_key: string; workspace_id: string }>("SELECT * FROM app.page WHERE id = $1", [id])).rows[0];
const bodyOf = async (id: string) => {
  const found = await pool.query<{ snapshot: Uint8Array }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [id]);
  return found.rows[0] === undefined ? undefined : editor.yDocToDoc(editor.decodeDoc(found.rows[0].snapshot));
};
/** Every page under `top`, itself included. */
const tree = async (top: string) =>
  (
    await pool.query<{ id: string; parent_id: string | null; kind: string; title: string; scope: string; owner_id: string | null }>(
      `WITH RECURSIVE t AS (SELECT * FROM app.page WHERE id = $1 UNION ALL SELECT p.* FROM app.page p JOIN t ON p.parent_id = t.id) SELECT id, parent_id, kind, title, scope, owner_id FROM t`,
      [top],
    )
  ).rows;

beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, onRowsWritten: (n) => rowsWritten.push(n), templateLimiter: new LinkLimiter({ max: 1_000 }) });
  // The route reads the clock through copyTemplate's default; tests that need another day call copyTemplate directly.
  await ensureWorkspaceOn(pool, WS, "Templates");
  await ensureWorkspaceOn(pool, OTHER_WS, "Elsewhere");
  member = await signedIn("member");
  other = await signedIn("member");
  guest = await signedIn("guest");
  stranger = await signedIn("member", OTHER_WS);
  await pool.query(
    `INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES
       ('home', $1, 'a0001', 'Home', 'page'), ('db', $1, 'a0002', 'A database', 'database'), ('old', $1, 'a0003', 'Old', 'page'), ('far', $2, 'a0000', 'Far', 'page')`,
    [WS, OTHER_WS],
  );
  await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = 'old'");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind, scope, owner_id) VALUES ('mine', $1, 'a0000', 'Mine', 'page', 'private', $2), ('theirs', $1, 'a0000', 'Theirs', 'page', 'private', $3)", [
    WS,
    member.id,
    other.id,
  ]);
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('home', $1, 'edit')", [guest.id]);
}, 60_000);
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => {
  now = NOW;
  rowsWritten.length = 0;
});

const asker = (p: Person, workspaceId = WS) => ({ userId: p.id, workspaceId, role: p.role });
const copy = (p: Person, over: Record<string, unknown> = {}, at = now) => {
  const b = body(over) as { requestId: string; template: string; destination: "top" | "private" | "page"; parentId?: string; today: string };
  return copyTemplate(pool, asker(p), { ...b, parentId: b.parentId ?? null }, at, (n) => rowsWritten.push(n));
};

describe("positive", () => {
  it("copies each of the ten templates whole: pages, bodies, properties, formulas, views, rows and links", async () => {
    for (const template of TEMPLATES) {
      const made = await copy(member, { template: template.id });
      const expected = instantiate(template, { pageId: (k) => k, propertyId: (k) => `p_${k.replace(/[^A-Za-z0-9]/g, "_").padEnd(22, "x")}`, otherId: (k) => k, today: TODAY, me: member.id, afterKey: null });
      const written = await tree(made.pageId);
      expect(written.map((p) => p.kind).sort(), template.id).toEqual(expected.pages.map((p) => p.kind).sort());
      expect(written.map((p) => p.title).sort()).toEqual(expected.pages.map((p) => p.title).sort());
      for (const p of written) expect(p).toMatchObject({ scope: "workspace" });
      const ids = written.map((p) => p.id);
      for (const page of written.filter((p) => p.kind === "page")) {
        const doc = await bodyOf(page.id);
        expect(doc, `${template.id}: ${page.title}`).toBeDefined();
        expect(() => editor.parseDoc(doc!.toJSON())).not.toThrow();
      }
      const counted = async (sql: string) => Number((await pool.query<{ n: string }>(sql, [ids])).rows[0]!.n);
      expect(await counted("SELECT count(*) AS n FROM app.database_property WHERE database_id = ANY($1)")).toBe(expected.properties.length);
      expect(await counted("SELECT count(*) AS n FROM app.formula_definition WHERE database_id = ANY($1)")).toBe(expected.formulas.length);
      expect(await counted("SELECT count(*) AS n FROM app.database_view WHERE database_id = ANY($1)")).toBe(expected.views.length);
      expect(await counted("SELECT count(*) AS n FROM app.row_values WHERE database_id = ANY($1)")).toBe(expected.rows.length);
      // A two-way link is written once and mirrored by the server.
      const twoWay = expected.edges.length;
      expect(await counted("SELECT count(*) AS n FROM app.relation_edge WHERE database_id = ANY($1)")).toBe(twoWay * 2);
      expect((await pool.query("SELECT page_id FROM app.template_request WHERE user_id = $1 AND page_id = $2", [member.id, made.pageId])).rows).toHaveLength(1);
    }
  });

  it("answers 201 with the page, after the workspace's last top page, and counts the rows it wrote", async () => {
    const res = await member.ask(body({ template: "task-board" }));
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { pageId } = res.json<{ pageId: string }>();
    const top = await pool.query<{ key: string }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = 'workspace' AND id <> $2`, [WS, pageId]);
    expect((await pageOf(pageId))!.sort_key > top.rows[0]!.key).toBe(true);
    expect((await pageOf(pageId))!).toMatchObject({ parent_id: null, kind: "database", title: "Task board" });
    expect(rowsWritten.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });

  it("fills in the day the device sent and the person who asked", async () => {
    const made = await copy(member, { template: "project-brief", today: TOMORROW });
    const text = JSON.stringify((await bodyOf(made.pageId))!.toJSON());
    expect(text).toContain(`"targetId":"${TOMORROW}"`);
    expect(text).toContain(`"targetId":"${addDays(TOMORROW, 60)}"`);
    expect(text).toContain(`"targetId":"${member.id}"`);
    const board = await copy(member, { template: "task-board" });
    const cells = (await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE database_id = $1", [board.pageId])).rows.map((r) => r.cells);
    expect(cells.some((c) => Object.values(c).includes(member.id))).toBe(true);
    expect(cells.some((c) => Object.values(c).includes(TODAY))).toBe(true);
  });

  it("puts a copy in the person's Private section, where nobody else sees it", async () => {
    const made = await copy(member, { template: "project-tracker", destination: "private" });
    for (const p of await tree(made.pageId)) expect(p).toMatchObject({ scope: "private", owner_id: member.id });
    expect(await loadPageAccess(pool, member.id, made.pageId)).toBe("edit");
    expect(await loadPageAccess(pool, other.id, made.pageId)).toBe("none");
  });

  it("puts a copy inside a page the person can edit, in that page's section", async () => {
    const inside = await copy(member, { template: "team-handbook", destination: "page", parentId: "home" });
    expect(await pageOf(inside.pageId)).toMatchObject({ parent_id: "home", scope: "workspace" });
    const inPrivate = await copy(member, { template: "decision-log", destination: "page", parentId: "mine" });
    expect(await pageOf(inPrivate.pageId)).toMatchObject({ parent_id: "mine", scope: "private", owner_id: member.id });
  });

  it("answers the same request again with the same page, 200, and no second copy", async () => {
    const request = body({ template: "customer-list" });
    const first = await member.ask(request);
    const before = await pages();
    const again = await member.ask(request);
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(again.json()).toEqual(first.json());
    expect(await pages()).toBe(before);
  });

  it("makes one copy when the same request arrives twice at once", async () => {
    const request = body({ template: "project-tracker" });
    const before = await pages();
    const [a, b] = await Promise.all([member.ask(request), member.ask(request)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json()).toEqual(b.json());
    expect(await pages()).toBe(before + 9);
  });
});

describe("negative", () => {
  it("refuses guests, even one who can edit a page, and people not signed in", async () => {
    const res = await guest.ask(body({ destination: "page", parentId: "home" }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "templates are for members" });
    const anonymous = await app.inject({ method: "POST", url: "/api/templates", headers: { origin: ORIGIN, "x-workspace-id": WS }, payload: body() });
    expect(anonymous.statusCode).toBe(401);
    expect(await guest.ask(body(), { "x-workspace-id": OTHER_WS })).toMatchObject({ statusCode: 404 });
  });

  it("refuses a template, a request id or a day it can't use", async () => {
    const before = await pages();
    for (const [over, error] of [
      [{ template: "nothing" }, /no such template/],
      [{ template: "constructor" }, /no such template/],
      [{ requestId: "short" }, /request id/],
      [{ requestId: "has spaces in it, sixteen+" }, /request id/],
      [{ today: addDays(TODAY, -2) }, /more than a day from the server's/],
      [{ today: addDays(TODAY, 2) }, /more than a day from the server's/],
      [{ today: "2026-02-30" }, /more than a day from the server's/],
      [{ today: "13/12/2026" }, /more than a day from the server's/],
    ] as const) {
      const res = await member.ask(body(over));
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(error);
    }
    for (const bad of [{ ...body(), extra: 1 }, { ...body(), destination: "elsewhere" }, { ...body(), today: "2026-12-1" }, { ...body(), requestId: "x".repeat(65) }, { template: "meeting-notes" }]) {
      expect((await member.ask(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(await pages()).toBe(before);
  });

  it("refuses a place the person can't add pages to", async () => {
    const before = await pages();
    for (const [over, status, error] of [
      [{ destination: "page" }, 400, /name a page/],
      [{ destination: "top", parentId: "home" }, 400, /name a page/],
      [{ destination: "page", parentId: "nowhere" }, 404, /wasn't found/],
      [{ destination: "page", parentId: "far" }, 404, /wasn't found/],
      [{ destination: "page", parentId: "theirs" }, 404, /wasn't found/],
      [{ destination: "page", parentId: "db" }, 400, /not a database or a row/],
      [{ destination: "page", parentId: "old" }, 404, /wasn't found/],
    ] as const) {
      const res = await member.ask(body(over));
      expect(res.statusCode, JSON.stringify(over)).toBe(status);
      expect(res.json<{ error: string }>().error).toMatch(error);
    }
    expect(await pages()).toBe(before);
  });

  it("refuses a page the person can only view, by the page's own rules", async () => {
    // Members edit every workspace page today, so this is the place check standing on its own: someone the page's
    // rules give view only (a guest with a view share), however the session described them.
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES ('readonly', $1, 'a0009', 'Read only', 'page')", [WS]);
    const viewer = await signedIn("guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('readonly', $1, 'view')", [viewer.id]);
    expect(await loadPageAccess(pool, viewer.id, "readonly")).toBe("view");
    const asked = copyTemplate(pool, { ...asker(viewer), role: "member" }, { requestId: fresh(), template: "meeting-notes", destination: "page", parentId: "readonly", today: TODAY }, NOW);
    await expect(asked).rejects.toMatchObject({ status: 403, message: "you can view that page but not add pages to it" });
  });

  it("refuses the same request id for another template or another place", async () => {
    const request = body();
    expect((await member.ask(request)).statusCode).toBe(201);
    for (const over of [{ template: "weekly-plan" }, { destination: "private" }, { destination: "page", parentId: "home" }]) {
      const res = await member.ask({ ...request, ...over });
      expect(res.statusCode, JSON.stringify(over)).toBe(409);
      expect(res.json<{ error: string }>().error).toMatch(/already used/);
    }
    expect((await stranger.ask(request)).statusCode).toBe(201);
  });

  it("refuses the same request id sent at once for two templates: one copy, one refusal", async () => {
    const request = body();
    const before = await pages();
    const answers = await Promise.all([member.ask({ ...request, template: "meeting-notes" }), member.ask({ ...request, template: "onboarding" })]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409]);
    expect(await pages()).toBe(before + 1);
  });

  it("refuses the same request id sent at once for one template in two places, saying it was used", async () => {
    // Same ids, different operations: the ledger refuses the later one, which is then answered from the record.
    for (let i = 0; i < 3; i++) {
      const request = body();
      const before = await pages();
      const answers = await Promise.all([member.ask({ ...request, destination: "top" }), member.ask({ ...request, destination: "private" })]);
      expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409]);
      expect(answers.find((a) => a.statusCode === 409)!.json()).toEqual({ error: "this request was already used for another template or place; make a new one" });
      expect(await pages()).toBe(before + 1);
    }
  });

  it("keeps nothing when any part of the copy is refused", async () => {
    const requestId = fresh();
    // Something already holds the id one of the copy's properties would take: the upload refuses it, and nothing of
    // the copy is kept, its pages and bodies included.
    const taken = `p_${derived(member.id, requestId, "property:board.status", 22)}`;
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, 'db', $2, 'workspace', 'a0', $3)", [
      taken,
      WS,
      JSON.stringify({ id: taken, name: "Taken", type: "text", version: 0, deletedAt: null }),
    ]);
    const before = await pages();
    const res = await member.ask(body({ requestId, template: "task-board" }));
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/^the copy couldn't be made: /);
    expect(await pages()).toBe(before);
    expect((await pool.query("SELECT 1 FROM app.template_request WHERE request_id = $1", [requestId])).rows).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [`p_${derived(member.id, requestId, "page:board/first", 22)}`])).rows).toHaveLength(0);
    // Asked again once the clash is gone, the same request makes its copy: nothing of the refused one was kept.
    await pool.query("DELETE FROM app.database_property WHERE id = $1", [taken]);
    expect((await member.ask(body({ requestId, template: "task-board" }))).statusCode).toBe(201);
  });

  it("says the place was lost when the upload refuses a page", async () => {
    const requestId = fresh();
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES ($1, $2, 'z', 'Taken', 'page')", [`p_${derived(member.id, requestId, "page:notes", 22)}`, OTHER_WS]);
    const res = await member.ask(body({ requestId }));
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: string }>().error).toBe("you can no longer add pages there");
  });

  it("says a place was lost when the upload refuses for access", async () => {
    // A member removed from the workspace after the place was checked: the upload refuses every page.
    const gone = await signedIn("member");
    const requestId = fresh();
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [gone.id]);
    await expect(copyTemplate(pool, asker(gone), { requestId, template: "meeting-notes", destination: "top", parentId: null, today: TODAY }, NOW)).rejects.toMatchObject({ status: 404, message: /no longer add pages/ });
  });

  it("limits how many copies one person asks for in a minute, and says so", async () => {
    const limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, templateLimiter: new LinkLimiter({ max: 2 }) });
    try {
      const ask = (requestId: string) => limited.inject({ method: "POST", url: "/api/templates", headers: { origin: ORIGIN, "x-workspace-id": WS, cookie: member.cookie() }, payload: body({ requestId }) });
      expect((await ask(fresh())).statusCode).toBe(201);
      expect((await ask(fresh())).statusCode).toBe(201);
      const third = await ask(fresh());
      expect([third.statusCode, third.json()]).toEqual([429, { error: "too many copies at once; try again in a minute" }]);
    } finally {
      await limited.close();
    }
  });

  it("answers 404 when the page it goes in is trashed between the check and the copy", async () => {
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES ('soon_trashed', $1, 'a0010', 'Soon trashed', 'page')", [WS]);
    const before = await pages();
    // The upload's own parent check refuses it as invalid; the answer is the place check's, not the upload's wording.
    let trashed = false;
    const trashing = new Proxy(pool, {
      get(target, key) {
        if (key === "query")
          return async (text: unknown, values?: unknown[]) => {
            if (!trashed && typeof text === "string" && text.startsWith("SELECT max(sort_key")) {
              trashed = true;
              await target.query("UPDATE app.page SET trashed_at = now() WHERE id = 'soon_trashed'");
            }
            return target.query(text as string, values);
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as pg.Pool;
    await expect(
      copyTemplate(trashing, asker(member), { ...(body({ destination: "page" }) as { requestId: string; template: string; destination: "page"; today: string }), parentId: "soon_trashed" }, now),
    ).rejects.toMatchObject({ status: 404, message: "the page it goes in wasn't found" });
    expect(trashed).toBe(true);
    expect(await pages()).toBe(before);
  });

  it("doesn't count a refusal from before, under the same install id, as the copy made", async () => {
    const requestId = fresh();
    // Someone uploads, under the template's install id, the copy's top page with a parent they can't use: it's refused
    // and the ledger keeps the refusal. The copy then sees a duplicate of a refused operation, and must not record it.
    const ops = operationsOf(
      instantiate(templateById("meeting-notes")!, {
        pageId: (key) => `p_${derived(member.id, requestId, `page:${key}`, 22)}`,
        propertyId: (key) => `p_${derived(member.id, requestId, `property:${key}`, 22)}`,
        otherId: (key) => `t_${derived(member.id, requestId, `other:${key}`, 22)}`,
        today: TODAY,
        me: member.id,
        afterKey: afterKeyOf(await lastTopKey(), member.id, requestId),
      }),
      WS,
      null,
      "workspace",
    ).map((op) => ({ ...op, createdAt: now }));
    await pool.query("INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status) VALUES ($1, $2, $3, $4, 'rejected:forbidden')", [member.id, `template.${requestId}`, ops[0]!.opId, ops[0]!.hash]);
    const before = await pages();
    await expect(copy(member, { requestId })).rejects.toMatchObject({ status: 404 });
    expect(await pages()).toBe(before);
    expect((await pool.query("SELECT 1 FROM app.template_request WHERE user_id = $1 AND request_id = $2", [member.id, requestId])).rows).toHaveLength(0);
  });

  it("throws what isn't a refusal, and keeps nothing", async () => {
    const closed = { connect: async () => Promise.reject(new Error("connection refused")), query: pool.query.bind(pool) } as unknown as typeof pool;
    await expect(copyTemplate(closed, asker(member), { requestId: fresh(), template: "meeting-notes", destination: "top", parentId: null, today: TODAY }, NOW)).rejects.toThrow(/connection refused/);
  });
});

describe("edge cases", () => {
  it("takes request ids of 16 and 64 characters, not 15 or 65", async () => {
    expect((await copy(member, { requestId: "a".repeat(16) })).repeated).toBe(false);
    expect((await copy(member, { requestId: "B-_".repeat(21) + "c" })).repeated).toBe(false);
    await expect(copy(member, { requestId: "a".repeat(15) })).rejects.toBeInstanceOf(TemplateRequestError);
    await expect(copy(member, { requestId: "a".repeat(65) })).rejects.toBeInstanceOf(TemplateRequestError);
  });

  it("takes the server's day, the day before and the day after, at either end of the server's day", () => {
    const midnight = Date.UTC(2026, 11, 13, 0, 0, 0);
    const last = Date.UTC(2026, 11, 13, 23, 59, 59);
    for (const at of [midnight, last]) {
      expect(plausibleDay("2026-12-12", at)).toBe(true);
      expect(plausibleDay("2026-12-13", at)).toBe(true);
      expect(plausibleDay("2026-12-14", at)).toBe(true);
      expect(plausibleDay("2026-12-11", at)).toBe(false);
      expect(plausibleDay("2026-12-15", at)).toBe(false);
    }
    expect(plausibleDay("2027-01-01", Date.UTC(2026, 11, 31, 12))).toBe(true);
    expect(plausibleDay("2028-02-29", Date.UTC(2028, 1, 28, 12))).toBe(true);
    expect(plausibleDay("", NOW)).toBe(false);
  });

  it("answers an old retry with the copy it made, even after the copy was deleted", async () => {
    const request = body();
    const first = await member.ask(request);
    const { pageId } = first.json<{ pageId: string }>();
    await pool.query("DELETE FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
    await pool.query("DELETE FROM app.page WHERE id = $1", [pageId]);
    const before = await pages();
    const again = await member.ask(request);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ pageId });
    expect(await pages()).toBe(before);
  });

  it("gives two people using the same request id copies of their own", async () => {
    const requestId = fresh();
    const mine = await copy(member, { requestId });
    const theirs = await copy(other, { requestId });
    expect(mine.pageId).not.toBe(theirs.pageId);
    expect(await pageOf(theirs.pageId)).toMatchObject({ workspace_id: WS });
  });

  it("skips siblings' keys that aren't sort keys, and copies after the last real one", async () => {
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES ('odd_key', $1, '~', 'Odd', 'page'), ('spaced_key', $1, 'zz z', 'Spaced', 'page')", [WS]);
    try {
      const made = await copy(member);
      const key = (await pageOf(made.pageId))!.sort_key;
      expect(isKey(key)).toBe(true);
      const real = await pool.query<{ key: string }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = 'workspace' AND id NOT IN ($2, 'odd_key', 'spaced_key')`, [WS, made.pageId]);
      expect(key > real.rows[0]!.key).toBe(true);
    } finally {
      await pool.query("DELETE FROM app.page WHERE id IN ('odd_key', 'spaced_key')");
    }
  });

  it("refuses with 409 when there's no room after the last sibling's key, and keeps nothing", async () => {
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, kind) VALUES ('full_parent', $1, 'a0011', 'Full', 'page'), ('full_child', $1, $2, 'Last', 'page')", [WS, "z".repeat(200)]);
    await pool.query("UPDATE app.page SET parent_id = 'full_parent' WHERE id = 'full_child'");
    const before = await pages();
    await expect(copy(member, { destination: "page", parentId: "full_parent" })).rejects.toMatchObject({ status: 409, message: "there's no room after the last page there; move it and try again" });
    expect(await pages()).toBe(before);
  });

  it("gives copies made at the same moment into one place different keys, in order after the last sibling", async () => {
    const last = await lastTopKey();
    const made = await Promise.all([copy(member), copy(member), copy(other), copy(member)]);
    const keys = await Promise.all(made.map(async (m) => (await pageOf(m.pageId))!.sort_key));
    expect(new Set(keys).size).toBe(4);
    for (const key of keys) expect(key > last).toBe(true);
  });

  it("makes the top key from the last sibling and the request, the same for a repeat and near the longest key", () => {
    const a = afterKeyOf("a0005", "u_1", "request-aaaaaaaa");
    expect(a).toMatch(/^a0006[0-9A-Za-z]{5}[0-9A-Za-y]$/);
    expect(afterKeyOf("a0005", "u_1", "request-aaaaaaaa")).toBe(a);
    expect(afterKeyOf("a0005", "u_1", "request-bbbbbbbb")).not.toBe(a);
    expect(afterKeyOf("a0005", "u_2", "request-aaaaaaaa")).not.toBe(a);
    expect(afterKeyOf(null, "u_1", "request-aaaaaaaa").startsWith("a0000")).toBe(true);
    // 193 characters plus 6 is the most a key it hands on may be; longer, and the copy goes just after the sibling.
    expect(afterKeyOf("a".repeat(193), "u_1", "request-aaaaaaaa")).toHaveLength(199);
    expect(afterKeyOf("a".repeat(194), "u_1", "request-aaaaaaaa")).toBe("a".repeat(194));
    expect(() => afterKeyOf("z".repeat(200), "u_1", "request-aaaaaaaa")).toThrow(TemplateRequestError);
  });

  it("answers a retry sent after midnight with the copy made the day before", async () => {
    const requestId = fresh();
    const first = await copy(member, { requestId });
    const later = await copy(member, { requestId, today: TOMORROW }, NOW + 24 * 3600 * 1000);
    expect(later).toEqual({ pageId: first.pageId, repeated: true });
    // Even when the new day would have been refused as a fresh request.
    const stale = await copy(member, { requestId, today: TOMORROW }, NOW + 7 * 24 * 3600 * 1000);
    expect(stale).toEqual({ pageId: first.pageId, repeated: true });
  });

  it("refuses one person's request id sent at once in two workspaces: one copy, one refusal", async () => {
    const both = await signedIn("member");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [OTHER_WS, both.id]);
    const requestId = fresh();
    const answers = await Promise.allSettled([copy(both, { requestId }), copyTemplate(pool, asker(both, OTHER_WS), { ...body({ requestId }), parentId: null } as never, now)]);
    expect(answers.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(answers.find((a) => a.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  });

  it("puts the first page of an empty Private section first", async () => {
    const fresh_ = await signedIn("member");
    const made = await copy(fresh_, { destination: "private" });
    // The first key, then characters from the request so copies at the same moment don't tie.
    expect((await pageOf(made.pageId))!.sort_key).toMatch(/^a0000[0-9A-Za-z]{6}$/);
  });

  it("writes operations that name the destination only on the copy's top page", () => {
    const copied = instantiate(TEMPLATES.find((t) => t.id === "team-handbook")!, { pageId: (k) => `id_${k}`, propertyId: (k) => `p_${k.padEnd(22, "x")}`, otherId: (k) => k, today: TODAY, me: "u", afterKey: null });
    const ops = operationsOf(copied, WS, "home", "workspace");
    expect(ops.map((o) => [o.id, o.data["parent_id"]])).toEqual([
      ["id_handbook", "home"],
      ["id_about", "id_handbook"],
      ["id_working", "id_handbook"],
      ["id_tools", "id_handbook"],
    ]);
    for (const op of ops) expect(op).toMatchObject({ op: "PUT", opId: `page.${op.id}`, createdAt: 0 });
  });

  it("keeps the record when the person is removed, and drops it with their account", async () => {
    const leaving = await signedIn("member");
    const made = await copy(leaving);
    expect((await pool.query("SELECT 1 FROM app.template_request WHERE user_id = $1", [leaving.id])).rows).toHaveLength(1);
    await pool.query("DELETE FROM app.page WHERE id = $1", [made.pageId]);
    await pool.query('DELETE FROM auth."user" WHERE id = $1', [leaving.id]);
    expect((await pool.query("SELECT 1 FROM app.template_request WHERE user_id = $1", [leaving.id])).rows).toHaveLength(0);
  });
});
