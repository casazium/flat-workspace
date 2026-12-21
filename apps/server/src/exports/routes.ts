import type { Role } from "@workspace/access";
import { safeName } from "@workspace/export/workspace";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { disposition } from "../attachments/kind.ts";
import { LinkLimiter } from "../links.ts";
import type { ExportFiles } from "./files.ts";
import { downloadable, ExportError, exportsLeft, exportView, ownExport, recentExports, requestExport, scopeFor } from "./jobs.ts";
import { discardExport, type ExportRunner } from "./runner.ts";

/**
 * The export routes (docs/design/workspace-export.md, "The download"; decision 0120). An export is seen, downloaded
 * and deleted only by the person who asked for it: anyone else, an owner included, gets the 404 a missing one gets.
 *
 * The download is a plain link the browser follows, so it carries only the session's cookie, and answers with a file
 * that is never kept by a cache or shown in place.
 */
export type ExportRouteOptions = {
  pool: pg.Pool;
  /** null when the server keeps no files: the routes answer 503. */
  exports: ExportFiles | null;
  runner: ExportRunner | null;
  account: (request: FastifyRequest) => Promise<{ id: string }>;
  session: (request: FastifyRequest) => Promise<{ userId: string; workspaceId: string; role: Role }>;
  limiter?: LinkLimiter;
};

const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 80 } } };
const empty = { type: "object", additionalProperties: false, properties: {} };

export function registerExports(app: FastifyInstance, { pool, exports, runner, account, session, limiter = new LinkLimiter({ max: 10, windowMs: 60_000 }) }: ExportRouteOptions): void {
  const store = (): ExportFiles => {
    if (exports === null) throw new ExportError(503, "exports aren't set up on this server");
    return exports;
  };

  // An empty JSON body: a type no cross-site form or bodiless fetch sends without asking first.
  app.post("/api/exports", { schema: { body: empty } }, async (request, reply) => {
    store();
    const me = await session(request);
    if (!limiter.allow(me.userId)) throw new ExportError(429, "too many tries; try again in a minute");
    const job = await requestExport(pool, me);
    void runner?.kick();
    return reply.status(201).header("cache-control", "no-store").send(exportView(job));
  });

  /** The person's own exports of the workspace, what they may export, and how many more today. */
  app.get("/api/exports", async (request, reply) => {
    store();
    const me = await session(request);
    const scope = scopeFor(me.role);
    if (scope === null) throw new ExportError(403, "guests can't export");
    reply.header("cache-control", "no-store");
    return { scope, left: await exportsLeft(pool, me.userId), exports: (await recentExports(pool, me.userId, me.workspaceId)).map(exportView) };
  });

  app.delete<{ Params: { id: string } }>("/api/exports/:id", { schema: { params } }, async (request, reply) => {
    const files = store();
    const me = await account(request);
    const job = await ownExport(pool, request.params.id, me.id);
    if (!(await discardExport(pool, files, runner, job))) throw new ExportError(409, "this export has already ended");
    reply.header("cache-control", "no-store");
    return exportView(await ownExport(pool, job.id, me.id));
  });

  // No HEAD: answering one would read the whole file to send none of it.
  app.get<{ Params: { id: string } }>("/api/exports/:id/download", { schema: { params }, exposeHeadRoute: false }, async (request, reply) => {
    const files = store();
    const me = await account(request);
    const job = await downloadable(pool, request.params.id, me.id);
    const file = await files.open(job.id, job.token!);
    if (file === null) throw new ExportError(404, "export not found");
    const { size } = await file.stat();
    reply.headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "content-disposition": disposition("application/zip", `${safeName(job.workspaceName)} ${job.finishedAt!.toISOString().slice(0, 10)}.zip`),
      "content-length": String(size),
    });
    reply.type("application/zip");
    return reply.send(file.createReadStream());
  });
}
