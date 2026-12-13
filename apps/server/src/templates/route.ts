import type { Role } from "@workspace/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { LinkLimiter } from "../links.ts";
import { copyTemplate, TemplateRequestError, type Destination } from "./copy.ts";

/** Copies a person may ask for in a minute: far more than anyone starts by hand, few enough that a loop can't flood. */
export const COPIES_PER_MINUTE = 20;

export type TemplateDeps = {
  pool: pg.Pool;
  /** The signed-in member in the workspace the request's header names. */
  session: (request: FastifyRequest) => Promise<{ userId: string; workspaceId: string; role: Role }>;
  onRowsWritten?: (rows: number) => void;
  now?: () => number;
  limiter?: LinkLimiter;
};

/**
 * `POST /api/templates` (M1b PR 4; decision 0075): `{ requestId, template, destination, parentId?, today }` makes a
 * copy and answers 201 `{ pageId }`; the same request again answers 200 with the same page.
 */
export function registerTemplates(app: FastifyInstance, { pool, session, onRowsWritten = () => {}, now = Date.now, limiter = new LinkLimiter({ max: COPIES_PER_MINUTE }) }: TemplateDeps): void {
  app.post<{ Body: { requestId: string; template: string; destination: Destination; parentId?: string; today: string } }>(
    "/api/templates",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["requestId", "template", "destination", "today"],
          properties: {
            requestId: { type: "string", minLength: 1, maxLength: 64 },
            template: { type: "string", minLength: 1, maxLength: 64 },
            destination: { enum: ["top", "private", "page"] },
            parentId: { type: "string", minLength: 1, maxLength: 200 },
            today: { type: "string", minLength: 10, maxLength: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const me = await session(request);
      if (!limiter.allow(me.userId, now())) throw new TemplateRequestError(429, "too many copies at once; try again in a minute");
      const { requestId, template, destination, parentId, today } = request.body;
      const made = await copyTemplate(pool, me, { requestId, template, destination, parentId: parentId ?? null, today }, now(), onRowsWritten);
      void reply.header("cache-control", "no-store");
      return reply.status(made.repeated ? 200 : 201).send({ pageId: made.pageId });
    },
  );
}
