import { anthropicProvider, CLAUDE_MODELS, openAiProvider, standinProvider, type Mode, type Provider } from "@workspace/ai";
import { isPlanId, PLAN_LIMITS } from "@workspace/schema/plans";
import type pg from "pg";
import type { AiConfig } from "../config.ts";
import { isLive } from "../plans/plans.ts";
import type { Payer } from "./meter.ts";
import { seal, unseal } from "../seal.ts";
import { endpointFetch, type EndpointRules } from "./endpoint.ts";

/**
 * A workspace's AI settings (docs/design/m6-ai-mcp.md, "Where the model runs" and "Settings, roles, storage and
 * offline"; decision 0079), in app.ai_setting, which no device syncs. A workspace without a row has the defaults: AI
 * on, managed, the default model, the server's cap.
 */
export type AiSettings = {
  readonly aiEnabled: boolean;
  readonly mcpEnabled: boolean;
  readonly mode: Mode;
  readonly model: string | null;
  readonly sealedKey: Buffer | null;
  readonly keyHint: string | null;
  readonly endpointUrl: string | null;
  readonly keyBroken: boolean;
  readonly monthlyCapMicros: number | null;
  readonly personCapMicros: number | null;
  /**
   * Whether the workspace's plan includes managed AI (M7 PR 1; decision 0088). Free doesn't: its own key or endpoint
   * only. Read with the settings, from app.workspace_plan, so every request is held to the plan in force.
   */
  readonly managedAllowed: boolean;
  /**
   * Whether the workspace pays through Stripe (M7 PR 3; decision 0090): `paid` with a live subscription, `past-due`
   * while Stripe retries a failed payment; null otherwise (comped, Free, or a plan set by hand). Its managed AI is then
   * billed to it, within the paid caps.
   */
  readonly billing: "paid" | "past-due" | null;
};

export const DEFAULTS: AiSettings = {
  aiEnabled: true,
  mcpEnabled: false,
  mode: "managed",
  model: null,
  sealedKey: null,
  keyHint: null,
  endpointUrl: null,
  keyBroken: false,
  monthlyCapMicros: null,
  personCapMicros: null,
  managedAllowed: true,
  billing: null,
};

/** The model used when an admin hasn't chosen one: Claude Opus 5.5 for managed AI and Anthropic keys. */
export const DEFAULT_CLAUDE_MODEL = CLAUDE_MODELS[0];

type Row = {
  plan: string;
  source: string | null;
  stripe_status: string | null;
  ai_enabled: boolean | null;
  mcp_enabled: boolean;
  mode: Mode;
  model: string | null;
  sealed_key: Buffer | null;
  key_hint: string | null;
  endpoint_url: string | null;
  key_broken_at: Date | null;
  monthly_cap_micros: string | null;
  person_cap_micros: string | null;
};

export async function readSettings(db: pg.Pool | pg.PoolClient, workspaceId: string): Promise<AiSettings> {
  const { rows } = await db.query<Row>(
    `SELECT app.workspace_plan_at($1, now()) AS plan, p.source, p.stripe_status, s.ai_enabled, s.mcp_enabled, s.mode, s.model, s.sealed_key, s.key_hint, s.endpoint_url, s.key_broken_at,
            s.monthly_cap_micros::text, s.person_cap_micros::text
       FROM (VALUES (1)) AS one LEFT JOIN app.ai_setting s ON s.workspace_id = $1 LEFT JOIN app.workspace_plan p ON p.workspace_id = $1`,
    [workspaceId],
  );
  const r = rows[0]!;
  const managedAllowed = isPlanId(r.plan) && PLAN_LIMITS[r.plan].managedAi;
  const billing = r.source === "stripe" && isLive(r.stripe_status) ? (r.stripe_status === "past_due" ? "past-due" : "paid") : null;
  if (r.ai_enabled === null) return { ...DEFAULTS, managedAllowed, billing };
  return {
    managedAllowed,
    billing,
    aiEnabled: r.ai_enabled,
    mcpEnabled: r.mcp_enabled,
    mode: r.mode,
    model: r.model,
    sealedKey: r.sealed_key,
    keyHint: r.key_hint,
    endpointUrl: r.endpoint_url,
    keyBroken: r.key_broken_at !== null,
    monthlyCapMicros: r.monthly_cap_micros === null ? null : Number(r.monthly_cap_micros),
    personCapMicros: r.person_cap_micros === null ? null : Number(r.person_cap_micros),
  };
}

/** Who pays for the workspace's next request. */
export function payerOf(settings: AiSettings): Payer {
  if (settings.mode !== "managed") return "none";
  return settings.billing === null ? "us" : "customer";
}

/**
 * The server's monthly limit on the workspace's managed AI: AI_WORKSPACE_MONTHLY_CAP for what we pay for; for a
 * workspace billed for it, its admins' limit or AI_PAID_DEFAULT_CAP, never above AI_PAID_MAX_CAP, and never above the
 * default while a payment is failing, so a card that doesn't pay can't run up more.
 */
export function serverCapOf(settings: AiSettings, config: Pick<AiConfig, "workspaceCapMicros" | "paidDefaultMicros" | "paidMaxMicros">): number {
  if (settings.billing === null) return config.workspaceCapMicros;
  const set = Math.min(settings.monthlyCapMicros ?? config.paidDefaultMicros, config.paidMaxMicros);
  return settings.billing === "past-due" ? Math.min(set, config.paidDefaultMicros) : set;
}

/** The model a request uses. */
export function modelOf(settings: AiSettings): string {
  return settings.model ?? DEFAULT_CLAUDE_MODEL;
}

/** Sealed for this workspace and this use, so it opens nowhere else. */
const keyContext = (workspaceId: string) => `ai-key:${workspaceId}`;

export function sealKey(keyKey: Buffer, workspaceId: string, key: string): Buffer {
  return seal(keyKey, keyContext(workspaceId), key);
}

export function openKey(keyKey: Buffer, workspaceId: string, sealed: Buffer): string | null {
  return unseal(keyKey, keyContext(workspaceId), sealed);
}

/** The last four characters of a key, to show it by. */
export function hintOf(key: string): string {
  return key.slice(-4);
}

export type ProviderDeps = {
  readonly config: AiConfig;
  readonly ownHost: string | null;
  /** Tests only: the provider for a mode, in place of the real ones. */
  readonly providerFor?: (mode: Mode, key: string | null, endpointUrl: string | null, endpointMs?: number) => Provider;
};

export function endpointRules(config: AiConfig, ownHost: string | null): EndpointRules {
  return { ports: config.endpointPorts, privateAllowed: config.privateEndpoints, ownHost };
}

/** A provider for a mode and key, as the request or a check needs. */
export function makeProvider(deps: ProviderDeps, mode: Mode, key: string | null, endpointUrl: string | null, endpointMs?: number): Provider {
  if (deps.providerFor) return deps.providerFor(mode, key, endpointUrl, endpointMs);
  if (deps.config.standin) return standinProvider();
  if (mode === "managed") return anthropicProvider({ apiKey: deps.config.managedKey ?? "" });
  if (mode === "anthropic-key") return anthropicProvider({ apiKey: key ?? "" });
  if (mode === "openai-key") return openAiProvider({ apiKey: key ?? "", kind: "openai" });
  const clock = endpointMs === undefined ? {} : { timeoutMs: endpointMs };
  // Many local endpoints take no key; the SDK still needs one to send.
  return openAiProvider({ apiKey: key ?? "none", kind: "endpoint", baseURL: endpointUrl ?? "", fetch: endpointFetch({ ...endpointRules(deps.config, deps.ownHost), ...clock }), ...clock });
}

/** Why AI can't answer in this workspace now, or null when it can. `plan`: managed AI, on a plan without it. */
export function unavailable(settings: AiSettings, config: AiConfig): "off" | "plan" | "not-set-up" | "key-broken" | null {
  if (!settings.aiEnabled) return "off";
  if (settings.mode === "managed" && !settings.managedAllowed) return "plan";
  if (settings.mode === "managed" && config.managedKey === null && !config.standin) return "not-set-up";
  if (settings.mode !== "managed" && settings.mode !== "endpoint" && config.keyKey === null && !config.standin) return "not-set-up";
  if (settings.keyBroken) return "key-broken";
  return null;
}

/** Whether a workspace's saved key opens on this server: false when AI_KEY_KEY changed since it was saved. */
export function keyOpens(config: AiConfig, workspaceId: string, settings: AiSettings): boolean {
  if (settings.mode === "managed" || settings.sealedKey === null) return true;
  // A saved key this server can't open at all (AI_KEY_KEY taken away) fails every request, as providerOf says.
  if (config.keyKey === null) return config.standin;
  return openKey(config.keyKey, workspaceId, settings.sealedKey) !== null;
}

/**
 * The provider and key a workspace's request goes to, or null when its key can't be opened (AI_KEY_KEY changed).
 * `endpointMs`: the longest its own endpoint may take, where that is more than the usual three minutes.
 */
export function providerOf(deps: ProviderDeps, workspaceId: string, settings: AiSettings, endpointMs?: number): Provider | null {
  if (settings.mode === "managed") return makeProvider(deps, "managed", null, null);
  let key: string | null = null;
  if (settings.sealedKey !== null) {
    if (deps.config.keyKey === null) return deps.config.standin ? makeProvider(deps, settings.mode, null, settings.endpointUrl, endpointMs) : null;
    key = openKey(deps.config.keyKey, workspaceId, settings.sealedKey);
    if (key === null) return null;
  }
  return makeProvider(deps, settings.mode, key, settings.endpointUrl, endpointMs);
}

/** What members are told about where their requests go (docs/design/m6-ai-mcp.md, "Where requests go is never hidden"). */
export function whereTold(settings: AiSettings, workspaceName: string): string {
  if (settings.mode === "managed") return `Answers by Claude, through ${workspaceName}'s managed AI`;
  if (settings.mode === "anthropic-key") return "Answers by Claude, through your workspace's own Anthropic key";
  if (settings.mode === "openai-key") return "Answers by OpenAI, through your workspace's own OpenAI key";
  let host = "";
  try {
    host = new URL(settings.endpointUrl ?? "").host;
  } catch {
    host = "an address that can't be read";
  }
  return `Answers by a model your admins chose, at ${host}`;
}
