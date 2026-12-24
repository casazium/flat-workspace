import { may, type Role } from "@workspace/access";
import {
  ACTIONS,
  AiError,
  bytesOf,
  CLAUDE_MODELS,
  costOf,
  inlineTurn,
  managedCharge,
  MAX_SELECTION,
  PromptError,
  SYSTEM_PROMPT,
  worstCase,
  type Action,
  type Mode,
  type ModelUsage,
} from "@workspace/ai";
import { loadPageAccess } from "@workspace/db/access";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Session } from "../accounts.ts";
import type { AiConfig } from "../config.ts";
import { LinkLimiter } from "../links.ts";
import { checkEndpoint, EndpointRefused } from "./endpoint.ts";
import { AiRefusal, chargeReserved, monthCsv, monthOf, monthSummary, noticeLimits, reserve, settle, type MonthSummary, type ReserveInput } from "./meter.ts";
import { endpointRules, hintOf, keyOpens, makeProvider, modelOf, payerOf, providerOf, readSettings, sealKey, serverCapOf, unavailable, whereTold, type AiSettings, type ProviderDeps } from "./settings.ts";

/**
 * AI's routes (docs/design/m6-ai-mcp.md; M6 PR 1; decisions 0077-0079). Members and up use AI; guests don't, in M6.
 * Owners and admins switch it, choose where it runs and the model, set caps and read usage. Inline assist streams its
 * answer as one JSON object a line, never compressed, so each line reaches the browser as it is written.
 */
export const INLINE_MAX_TOKENS = 4_000;
/** How long checking a key or endpoint may take. */
export const CHECK_MS = 15_000;

export type AiRouteDeps = {
  readonly pool: pg.Pool;
  readonly config: AiConfig;
  readonly ownHost: string | null;
  readonly session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
  readonly now?: () => Date;
  /** Tests only: the provider for a mode. */
  readonly providerFor?: ProviderDeps["providerFor"];
  /** Key checks per workspace a minute (CHECKS_PER_MINUTE unless given): each asks a provider or an endpoint. */
  readonly checkLimiter?: LinkLimiter;
};

/** A check asks the provider, or the workspace's endpoint, from the server: more than a person setting up needs. */
export const CHECKS_PER_MINUTE = 20;

/** What a member's app is told: whether AI answers here, and where requests go. */
export type AiStatus = {
  available: boolean;
  /** Why not, when it isn't. */
  reason: "off" | "plan" | "not-set-up" | "key-broken" | "guest" | null;
  /** Where requests go, in words to show beside the AI button. */
  where: string | null;
  /** Whether Private pages are left out unless the person allows them: true with a workspace's own key or endpoint. */
  privateAsked: boolean;
  privateAllowed: boolean;
  /** Whether MCP is on in the workspace, so members can make tokens (M6 PR 3a); false for guests. */
  mcpEnabled: boolean;
};

/** What owners and admins see and change. The key itself never leaves the server: only its last four characters. */
export type AiSettingsView = {
  aiEnabled: boolean;
  mcpEnabled: boolean;
  mode: Mode;
  model: string;
  keyHint: string | null;
  endpointUrl: string | null;
  keyBroken: boolean;
  monthlyCapMicros: number | null;
  personCapMicros: number | null;
  /** What whoever runs the server allows the workspace's managed AI a month, as things stand (`serverCapOf`). */
  serverCapMicros: number;
  /** Whether the workspace pays through Stripe, and so is billed for managed AI at cost plus 10% (M7 PR 3). */
  billed: boolean;
  /** Whether its payment is failing, which holds managed AI to the paid default. */
  paymentFailing: boolean;
  /** For a workspace billed for it: its limit when the admins set none, and the most they can set. */
  paidDefaultMicros: number;
  paidMaxMicros: number;
  managedAvailable: boolean;
  /** Whether the workspace's plan includes managed AI: Free's doesn't (M7 PR 1). */
  managedOnPlan: boolean;
  ownKeysAvailable: boolean;
  claudeModels: readonly string[];
  month: MonthSummary;
};

const MODES = ["managed", "anthropic-key", "openai-key", "endpoint"] as const;
const MODEL = { type: "string", minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9][A-Za-z0-9._:/@-]*$" };
const MICROS = { anyOf: [{ type: "integer", minimum: 0, maximum: 1_000_000_000_000 }, { type: "null" }] };
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function registerAi(app: FastifyInstance, deps: AiRouteDeps): void {
  const { pool, config } = deps;
  const now = deps.now ?? (() => new Date());
  const providerDeps: ProviderDeps = { config, ownHost: deps.ownHost, ...(deps.providerFor ? { providerFor: deps.providerFor } : {}) };

  const checks = deps.checkLimiter ?? new LinkLimiter({ max: CHECKS_PER_MINUTE });
  /** Counts a key check for the workspace, refusing past the limit before anything is asked. */
  function countCheck(workspaceId: string): void {
    if (!checks.allow(workspaceId)) throw new AiRefusal(429, "rate", "too many key checks; try again in a minute");
  }

  async function manager(request: FastifyRequest) {
    const s = await deps.session(request);
    if (!may(s.role, "manageAi")) throw new AiRefusal(403, "off", "only owners and admins manage AI");
    return s;
  }

  async function user(request: FastifyRequest) {
    const s = await deps.session(request);
    if (!may(s.role, "useAi")) throw new AiRefusal(403, "guest", "guests can't use AI in this workspace");
    return s;
  }

  async function workspaceName(workspaceId: string): Promise<string> {
    const { rows } = await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [workspaceId]);
    return rows[0]?.name ?? "this workspace";
  }

  async function privateAllowed(userId: string, workspaceId: string): Promise<boolean> {
    const { rows } = await pool.query<{ private_allowed: boolean }>("SELECT private_allowed FROM app.ai_person_setting WHERE user_id = $1 AND workspace_id = $2", [userId, workspaceId]);
    return rows[0]?.private_allowed ?? false;
  }

  async function view(workspaceId: string, settings: AiSettings): Promise<AiSettingsView> {
    return {
      aiEnabled: settings.aiEnabled,
      mcpEnabled: settings.mcpEnabled,
      mode: settings.mode,
      model: modelOf(settings),
      keyHint: settings.keyHint,
      endpointUrl: settings.endpointUrl,
      keyBroken: settings.keyBroken,
      monthlyCapMicros: settings.monthlyCapMicros,
      personCapMicros: settings.personCapMicros,
      serverCapMicros: serverCapOf(settings, config),
      billed: settings.billing !== null,
      paymentFailing: settings.billing === "past-due",
      paidDefaultMicros: config.paidDefaultMicros,
      paidMaxMicros: config.paidMaxMicros,
      managedAvailable: config.managedKey !== null || config.standin,
      managedOnPlan: settings.managedAllowed,
      ownKeysAvailable: config.keyKey !== null,
      claudeModels: CLAUDE_MODELS,
      month: await monthSummary(pool, workspaceId, monthOf(now())),
    };
  }

  /**
   * Changes a workspace's settings under its settings lock, as `PUT /api/ai/settings` does, so a key saved or forgotten
   * while another admin changes a cap keeps that admin's change. Writes the whole row, so a workspace without one gets
   * its defaults written with the change; saving or forgetting a key clears its broken mark.
   */
  async function update(workspaceId: string, userId: string, change: (current: AiSettings) => AiSettings): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`ai-settings:${workspaceId}`]);
      const next = change(await readSettings(client, workspaceId));
      await client.query(
        `INSERT INTO app.ai_setting (workspace_id, ai_enabled, mcp_enabled, mode, model, sealed_key, key_hint, endpoint_url, monthly_cap_micros, person_cap_micros, key_broken_at, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, now())
         ON CONFLICT (workspace_id) DO UPDATE SET ai_enabled = $2, mcp_enabled = $3, mode = $4, model = $5, sealed_key = $6, key_hint = $7, endpoint_url = $8,
           monthly_cap_micros = $9, person_cap_micros = $10, key_broken_at = NULL, updated_by = $11, updated_at = now()`,
        [workspaceId, next.aiEnabled, next.mcpEnabled, next.mode, next.model, next.sealedKey, next.keyHint, next.endpointUrl, next.monthlyCapMicros, next.personCapMicros, userId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  app.get("/api/ai", async (request, reply): Promise<AiStatus> => {
    const s = await deps.session(request);
    reply.header("cache-control", "no-store");
    if (!may(s.role, "useAi")) return { available: false, reason: "guest", where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false };
    const settings = await readSettings(pool, s.workspaceId);
    // A key that no longer opens (AI_KEY_KEY changed) fails every request, so it's told as broken: admins save it again.
    const reason = unavailable(settings, config) ?? (keyOpens(config, s.workspaceId, settings) ? null : "key-broken");
    return {
      available: reason === null,
      reason,
      where: reason === null ? whereTold(settings, await workspaceName(s.workspaceId)) : null,
      privateAsked: settings.mode !== "managed",
      privateAllowed: await privateAllowed(s.userId, s.workspaceId),
      mcpEnabled: settings.mcpEnabled,
    };
  });

  app.put<{ Body: { privateAllowed: boolean } }>(
    "/api/ai/me",
    { schema: { body: { type: "object", additionalProperties: false, required: ["privateAllowed"], properties: { privateAllowed: { type: "boolean" } } } } },
    async (request, reply) => {
      const s = await user(request);
      await pool.query(
        `INSERT INTO app.ai_person_setting (user_id, workspace_id, private_allowed) VALUES ($1, $2, $3)
           ON CONFLICT (user_id, workspace_id) DO UPDATE SET private_allowed = $3`,
        [s.userId, s.workspaceId, request.body.privateAllowed],
      );
      return reply.status(204).send();
    },
  );

  app.get("/api/ai/settings", async (request, reply) => {
    const s = await manager(request);
    reply.header("cache-control", "no-store");
    return view(s.workspaceId, await readSettings(pool, s.workspaceId));
  });

  type SettingsBody = { aiEnabled?: boolean; mcpEnabled?: boolean; mode?: "managed"; model?: string; monthlyCapMicros?: number | null; personCapMicros?: number | null };
  app.put<{ Body: SettingsBody }>(
    "/api/ai/settings",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: { aiEnabled: { type: "boolean" }, mcpEnabled: { type: "boolean" }, mode: { const: "managed" }, model: MODEL, monthlyCapMicros: MICROS, personCapMicros: MICROS },
        },
      },
    },
    async (request) => {
      const s = await manager(request);
      const body = request.body;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // One admin's change at a time, so two can't each keep the other's old values.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`ai-settings:${s.workspaceId}`]);
        const current = await readSettings(client, s.workspaceId);
        // Back to managed: the workspace's own key and endpoint are forgotten, not kept unused.
        let next: AiSettings = body.mode === "managed" && current.mode !== "managed" ? { ...current, mode: "managed", model: null, sealedKey: null, keyHint: null, endpointUrl: null } : current;
        if (body.model !== undefined) {
          if ((next.mode === "managed" || next.mode === "anthropic-key") && !(CLAUDE_MODELS as readonly string[]).includes(body.model)) throw new AiRefusal(400, "input", `choose one of ${CLAUDE_MODELS.join(", ")}`);
          next = { ...next, model: body.model };
        }
        next = {
          ...next,
          ...(body.aiEnabled === undefined ? {} : { aiEnabled: body.aiEnabled }),
          ...(body.mcpEnabled === undefined ? {} : { mcpEnabled: body.mcpEnabled }),
          ...(body.monthlyCapMicros === undefined ? {} : { monthlyCapMicros: body.monthlyCapMicros }),
          ...(body.personCapMicros === undefined ? {} : { personCapMicros: body.personCapMicros }),
        };
        // Against a stolen card running up a bill (question 13): a team that needs more writes to us.
        if (body.monthlyCapMicros != null && next.billing !== null && next.mode === "managed" && body.monthlyCapMicros > config.paidMaxMicros) {
          throw new AiRefusal(400, "input", `the most a workspace's AI limit can be is $${config.paidMaxMicros / 1_000_000} a month: write to us for more`);
        }
        await client.query(
          `INSERT INTO app.ai_setting (workspace_id, ai_enabled, mcp_enabled, mode, model, sealed_key, key_hint, endpoint_url, monthly_cap_micros, person_cap_micros, updated_by, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
           ON CONFLICT (workspace_id) DO UPDATE SET ai_enabled = $2, mcp_enabled = $3, mode = $4, model = $5, sealed_key = $6, key_hint = $7, endpoint_url = $8,
             monthly_cap_micros = $9, person_cap_micros = $10, updated_by = $11, updated_at = now(),
             key_broken_at = CASE WHEN $4 = 'managed' THEN NULL ELSE app.ai_setting.key_broken_at END`,
          [s.workspaceId, next.aiEnabled, next.mcpEnabled, next.mode, next.model, next.sealedKey, next.keyHint, next.endpointUrl, next.monthlyCapMicros, next.personCapMicros, s.userId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      return view(s.workspaceId, await readSettings(pool, s.workspaceId));
    },
  );

  type KeyBody = { mode: Exclude<Mode, "managed">; key?: string; endpointUrl?: string; model?: string };
  const keyBody = (requireModel: boolean) => ({
    type: "object",
    additionalProperties: false,
    required: requireModel ? ["mode", "model"] : ["mode"],
    properties: { mode: { enum: ["anthropic-key", "openai-key", "endpoint"] }, key: { type: "string", minLength: 1, maxLength: 1000, pattern: "^\\S+$" }, endpointUrl: { type: "string", minLength: 1, maxLength: 2000 }, model: MODEL },
  });

  /** Refuses an address this server doesn't call, saying why. */
  function allowAddress(url: string): void {
    try {
      checkEndpoint(url, endpointRules(config, deps.ownHost));
    } catch (error) {
      if (error instanceof EndpointRefused) throw new AiRefusal(400, "input", error.message);
      throw error;
    }
  }

  /** The models a key or endpoint offers, checked by listing them; an AiRefusal saying what is wrong otherwise. */
  async function check(body: KeyBody): Promise<string[]> {
    if (body.mode !== "endpoint" && body.key === undefined) throw new AiRefusal(400, "input", "enter the key");
    if (body.mode === "endpoint") {
      if (body.endpointUrl === undefined) throw new AiRefusal(400, "input", "enter the service's address");
      allowAddress(body.endpointUrl);
    }
    if (body.mode !== "endpoint" && config.keyKey === null && !config.standin) throw new AiRefusal(503, "not-set-up", "keys can't be saved here: whoever runs this server hasn't set that up");
    const provider = makeProvider(providerDeps, body.mode, body.key ?? null, body.endpointUrl ?? null);
    try {
      const models = await provider.listModels(AbortSignal.timeout(CHECK_MS));
      return body.mode === "anthropic-key" ? CLAUDE_MODELS.filter((m) => models.includes(m)) : models;
    } catch (error) {
      const why = error instanceof AiError ? error.code : "unavailable";
      if (why === "key" && body.mode === "endpoint" && body.key === undefined) {
        throw new AiRefusal(400, "input", config.keyKey === null ? "the service asks for a key, and keys can't be saved here: whoever runs this server hasn't set that up" : "the service asks for a key");
      }
      if (why === "key") throw new AiRefusal(400, "input", "the provider refused that key");
      throw new AiRefusal(400, "input", body.mode === "endpoint" ? (error instanceof Error && error.cause instanceof EndpointRefused ? error.cause.message : "the service didn't answer with its models") : "the provider couldn't be reached to check the key");
    }
  }

  app.post<{ Body: KeyBody }>("/api/ai/check", { schema: { body: keyBody(false) } }, async (request) => {
    countCheck((await manager(request)).workspaceId);
    return { models: await check(request.body) };
  });

  app.post<{ Body: KeyBody }>("/api/ai/key", { schema: { body: keyBody(true) } }, async (request) => {
    const s = await manager(request);
    countCheck(s.workspaceId);
    const body = request.body;
    const models = await check(body);
    if (!models.includes(body.model!)) throw new AiRefusal(400, "input", models.length === 0 ? "the key can't use any model we support" : "choose one of the models the check found");
    const sealed = body.key === undefined ? null : config.keyKey === null ? null : sealKey(config.keyKey, s.workspaceId, body.key);
    if (body.key !== undefined && sealed === null) throw new AiRefusal(503, "not-set-up", "keys can't be saved here: whoever runs this server hasn't set that up");
    await update(s.workspaceId, s.userId, (current) => ({
      ...current,
      mode: body.mode,
      model: body.model!,
      sealedKey: sealed,
      keyHint: body.key === undefined ? null : hintOf(body.key),
      endpointUrl: body.mode === "endpoint" ? body.endpointUrl! : null,
    }));
    return view(s.workspaceId, await readSettings(pool, s.workspaceId));
  });

  /**
   * The models the workspace's own key or service offers, asked with what is saved (decision 0143): the request names no
   * address, so the saved key goes only where it was saved to go.
   */
  async function savedModels(workspaceId: string): Promise<{ settings: AiSettings; models: string[] }> {
    const settings = await readSettings(pool, workspaceId);
    if (settings.mode === "managed") throw new AiRefusal(400, "input", "the workspace uses managed AI, not its own key or service");
    const provider = providerOf(providerDeps, workspaceId, settings);
    if (provider === null) throw new AiRefusal(403, "key-broken", "the saved key can't be read on this server: save it again");
    // It was allowed when it was saved; this server's rules may have changed since.
    if (settings.mode === "endpoint") allowAddress(settings.endpointUrl ?? "");
    try {
      const models = await provider.listModels(AbortSignal.timeout(CHECK_MS));
      return { settings, models: settings.mode === "anthropic-key" ? CLAUDE_MODELS.filter((m) => models.includes(m)) : models };
    } catch (error) {
      if (error instanceof AiError && error.code === "key") throw new AiRefusal(400, "input", settings.sealedKey === null ? "the service asks for a key now: save it with one" : "the provider refused the saved key: save a new one");
      throw new AiRefusal(400, "input", settings.mode === "endpoint" ? "the service didn't answer with its models" : "the provider couldn't be reached for its models");
    }
  }

  app.get("/api/ai/models", async (request, reply) => {
    const s = await manager(request);
    countCheck(s.workspaceId);
    reply.header("cache-control", "no-store");
    return { models: (await savedModels(s.workspaceId)).models };
  });

  app.put<{ Body: { model: string } }>("/api/ai/model", { schema: { body: { type: "object", additionalProperties: false, required: ["model"], properties: { model: MODEL } } } }, async (request) => {
    const s = await manager(request);
    countCheck(s.workspaceId);
    const { settings: asked, models } = await savedModels(s.workspaceId);
    if (!models.includes(request.body.model)) throw new AiRefusal(400, "input", "the service doesn't offer that model now: choose another");
    await update(s.workspaceId, s.userId, (current) => {
      // Another admin saved another key or service while this one was asked: its models aren't these. A key is sealed anew each time it's saved.
      const same = current.endpointUrl === asked.endpointUrl && (current.sealedKey === null ? asked.sealedKey === null : asked.sealedKey !== null && current.sealedKey.equals(asked.sealedKey));
      if (!same) throw new AiRefusal(409, "input", "the key or service was changed meanwhile: look at it again");
      return { ...current, model: request.body.model };
    });
    return view(s.workspaceId, await readSettings(pool, s.workspaceId));
  });

  app.delete("/api/ai/key", async (request) => {
    const s = await manager(request);
    await update(s.workspaceId, s.userId, (current) => ({ ...current, mode: "managed", model: null, sealedKey: null, keyHint: null, endpointUrl: null }));
    return view(s.workspaceId, await readSettings(pool, s.workspaceId));
  });

  const monthParam = (text: string | undefined): string => {
    if (text === undefined) return monthOf(now());
    const m = MONTH.exec(text);
    if (m === null) throw new AiRefusal(400, "input", "month must be YYYY-MM");
    return `${m[1]}-${m[2]}-01`;
  };

  app.get<{ Querystring: { month?: string } }>(
    "/api/ai/usage",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { month: { type: "string", maxLength: 7 } } } } },
    async (request, reply) => {
      const s = await manager(request);
      reply.header("cache-control", "no-store");
      return monthSummary(pool, s.workspaceId, monthParam(request.query.month));
    },
  );

  app.get<{ Querystring: { month?: string } }>(
    "/api/ai/usage.csv",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { month: { type: "string", maxLength: 7 } } } } },
    async (request, reply) => {
      const s = await manager(request);
      const month = monthParam(request.query.month);
      return reply
        .headers({ "cache-control": "no-store", "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="ai-usage-${month.slice(0, 7)}.csv"` })
        .send(await monthCsv(pool, s.workspaceId, month));
    },
  );

  type InlineBody = { pageId: string; action: Action; selection: string; title: string; before: string; after: string; language?: string; instruction?: string };
  const str = (maxLength: number) => ({ type: "string", maxLength });
  app.post<{ Body: InlineBody }>(
    "/api/ai/inline",
    {
      // Room for the largest selection in four-byte characters, escaped.
      bodyLimit: 512 * 1024,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pageId", "action", "selection", "title", "before", "after"],
          properties: {
            pageId: { type: "string", minLength: 1, maxLength: 64 },
            action: { enum: [...ACTIONS] },
            selection: str(MAX_SELECTION * 2),
            title: str(2_000),
            before: str(4_000),
            after: str(4_000),
            language: str(100),
            instruction: str(2_000),
          },
        },
      },
    },
    async (request, reply) => {
      const s = await user(request);
      const settings = await readSettings(pool, s.workspaceId);
      const reason = unavailable(settings, config);
      if (reason !== null) throw refusalFor(reason);
      const body = request.body;
      const level = await loadPageAccess(pool, s.userId, body.pageId);
      const page = (await pool.query<{ workspace_id: string; scope: string }>("SELECT workspace_id, scope FROM app.page WHERE id = $1", [body.pageId])).rows[0];
      // The same answer for a page that doesn't exist, one in another workspace and one the person can't see.
      if (level === "none" || page === undefined || page.workspace_id !== s.workspaceId) throw new AiRefusal(404, "page", "page not found");
      // Unreachable while guests have no AI (members edit every page they can see, and only guests view): kept so
      // that giving guests AI later can't let a view share edit through it.
      if (level !== "edit") throw new AiRefusal(403, "page", "only people who can edit a page use AI on it");
      if (page.scope === "private" && settings.mode !== "managed" && !(await privateAllowed(s.userId, s.workspaceId))) {
        throw new AiRefusal(403, "private", "your Private pages aren't sent to the workspace's own AI unless you allow it");
      }
      let turn;
      try {
        turn = inlineTurn(body);
      } catch (error) {
        if (error instanceof PromptError) throw new AiRefusal(400, "input", error.message);
        throw error;
      }
      const provider = providerOf(providerDeps, s.workspaceId, settings);
      if (provider === null) throw new AiRefusal(403, "key-broken", "the workspace's AI key can't be read on this server: an admin must save it again");
      const model = modelOf(settings);
      const turns = [turn];
      const worst = worstCase(model, bytesOf(SYSTEM_PROMPT, turns), INLINE_MAX_TOKENS);
      const managed = settings.mode === "managed";
      const reservedMicros = worst === null ? 0 : managed ? managedCharge(worst) : worst;
      const id = await reserveFor(pool, config, { workspaceId: s.workspaceId, userId: s.userId, feature: "inline", settings, model, worst, now: now() });
      await stream(request, reply, { id, model, managed, provider, turns, workspaceId: s.workspaceId, reservedMicros, settings });
    },
  );

  type Streaming = {
    id: string;
    model: string;
    managed: boolean;
    provider: NonNullable<ReturnType<typeof providerOf>>;
    turns: ReturnType<typeof inlineTurn>[];
    workspaceId: string;
    /** What was reserved for the request. */
    reservedMicros: number;
    /** The settings the request was made under: its key, if it fails, is the one marked broken. */
    settings: AiSettings;
  };

  async function stream(request: FastifyRequest, reply: FastifyReply, { id, model, managed, provider, turns, workspaceId, reservedMicros, settings }: Streaming): Promise<void> {
    const controller = new AbortController();
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
      "content-encoding": "identity",
    });
    raw.flushHeaders();
    // The person cancelled, or their browser went away: stop at the provider.
    raw.on("close", () => {
      if (!raw.writableFinished) controller.abort();
    });
    const line = (value: object) => {
      if (!raw.destroyed) raw.write(`${JSON.stringify(value)}\n`);
    };
    let usage: readonly ModelUsage[] | null = null;
    let settled = false;
    try {
      for await (const event of provider.stream({ model, system: SYSTEM_PROMPT, turns, maxTokens: INLINE_MAX_TOKENS, effort: "low", signal: controller.signal })) {
        if (event.type === "text" || event.type === "restart") {
          line(event);
          continue;
        }
        // Inline assist offers no tools, so no provider calls one.
        if (event.type === "tools") continue;
        usage = event.usage;
        const cost = usage === null ? null : costOf(usage);
        if (usage !== null && (cost !== null || !managed)) {
          // A model without a price under a workspace's own key: what was reserved for it when the model it asked for
          // has a price (a reply served under another name), or nothing for one that never had a price (an endpoint's).
          const charged = cost === null ? reservedMicros : managed ? managedCharge(cost) : cost;
          await settle(pool, id, { chargedMicros: charged, costMicros: cost, usage }, now());
        } else {
          await chargeReserved(pool, id, now(), usage);
        }
        settled = true;
        await noticeFor(pool, config, workspaceId, settings, now()).catch((error) => request.log.warn(`AI notices: ${String(error)}`));
        line({ type: "done", stop: event.stop });
      }
    } catch (error) {
      const failure = error instanceof AiError ? error : new AiError("unavailable", "the AI request failed");
      if (!settled) {
        // Refused before anything ran (a key, a limit, a bad request): nothing was used. Anything else may have been.
        if (failure.code === "key" || failure.code === "busy" || failure.code === "rejected") await settle(pool, id, { chargedMicros: 0, costMicros: 0, usage: [] }, now()).catch(() => {});
        else await chargeReserved(pool, id, now(), usage).catch(() => {});
        settled = true;
      }
      if (failure.code === "key" && !managed) {
        // Only the key this request used: one an admin saved meanwhile isn't marked broken by the old one's failure.
        await pool.query("UPDATE app.ai_setting SET key_broken_at = now() WHERE workspace_id = $1 AND key_broken_at IS NULL AND mode = $2 AND sealed_key IS NOT DISTINCT FROM $3 AND endpoint_url IS NOT DISTINCT FROM $4", [workspaceId, settings.mode, settings.sealedKey, settings.endpointUrl]).catch(() => {});
      }
      if (failure.code === "key" && managed) request.log.error("managed AI: the provider refused AI_ANTHROPIC_KEY");
      else if (failure.code !== "cancelled") request.log.warn(`AI request failed: ${failure.code}`);
      line({ type: "error", code: failure.code, message: messageFor(failure, managed), ...(failure.retryAfterS === null ? {} : { retryAfterS: failure.retryAfterS }) });
    } finally {
      if (!settled) await chargeReserved(pool, id, now(), usage).catch(() => {});
      if (!raw.destroyed) raw.end();
    }
  }
}

/**
 * Reserves a request at the most it could cost, against every limit that applies: the workspace's month (the admins'
 * cap, and the server's for managed AI), the person's month, the person's day on managed AI, and the server's budget.
 * A model without a price can't be held to a limit in dollars, so nothing is reserved for it and only the rate limit
 * applies. A refusal for the workspace's month tells its owners and admins (`noticeFor`).
 */
export async function reserveFor(
  pool: pg.Pool,
  config: AiConfig,
  input: { workspaceId: string; userId: string; feature: ReserveInput["feature"]; settings: AiSettings; model: string; worst: number | null; now: Date },
): Promise<string> {
  const managed = input.settings.mode === "managed";
  const limited = input.worst !== null;
  const payer = payerOf(input.settings);
  const reservedMicros = input.worst === null ? 0 : managed ? managedCharge(input.worst) : input.worst;
  try {
    return await reserve(pool, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      feature: input.feature,
      mode: input.settings.mode,
      model: input.model,
      payer,
      reservedMicros,
      capMicros: limited ? input.settings.monthlyCapMicros : null,
      serverCapMicros: limited && managed ? serverCapOf(input.settings, config) : null,
      personCapMicros: limited ? input.settings.personCapMicros : null,
      personDayMicros: limited ? config.personDayMicros : null,
      budgetMicros: config.budgetMicros,
      compBudgetMicros: config.compBudgetMicros,
      now: input.now,
    });
  } catch (error) {
    if (error instanceof AiRefusal && error.code === "cap") await noticeFor(pool, config, input.workspaceId, input.settings, input.now, true).catch(() => {});
    throw error;
  }
}

/** Tells owners and admins at 80% and 100% of the month's limit: the admins' cap, and the server's for managed AI. */
export function noticeFor(pool: pg.Pool, config: AiConfig, workspaceId: string, settings: AiSettings, now: Date, refused = false) {
  const payer = payerOf(settings);
  return noticeLimits(pool, { workspaceId, now, capMicros: settings.monthlyCapMicros, serverCapMicros: payer === "none" ? null : serverCapOf(settings, config), payer: payer === "none" ? "us" : payer, refused });
}

/** Why AI can't answer here, as the refusal the person is told. */
export function refusalFor(reason: "off" | "plan" | "not-set-up" | "key-broken"): AiRefusal {
  const words =
    reason === "off"
      ? "AI is off in this workspace"
      : reason === "plan"
        ? "the Free plan has no managed AI: an admin can set the workspace's own key or AI service, or change the plan"
        : reason === "key-broken"
          ? "the workspace's AI key stopped working: an admin must save a new one"
          : "AI isn't available here";
  return new AiRefusal(reason === "not-set-up" ? 503 : 403, reason, words);
}

/** What the person is told when an answer fails. */
export function messageFor(error: AiError, managed: boolean): string {
  switch (error.code) {
    case "key":
      return managed ? "AI isn't working on this server right now" : "the workspace's AI key stopped working: an admin must save a new one";
    case "busy":
      return "the AI provider is busy: try again in a moment";
    case "rejected":
      return "the AI provider refused this request";
    case "cancelled":
      return "stopped";
    default:
      return "the answer couldn't be finished: try again";
  }
}
