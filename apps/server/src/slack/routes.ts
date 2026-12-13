import { may, type Role } from "@workspace/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { memberSession, type Session } from "../accounts.ts";
import { SlackError, type SlackApi } from "./api.ts";
import { connect, connection, connectState, disconnect, readConnectState, type InstallDeps } from "./install.ts";

/**
 * Connecting a workspace to Slack (docs/design/m5-comments.md, "Slack"; M5 PR 5; decision 0069), for its owners and
 * admins. The app asks for Slack's address and goes there itself; Slack sends the person back to the callback, which is
 * the one route here that another site may lead to. It does nothing without our signed state and the session of the
 * person the state names.
 */
export const SLACK_CALLBACK = "/api/slack/callback";

/** How it ended, for the members screen: `?slack=`. */
export type SlackOutcome = "connected" | "declined" | "failed";

export type SlackService = { readonly api: SlackApi; readonly key: Buffer };
export type SlackRoutes = {
  pool: pg.Pool;
  slack: SlackService | null;
  publicUrl: string;
  secret: string;
  account: (request: FastifyRequest) => Promise<{ id: string }>;
  session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
};

export class SlackRefusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function registerSlack(app: FastifyInstance, { pool, slack, publicUrl, secret, account, session }: SlackRoutes): void {
  const redirectUri = `${publicUrl}${SLACK_CALLBACK}`;
  async function manager(request: FastifyRequest) {
    const s = await session(request);
    if (!may(s.role, "connectSlack")) throw new SlackRefusal(403, "only owners and admins can connect Slack");
    return s;
  }
  const service = (): SlackService => {
    if (slack === null) throw new SlackRefusal(503, "Slack isn't set up on this server");
    return slack;
  };
  const deps = (request: FastifyRequest): InstallDeps => ({ pool, ...service(), log: (message) => request.log.warn(message) });

  app.get("/api/slack", async (request, reply) => {
    const s = await manager(request);
    reply.header("cache-control", "no-store");
    return { available: slack !== null, connection: slack === null ? null : await connection(pool, s.workspaceId) };
  });

  app.post("/api/slack/connect", { schema: { body: { type: "object", additionalProperties: false } } }, async (request) => {
    const s = await manager(request);
    return { url: service().api.authorizeUrl(connectState(secret, s), redirectUri) };
  });

  app.delete("/api/slack", async (request, reply) => {
    const s = await manager(request);
    await disconnect(deps(request), s.workspaceId);
    return reply.status(204).send();
  });

  const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
  app.get<{ Querystring: { state: string; code?: string; error?: string } }>(
    SLACK_CALLBACK,
    { schema: { querystring: { type: "object", required: ["state"], properties: { state: text(2000), code: text(1000), error: text(200) } } } },
    async (request, reply) => {
      service();
      const back = (outcome: SlackOutcome, workspaceId?: string) =>
        reply
          .headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" })
          .redirect(`${publicUrl}/members?${new URLSearchParams({ ...(workspaceId === undefined ? {} : { w: workspaceId }), slack: outcome })}`, 303);
      // A person is looking at this, so a refusal goes back to the app, which says what to do. It is the same whatever
      // was wrong, and names no workspace that isn't theirs.
      const refuse = (why: string) => {
        request.log.warn(`connecting Slack refused: ${why}`);
        return back("failed");
      };
      const asked = readConnectState(secret, request.query.state);
      if (asked === null) return refuse("the state is expired or not ours");
      const me = await account(request).catch((error: { statusCode?: number }) => {
        if (error.statusCode === 401) return null;
        throw error;
      });
      if (me?.id !== asked.userId) return refuse("not the person who asked");
      // Asked again: ten minutes is long enough to stop being an admin.
      const s = await memberSession(pool, me.id, asked.workspaceId);
      if (s === null || !may(s.role, "connectSlack")) return refuse("no longer an owner or admin");
      const { workspaceId } = asked;
      const { code, error } = request.query;
      if (code === undefined) return back(error === "access_denied" ? "declined" : "failed", workspaceId);
      try {
        await connect(deps(request), asked, await service().api.exchange(code, redirectUri));
      } catch (problem) {
        // Slack's error code says what the operator should look at; a timeout has only its name.
        request.log.warn(`connecting Slack failed: ${problem instanceof SlackError ? problem.code : (problem as Error).name}`);
        return back("failed", workspaceId);
      }
      return back("connected", workspaceId);
    },
  );
}
