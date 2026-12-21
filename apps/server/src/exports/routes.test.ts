import { testDatabase } from "@workspace/db/testing";
import type { Role } from "@workspace/access";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { DEV_SECRET } from "@workspace/tokens";
import { memoryTransport } from "../mail.ts";
import { LinkLimiter } from "../links.ts";
import { ExportFiles } from "./files.ts";
import { inlineBuild } from "./host.ts";
import { ExportError, type ExportView } from "./jobs.ts";
import { exportAs } from "./operator.ts";
import { registerExports } from "./routes.ts";
import { ExportRunner } from "./runner.ts";
import { docOf, everything, paragraph, TestWorkspace, unzipped } from "./testing.ts";

/** The export routes, and `admin export` (docs/design/workspace-export.md; decision 0120). */
vi.setConfig({ testTimeout: 30_000 });

const db = await testDatabase();
const pool = db.pool;
let root: string;
/** Outside the attachments, where an operator writes an export. */
let elsewhere: string;
let files: DiskFiles;
let exports: ExportFiles;
let runner: ExportRunner;
let app: FastifyInstance;

/** Signed in as the `x-user` header says, in the workspace `x-workspace` names, with the role the database has. */
function server(more: Partial<Parameters<typeof registerExports>[1]> = {}): FastifyInstance {
  const made = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  made.setErrorHandler((error, _request, reply) => {
    if (error instanceof ExportError) return reply.status(error.status).send({ error: error.message });
    return reply.status((error as { statusCode?: number }).statusCode ?? 500).send({ error: (error as Error).message });
  });
  const account = async (request: { headers: Record<string, unknown> }) => {
    if (request.headers["x-user"] === undefined) throw new ExportError(401, "not signed in");
    return { id: String(request.headers["x-user"]) };
  };
  registerExports(made, {
    pool,
    exports,
    runner,
    account: account as never,
    session: (async (request: { headers: Record<string, unknown> }) => {
      const { id } = await account(request);
      const workspaceId = String(request.headers["x-workspace"]);
      const { rows } = await pool.query<{ role: Role }>("SELECT role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2 AND removed_at IS NULL", [workspaceId, id]);
      if (rows[0] === undefined) throw new ExportError(403, "not a member");
      return { userId: id, workspaceId, role: rows[0].role };
    }) as never,
    ...more,
  });
  return made;
}
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-export-routes-"));
  elsewhere = await mkdtemp(join(tmpdir(), "fw-export-operator-"));
  files = new DiskFiles(root);
  exports = new ExportFiles(join(root, "exports"));
  runner = new ExportRunner({ pool, exports, files, scanned: false, host: inlineBuild, renewMs: 50 });
  app = server();
});
afterAll(async () => {
  await runner.stop();
  await app.close();
  await db.drop();
  await rm(root, { recursive: true, force: true });
  await rm(elsewhere, { recursive: true, force: true });
});

const as = (ws: TestWorkspace, userId: string, on: () => FastifyInstance = () => app) => {
  const headers = { "x-user": userId, "x-workspace": ws.id };
  return {
    ask: () => on().inject({ method: "POST", url: "/api/exports", headers, payload: {} }),
    list: () => on().inject({ method: "GET", url: "/api/exports", headers }),
    remove: (id: string) => on().inject({ method: "DELETE", url: `/api/exports/${id}`, headers }),
    download: (id: string) => on().inject({ method: "GET", url: `/api/exports/${id}/download`, headers }),
  };
};
async function made(name = "Acme") {
  const ws = await TestWorkspace.create(pool, root, name);
  const ann = await ws.person("Ann", "owner");
  await ws.page("Home", { doc: docOf(paragraph("b1", "home text")) });
  return { ws, ann, annIs: as(ws, ann) };
}

describe("positive", () => {
  it("makes, lists, downloads and deletes an export", async () => {
    const { annIs } = await made("Café: 李");
    const asked = await annIs.ask();
    expect(asked.statusCode).toBe(201);
    const { id } = asked.json<ExportView>();
    expect(asked.json()).toMatchObject({ state: "queued", scope: "workspace", problem: null, expiresAt: null });
    await runner.idle();
    const listed = await annIs.list();
    expect(listed.headers["cache-control"]).toBe("no-store");
    expect(listed.json()).toMatchObject({ scope: "workspace", left: 2, exports: [{ id, state: "ready", done: 1, total: 1 }] });
    const got = await annIs.download(id);
    expect(got.statusCode).toBe(200);
    expect(got.headers).toMatchObject({ "content-type": "application/zip", "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" });
    expect(Number(got.headers["content-length"])).toBe(got.rawPayload.length);
    expect(decodeURIComponent(String(got.headers["content-disposition"]))).toMatch(/^attachment;.*Café.*李 \d{4}-\d\d-\d\d\.zip/);
    const zip = join(root, "got.zip");
    await writeFile(zip, got.rawPayload);
    expect(everything(await unzipped(zip))).toContain("home text");
    const gone = await annIs.remove(id);
    expect(gone.json()).toMatchObject({ id, state: "deleted" });
    expect(await readdir(exports.root)).not.toContain(id);
    expect((await annIs.download(id)).statusCode).toBe(404);
    expect((await annIs.remove(id)).statusCode).toBe(409);
  });

  it("offers a member an export of their own Private pages, and shows nobody another person's", async () => {
    const { ws, annIs } = await made();
    const benIs = as(ws, await ws.person("Ben", "member"));
    expect((await benIs.list()).json()).toMatchObject({ scope: "private", left: 3, exports: [] });
    expect((await benIs.ask()).json()).toMatchObject({ scope: "private" });
    await runner.idle();
    expect((await benIs.list()).json<{ exports: unknown[] }>().exports).toHaveLength(1);
    expect((await annIs.list()).json<{ exports: unknown[] }>().exports).toHaveLength(0);
  });

  it("is wired into the server, behind its own sign-in, with its own errors", async () => {
    const whole = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: "http://localhost:5173", mail: memoryTransport(), files, exports: { files: exports, runner } });
    for (const [method, url] of [["GET", "/api/exports"], ["GET", "/api/exports/x/download"], ["DELETE", "/api/exports/x"]] as const) {
      expect((await whole.inject({ method, url })).statusCode, url).toBe(401);
    }
    expect((await whole.inject({ method: "POST", url: "/api/exports", payload: {} })).statusCode).toBe(401);
    await whole.close();
    const without = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: "http://localhost:5173", mail: memoryTransport(), files });
    const res = await without.inject({ method: "GET", url: "/api/exports" });
    expect([res.statusCode, res.json()]).toEqual([503, { error: "exports aren't set up on this server" }]);
    await without.close();
  });

  it("writes, for an operator, the export the person would get, to a file only they can read, and records it", async () => {
    const { ws, ann } = await made();
    const ben = await ws.person("Ben", "member");
    await ws.page("Ben's own", { owner: ben, doc: docOf(paragraph("b1", "private to ben")) });
    const lines: string[] = [];
    const deps = { files, scanned: false, operator: "ops" };
    const [annZip, benZip] = [join(elsewhere, "ann.zip"), join(elsewhere, "ben.zip")];
    expect(await exportAs(pool, [`${ann.toUpperCase()}@example.test `, ws.id, annZip], (l) => lines.push(l), deps)).toBe(0);
    expect(await exportAs(pool, [ben, ws.id, benZip], (l) => lines.push(l), deps)).toBe(0);
    const anns = everything(await unzipped(annZip));
    expect(anns).toContain("home text");
    expect(anns).not.toContain("private to ben");
    const bens = everything(await unzipped(benZip));
    expect(bens).toContain("private to ben");
    expect(bens).not.toContain("home text");
    expect(lines.join("\n")).toContain("give it to nobody else");
    const { rows } = await pool.query("SELECT created_by, scope, state, operator FROM app.export_job WHERE workspace_id = $1 ORDER BY scope DESC", [ws.id]);
    expect(rows).toEqual([{ created_by: ann, scope: "workspace", state: "deleted", operator: "ops" }, { created_by: ben, scope: "private", state: "deleted", operator: "ops" }]);
    // Not the person's own doing: neither listed for them nor taken from their day.
    expect((await as(ws, ann).list()).json()).toMatchObject({ left: 3, exports: [] });
    expect((await readdir(elsewhere)).sort()).toEqual(["ann.zip", "ben.zip"]);
  });
});

describe("negative", () => {
  it("gives anyone else, an owner included, the 404 a missing export gets", async () => {
    const { ws, annIs } = await made();
    const { id } = (await annIs.ask()).json<ExportView>();
    await runner.idle();
    const missing = `x_${"A".repeat(22)}`;
    for (const other of [as(ws, await ws.person("Zoe", "owner")), as(ws, await ws.person("Gus", "guest"))]) {
      for (const res of [await other.download(id), await other.remove(id), await other.download(missing), await other.remove(missing)]) {
        expect([res.statusCode, res.json()]).toEqual([404, { error: "export not found" }]);
      }
    }
    expect((await annIs.download(id)).statusCode).toBe(200);
  });

  it("refuses a guest, a body with anything in it or none, someone signed out, and too many tries", async () => {
    const { ws, ann, annIs } = await made();
    const gusIs = as(ws, await ws.person("Gus", "guest"));
    expect([(await gusIs.ask()).statusCode, (await gusIs.list()).statusCode]).toEqual([403, 403]);
    const headers = { "x-user": ann, "x-workspace": ws.id };
    expect((await app.inject({ method: "POST", url: "/api/exports", headers, payload: { userId: "u_other" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/exports", headers })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: `/api/exports/x_${"A".repeat(22)}/download` })).statusCode).toBe(401);
    const strict = server({ runner: null, limiter: new LinkLimiter({ max: 1, windowMs: 60_000 }) });
    const limited = as(ws, ann, () => strict);
    expect([(await limited.ask()).statusCode, (await limited.ask()).statusCode]).toEqual([201, 429]);
    expect((await annIs.ask()).statusCode).toBe(409);
    await strict.close();
  });

  it("writes nothing for an operator when the person isn't there, is a guest, the file exists, or there is no room", async () => {
    const { ws, ann } = await made();
    const gus = await ws.person("Gus", "guest");
    const lines: string[] = [];
    const deps = { files, scanned: false, operator: "ops" };
    const run = (person: string, path: string, more = {}) => exportAs(pool, [person, ws.id, path], (l) => lines.push(l), { ...deps, ...more });
    const taken = join(elsewhere, "taken.zip");
    await writeFile(taken, "mine");
    expect([await run("nobody@example.test", join(elsewhere, "a.zip")), await run(gus, join(elsewhere, "a.zip")), await run(ann, taken), await run(ann, join(elsewhere, "a.zip"), { free: async () => 0 })]).toEqual([1, 1, 1, 1]);
    expect(lines).toEqual([expect.stringContaining("isn't in"), expect.stringContaining("guests can't export"), `${taken} is already there`, expect.stringContaining("free disk space")]);
    expect((await readdir(elsewhere)).filter((f) => f === "a.zip" || f.startsWith("."))).toEqual([]);
    await expect(run(ann, join(elsewhere, "a.zip"), { files: { root, has: async () => { throw new Error("disk trouble"); } } })).resolves.toBe(0);
    await ws.file(await ws.page("F"), "f.txt", "f");
    await expect(run(ann, join(elsewhere, "b.zip"), { files: { root, has: async () => { throw new Error("disk trouble"); } } })).rejects.toThrow("disk trouble");
    await expect(readdir(elsewhere)).resolves.not.toContain("b.zip");
  });

  it("writes no operator's export in the attachments' folder, which is backed up, and leaves nothing when stopped", async () => {
    const { ws, ann } = await made();
    const lines: string[] = [];
    const run = (path: string, signal?: AbortSignal, has = files.has.bind(files)) =>
      exportAs(pool, [ann, ws.id, path], (l) => lines.push(l), { files: { root, has } as never, scanned: false, operator: "ops", ...(signal === undefined ? {} : { signal }) });
    expect([await run(join(root, "in.zip")), await run(join(root, "exports", "in.zip"))]).toEqual([1, 1]);
    expect(lines.every((l) => l.includes("which is backed up"))).toBe(true);
    await ws.file(await ws.page("F"), "f.txt", "f");
    const before = await readdir(elsewhere);
    const stop = new AbortController();
    const stopped = join(elsewhere, "stopped.zip");
    expect(await run(stopped, stop.signal, async () => (stop.abort(), true))).toBe(1);
    expect(lines.at(-1)).toBe("stopped; nothing was written");
    expect(await readdir(elsewhere)).toEqual(before);
  });
});

describe("edge cases", () => {
  it("refuses a download once the person's role is gone or the file is, and cancels one still waiting", async () => {
    const { ws, ann, annIs } = await made();
    const { id } = (await annIs.ask()).json<ExportView>();
    await runner.idle();
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    expect((await annIs.download(id)).statusCode).toBe(404);
    await pool.query("UPDATE app.workspace_member SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    await exports.remove(id);
    expect((await annIs.download(id)).statusCode).toBe(404);
    const quiet = server({ runner: null });
    const waiting = as(ws, ann, () => quiet);
    const next = (await waiting.ask()).json<ExportView>();
    expect((await waiting.download(next.id)).statusCode).toBe(404);
    expect((await waiting.remove(next.id)).json()).toMatchObject({ state: "cancelled" });
    await quiet.close();
  });

  it("answers no HEAD, which would read the whole file to send none of it", async () => {
    const { ws, ann, annIs } = await made();
    const { id } = (await annIs.ask()).json<ExportView>();
    await runner.idle();
    const head = await app.inject({ method: "HEAD", url: `/api/exports/${id}/download`, headers: { "x-user": ann, "x-workspace": ws.id } });
    expect(head.statusCode).toBe(404);
    expect((await annIs.download(id)).statusCode).toBe(200);
  });
});
