import { may, type Role } from "@workspace/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Session } from "../accounts.ts";
import { ActivityRefusal, listActivity, type ActivityView } from "../agent/activity.ts";
import { EXPIRY_DAYS, LEVELS, listTokens, makeToken, NAME_MAX, revokeToken, TokenRefusal, type TokenView } from "./tokens.ts";

/**
 * The Tokens screen's routes (docs/design/m6-ai-mcp.md, "API tokens"; M6 PR 3a; decision 0083). A member sees and
 * makes their own tokens, while MCP is on; owners and admins also see everyone's, and revoke any. Answers are never
 * cached: one holds a token. Beside them, the activity list: what agents did, the person's own, and the workspace's for
 * owners and admins (M6 PR 4b).
 */
export type TokenRouteDeps = {
  readonly pool: pg.Pool;
  readonly session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
  readonly now?: () => Date;
};

export type TokensAnswer = {
  /** Whether MCP is on in the workspace: tokens work, and can be made, only then. */
  mcpEnabled: boolean;
  mine: TokenView[];
  /** Everyone's working tokens, for owners and admins; null for others. */
  everyone: TokenView[] | null;
};

export function registerTokens(app: FastifyInstance, deps: TokenRouteDeps): void {
  const { pool } = deps;
  const now = deps.now ?? (() => new Date());

  async function member(request: FastifyRequest) {
    const s = await deps.session(request);
    if (!may(s.role, "makeTokens")) throw new TokenRefusal(403, "guests can't have access keys");
    return s;
  }

  app.get("/api/tokens", async (request, reply): Promise<TokensAnswer> => {
    const s = await member(request);
    reply.header("cache-control", "no-store");
    const at = now();
    const { rows } = await pool.query<{ mcp_enabled: boolean }>("SELECT mcp_enabled FROM app.ai_setting WHERE workspace_id = $1", [s.workspaceId]);
    return {
      mcpEnabled: rows[0]?.mcp_enabled === true,
      mine: await listTokens(pool, s.workspaceId, s.userId, at),
      everyone: may(s.role, "manageTokens") ? await listTokens(pool, s.workspaceId, null, at) : null,
    };
  });

  app.post<{ Body: { name: string; level: string; expiresInDays?: number | null } }>(
    "/api/tokens",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name", "level"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: NAME_MAX * 2 },
            level: { enum: [...LEVELS] },
            expiresInDays: { anyOf: [{ enum: [...EXPIRY_DAYS] }, { type: "null" }] },
          },
        },
      },
    },
    async (request, reply) => {
      const s = await member(request);
      reply.header("cache-control", "no-store");
      const made = await makeToken(pool, s, request.body, now());
      return reply.status(201).send(made);
    },
  );

  app.get<{ Querystring: { who?: "mine" | "everyone"; cursor?: string } }>(
    "/api/tokens/activity",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { who: { enum: ["mine", "everyone"] }, cursor: { type: "string", minLength: 1, maxLength: 400 } },
        },
      },
    },
    async (request, reply): Promise<{ actions: ActivityView[]; next: string | null }> => {
      const s = await member(request);
      const everyone = request.query.who === "everyone";
      if (everyone && !may(s.role, "manageTokens")) throw new TokenRefusal(403, "only owners and admins see everyone's activity");
      reply.header("cache-control", "no-store");
      try {
        return await listActivity(pool, s, everyone ? null : s.userId, request.query.cursor ?? null);
      } catch (error) {
        if (error instanceof ActivityRefusal) throw new TokenRefusal(400, error.message);
        throw error;
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/api/tokens/:id", async (request, reply) => {
    const s = await member(request);
    await revokeToken(pool, s, request.params.id);
    return reply.status(204).send();
  });
}
