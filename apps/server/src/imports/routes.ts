import type { Role } from "@workspace/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import type pg from "pg";
import { memberSession } from "../accounts.ts";
import { lockWorkspaces } from "../upload/store.ts";
import { lastTakenBack, lookBack, refusal, takeBack } from "./back.ts";
import { loadEarlier, recordKey } from "./earlier.ts";
import {
  confirmBeside,
  confirmChoices,
  createJob,
  declareFile,
  destinationOf,
  filesOf,
  ImportError,
  jobView,
  loadJob,
  MAX_PIECE_BYTES,
  MAX_SOURCE_KEY,
  oursChoices,
  own,
  recordReceived,
  saveDraft,
  transition,
  visible,
  type Asker,
  type Job,
} from "./jobs.ts";
import { planExport } from "./ours.ts";
import { NO_EARLIER, planImport, type Choices } from "./plan.ts";
import { JOB_ID, type RawFiles } from "./raw.ts";
import { inTransaction } from "./write.ts";
import { removeIfIdle, type ImportRunner } from "./runner.ts";

/**
 * The import routes (docs/design/m4-import.md, "Jobs"; decision 0061). JSON in and out, except the file pieces, which
 * are `application/octet-stream`, a type no cross-site form can send. A job is named by its id; whoever asks must be
 * its member, or an owner or admin of its workspace to look or cancel. Everything else gets the same 404.
 */
export type ImportRouteOptions = {
  pool: pg.Pool;
  /** null when the server keeps no files: the routes answer 503. */
  raw: RawFiles | null;
  runner: ImportRunner | null;
  quotaBytes: number;
  account: (request: FastifyRequest) => Promise<{ id: string }>;
  /** The signed-in member in the workspace the request's header names. */
  session: (request: FastifyRequest) => Promise<{ userId: string; workspaceId: string; role: Role }>;
};

const text = (maxLength: number, minLength = 0) => ({ type: "string", minLength, maxLength });
const id = { type: "object", additionalProperties: false, required: ["id"], properties: { id: text(80, 1) } };

export function registerImports(app: FastifyInstance, { pool, raw, runner, quotaBytes, account, session }: ImportRouteOptions): void {
  const store = (): RawFiles => {
    if (raw === null) throw new ImportError(503, "imports aren't set up on this server");
    return raw;
  };

  /** The job the request names, if the signed-in account may see it, and who they are in its workspace. */
  async function jobFor(request: FastifyRequest<{ Params: { id: string } }>): Promise<{ job: Job; asker: Asker }> {
    const me = await account(request);
    if (!JOB_ID.test(request.params.id)) throw new ImportError(404, "import not found");
    const job = await loadJob(pool, request.params.id);
    const member = job === null ? null : await memberSession(pool, me.id, job.workspaceId);
    const asker: Asker = { userId: me.id, role: member?.role ?? null };
    return { job: visible(job, asker), asker };
  }

  /** `asker`: named where the job may have ended, and so might be taken back. */
  const show = async (job: Job, userId: string, asker?: Asker) => jobView(job, await filesOf(pool, job.id), userId, asker !== undefined && (await refusal(pool, job, asker)) === null);

  app.post<{ Body: { destination: "page" | "top" | "private"; parentId?: string; sourceKey: string } }>(
    "/api/imports",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["destination", "sourceKey"],
          properties: { destination: { enum: ["page", "top", "private"] }, parentId: text(200, 1), sourceKey: text(MAX_SOURCE_KEY, 1) },
        },
      },
    },
    async (request, reply) => {
      store();
      const me = await session(request);
      const job = await createJob(pool, { userId: me.userId, role: me.role, workspaceId: me.workspaceId, destination: request.body.destination, parentId: request.body.parentId ?? null, sourceKey: request.body.sourceKey });
      reply.status(201);
      return show(job, me.userId);
    },
  );

  /** The workspace's imports: your own, or every one for an owner or admin. */
  app.get("/api/imports", async (request) => {
    const me = await session(request);
    if (me.role === "guest") throw new ImportError(403, "guests can't import");
    const all = me.role === "owner" || me.role === "admin";
    const found = await pool.query<{ id: string }>(
      `SELECT id FROM app.import_job WHERE workspace_id = $1 AND ($2 OR created_by = $3) ORDER BY created_at DESC LIMIT 50`,
      [me.workspaceId, all, me.userId],
    );
    const jobs = await Promise.all(found.rows.map((r) => loadJob(pool, r.id)));
    return { imports: await Promise.all(jobs.filter((j): j is Job => j !== null).map((j) => show(j, me.userId, { userId: me.userId, role: me.role }))) };
  });

  app.get<{ Params: { id: string } }>("/api/imports/:id", { schema: { params: id } }, async (request) => {
    const { job, asker } = await jobFor(request);
    return show(job, asker.userId, asker);
  });

  // A piece at a time, each in order, so a dropped connection resumes where it stopped.
  const appending = new Map<string, Promise<unknown>>();
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    scope.put<{ Params: { id: string }; Querystring: { path: string; offset: number; size: number } }>(
      "/api/imports/:id/files",
      {
        bodyLimit: MAX_PIECE_BYTES + 1,
        schema: {
          params: id,
          querystring: {
            type: "object",
            additionalProperties: false,
            required: ["path", "offset", "size"],
            properties: { path: text(1024, 1), offset: { type: "integer", minimum: 0 }, size: { type: "integer", minimum: 0 } },
          },
        },
        // Numbers arrive as text in a query; only these two are converted, and only from digits.
        preValidation: async (request) => {
          const q = request.query as Record<string, unknown>;
          for (const k of ["offset", "size"]) if (typeof q[k] === "string" && /^\d{1,15}$/.test(q[k])) q[k] = Number(q[k]);
        },
      },
      async (request) => {
        const files = store();
        const { job, asker } = await jobFor(request);
        own(job, asker);
        const { path, offset, size } = request.query;
        if (offset > size) throw new ImportError(400, "the piece starts past the end of the file");
        await declareFile(pool, job, path, size, quotaBytes);
        const key = `${job.id}\u0000${path}`;
        if (appending.has(key)) throw new ImportError(409, "a piece of this file is already arriving; send the next when it's done");
        const work = files.append(job.id, path, offset, size, request.body as Readable, MAX_PIECE_BYTES);
        appending.set(key, work);
        try {
          const received = await work;
          await recordReceived(pool, job.id, path, received);
          return { path, size, received };
        } finally {
          appending.delete(key);
        }
      },
    );
  });

  // Both take an empty JSON body (M7 PR 6): a type no cross-site form or bodiless fetch sends without asking first.
  const empty = { type: "object", additionalProperties: false, properties: {} } as const;
  app.post<{ Params: { id: string } }>("/api/imports/:id/read", { schema: { params: id, body: empty } }, async (request) => {
    store();
    const { job, asker } = await jobFor(request);
    own(job, asker);
    const files = await filesOf(pool, job.id);
    if (files.length === 0) throw new ImportError(400, "upload the export's files first");
    const missing = files.filter((f) => f.received < f.size);
    if (missing.length > 0) throw new ImportError(409, `${missing.length} files haven't arrived whole yet, the first ${missing[0]!.path}`);
    if (!(await transition(pool, job.id, ["uploading"], "reading"))) throw new ImportError(409, `this import is ${job.state}, not taking files`);
    void runner?.kick();
    return show((await loadJob(pool, job.id))!, asker.userId);
  });

  const chosen = { type: "object", additionalProperties: false, properties: { databases: { type: "object" }, beside: { type: "array", maxItems: 10_000 } } } as const;
  /** The choices so far, as they're made, so closing the tab loses none (decision 0198). Starting still says them all. */
  app.put<{ Params: { id: string }; Body: { databases?: unknown; beside?: unknown } }>("/api/imports/:id/choices", { schema: { params: id, body: chosen } }, async (request) => {
    const { job, asker } = await jobFor(request);
    return { draft: await saveDraft(pool, own(job, asker), request.body) };
  });

  app.post<{ Params: { id: string }; Body: { databases?: unknown; beside?: unknown } }>(
    "/api/imports/:id/start",
    { schema: { params: id, body: chosen } },
    async (request) => {
      const files = store();
      const { job, asker } = await jobFor(request);
      own(job, asker);
      if (job.state !== "ready" || job.preview === null) throw new ImportError(409, `this import is ${job.state}; it can start once it has been read`);
      const databases = confirmChoices(job.preview, request.body.databases);
      const beside = confirmBeside(job.preview, request.body.beside);
      const choices: Choices = { databases, destination: await destinationOf(pool, job, asker.userId), ...(beside.length === 0 ? {} : { beside }) };
      if (job.preview.export !== undefined) {
        // An export is always written anew (decision 0119): what it shares with earlier imports isn't looked for.
        choices.ours = await oursChoices(pool, job, asker.userId, await files.loadExport(job.id));
        await files.saveEarlier(job.id, NO_EARLIER);
        const plan = planExport(job.id, await files.loadExport(job.id), choices);
        if (!(await transition(pool, job.id, ["ready"], "writing", { choices, batches: plan.batches.length }))) throw new ImportError(409, "this import has already started or been cancelled");
        void runner?.kick();
        return show((await loadJob(pool, job.id))!, asker.userId);
      }
      const last = await lastTakenBack(pool, job.workspaceId);
      // What's in the workspace from earlier imports of the export, read once: the writer plans against the same.
      const earlier = await loadEarlier(pool, job.workspaceId, recordKey(job.sourceKey, choices.destination.scope, job.createdBy), job.createdBy);
      await files.saveEarlier(job.id, earlier);
      // Planned now to count the batches, as the writer will plan it again from the same bundle, choices and earlier.
      const plan = planImport(job.id, await files.loadBundle(job.id), choices, earlier);
      const moved = await inTransaction(pool, async (db) => {
        // One import isn't taken back while another is written, nor planned against pages on their way to the trash.
        await lockWorkspaces(db, [job.workspaceId]);
        if ((await lastTakenBack(db, job.workspaceId)) !== last) throw new ImportError(409, "An import was taken back just now. Start this one again.");
        return transition(db, job.id, ["ready"], "writing", { choices, batches: plan.batches.length });
      });
      if (!moved) throw new ImportError(409, "this import has already started or been cancelled");
      void runner?.kick();
      return show((await loadJob(pool, job.id))!, asker.userId);
    },
  );

  app.post<{ Params: { id: string } }>("/api/imports/:id/cancel", { schema: { params: id, body: empty } }, async (request) => {
    const { job, asker } = await jobFor(request);
    const by = job.createdBy === asker.userId ? "the member who started it" : "an owner or admin";
    if (!(await transition(pool, job.id, ["uploading", "reading", "ready", "writing"], "cancelled", { problem: `Cancelled by ${by}. Anything written before it stopped is kept.` }))) {
      throw new ImportError(409, `this import has already ${job.state === "done" ? "finished" : job.state === "failed" ? "stopped" : "been cancelled"}`);
    }
    if (raw !== null) await removeIfIdle(pool, raw, job.id);
    return show((await loadJob(pool, job.id))!, asker.userId, asker);
  });

  /** What taking the import back would do now: what goes to the trash, and what stays and why (decision 0154). */
  app.get<{ Params: { id: string } }>("/api/imports/:id/back", { schema: { params: id } }, async (request) => {
    const { job, asker } = await jobFor(request);
    return lookBack(pool, job, asker);
  });

  app.post<{ Params: { id: string } }>("/api/imports/:id/back", { schema: { params: id, body: empty } }, async (request) => {
    const { job, asker } = await jobFor(request);
    await takeBack(pool, job.id, asker);
    return show((await loadJob(pool, job.id))!, asker.userId, asker);
  });
}
