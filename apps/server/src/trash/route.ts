import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Session } from "../accounts.ts";
import { deleteForGood, lookAtPage, lookAtTrash, TrashError, type Actor, type Section } from "./trash.ts";

/**
 * The trash's routes (docs/design/delete-for-good.md, part 2; decision 0164), for people signed in to the app: no
 * access key, connected app or Chat can reach them.
 *
 * - `POST /api/trash/look {page}`: what deleting the page for good would take, and a mark of it.
 * - `POST /api/trash/look {all}`: the same for a whole trash, `"workspace"` or `"private"`, with each line's mark.
 * - `POST /api/trash/delete {page, mark}`: deletes it, unless it changed since. How many pages went; none if it had gone.
 *
 * As with uploads, `x-changes-by` names who the app shows as signed in, so a tab still open as someone else deletes
 * nothing as whoever signed in since.
 */
export type TrashDeps = {
  readonly pool: pg.Pool;
  readonly session: (request: FastifyRequest) => Promise<Session>;
  /** Told how many pages went, for the row sync service's tidying (compaction.ts). */
  readonly onRowsWritten?: (rows: number) => void;
};

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const body = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, required, properties });

export function registerTrash(app: FastifyInstance, { pool, session, onRowsWritten = () => {} }: TrashDeps): void {
  const actorOf = async (request: FastifyRequest): Promise<Actor> => {
    const { userId, workspaceId } = await session(request);
    const by = request.headers["x-changes-by"];
    if (by !== undefined && by !== encodeURIComponent(userId)) throw new TrashError(401, "forbidden", "someone else is signed in on this browser");
    return { userId, workspaceId };
  };

  app.post<{ Body: { page: string } | { all: Section } }>(
    "/api/trash/look",
    { schema: { body: { oneOf: [body({ page: text(200) }), body({ all: { enum: ["workspace", "private"] } })] } } },
    async (request) => {
      const actor = await actorOf(request);
      return "page" in request.body ? lookAtPage(pool, actor, request.body.page) : lookAtTrash(pool, actor, request.body.all);
    },
  );

  app.post<{ Body: { page: string; mark: string } }>("/api/trash/delete", { schema: { body: body({ page: text(200), mark: text(100) }) } }, async (request) => {
    const answer = await deleteForGood(pool, await actorOf(request), request.body.page, request.body.mark);
    if (answer.deleted > 0) onRowsWritten(answer.deleted);
    return answer;
  });
}
