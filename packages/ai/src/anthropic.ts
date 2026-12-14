import Anthropic from "@anthropic-ai/sdk";
import { classify } from "./errors.ts";
import { FALLBACKS } from "./prices.ts";
import type { ModelUsage, Provider, StopReason, StreamEvent, StreamRequest } from "./types.ts";

/**
 * Claude, through Anthropic's SDK (decision 0077): our account for managed AI, or a workspace's own key. The key is
 * always passed in, so the SDK never falls back on credentials from the environment or a profile on disk.
 *
 * Every request uses adaptive thinking (Opus 5.5 can't turn it off; effort sets how much), and names the server-side
 * fallback for safety refusals from FALLBACKS, so the model that may finish the answer, and its price, are known
 * before it is sent. Nothing that keeps our data at the provider (stored threads, files, batches) is used.
 */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Retries the SDK makes itself on 429s, 5xx and dropped connections, before an error reaches the server. */
export const MAX_RETRIES = 2;
/**
 * The longest one reply may take, start to end. The SDK's own `timeout` covers only the wait for the reply's headers, so
 * each stream also gets a deadline of this length beside the caller's signal (`deadline`).
 */
export const TIMEOUT_MS = 180_000;

/** The caller's signal, or the deadline, whichever comes first. A deadline is "took too long", not a cancel. */
export const deadline = (signal: AbortSignal, ms = TIMEOUT_MS): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
/** At most this many models are read when a key is checked. */
const MAX_LISTED = 1_000;

export type AnthropicOptions = {
  readonly apiKey: string;
  /** Tests only: the SDK's requests go here, so no test reaches the provider. */
  readonly fetch?: typeof fetch;
  readonly baseURL?: string;
  /** Tests only: the longest a reply may take, in place of TIMEOUT_MS. */
  readonly timeoutMs?: number;
};

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };

const usageOf = (model: string, u: Usage): ModelUsage => ({
  model,
  input: u.input_tokens,
  output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

/**
 * Each model that ran, from the final message. `usage.iterations` has one entry per attempt, a fallback's included;
 * without it, the top-level usage is the one model that answered. Attempts by the same model are added together.
 */
export function usageFrom(requested: string, message: { model: string; usage: Usage & { iterations?: ReadonlyArray<{ type: string; model?: string | null } & Usage> | null } }): ModelUsage[] {
  const attempts = (message.usage.iterations ?? []).filter((it) => it.type === "message" || it.type === "fallback_message");
  const each = attempts.length > 0 ? attempts.map((it) => usageOf(it.model ?? requested, it)) : [usageOf(message.model, message.usage)];
  const byModel = new Map<string, ModelUsage>();
  for (const u of each) {
    const seen = byModel.get(u.model);
    byModel.set(u.model, seen === undefined ? u : { model: u.model, input: seen.input + u.input, output: seen.output + u.output, cacheRead: seen.cacheRead + u.cacheRead, cacheWrite: seen.cacheWrite + u.cacheWrite });
  }
  return [...byModel.values()];
}

export function stopOf(reason: string | null | undefined): StopReason {
  if (reason === "max_tokens") return "limit";
  if (reason === "refusal") return "refusal";
  return "end";
}

/** Anthropic's API, named so ANTHROPIC_BASE_URL in the server's environment can't send requests elsewhere. */
export const ANTHROPIC_URL = "https://api.anthropic.com";

export function anthropicProvider(options: AnthropicOptions): Provider {
  // Everything the SDK would otherwise read from the environment is given here: a key passed in code keeps it from
  // reading another credential, the address keeps ANTHROPIC_BASE_URL out, and the log level keeps ANTHROPIC_LOG=debug
  // from writing page text to the server's log. ANTHROPIC_CUSTOM_HEADERS has no option; the server refuses to start
  // with it set (apps/server/src/config.ts).
  const client = new Anthropic({
    apiKey: options.apiKey,
    authToken: null,
    baseURL: options.baseURL ?? ANTHROPIC_URL,
    logLevel: "warn",
    // No spans, whatever ANTHROPIC_OPEN_TELEMETRY and its kin say: a span may hold the prompt, which is page text.
    openTelemetry: false,
    maxRetries: MAX_RETRIES,
    timeout: options.timeoutMs ?? TIMEOUT_MS,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const fail = (error: unknown, signal: AbortSignal) =>
    classify(error, signal, "Anthropic", (e) => e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError, (e): e is Anthropic.APIError => e instanceof Anthropic.APIError && !(e instanceof Anthropic.APIConnectionError));

  return {
    async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
      const fallback = (FALLBACKS as Record<string, string | null | undefined>)[request.model] ?? null;
      let final;
      try {
        const stream = client.beta.messages.stream(
          {
            model: request.model,
            max_tokens: request.maxTokens,
            system: request.system,
            messages: request.turns.map((t) => ({ role: t.role, content: t.text })),
            thinking: { type: "adaptive" },
            output_config: { effort: request.effort },
            ...(fallback === null ? {} : { betas: [FALLBACK_BETA], fallbacks: [{ model: fallback }] }),
          },
          { signal: deadline(request.signal, options.timeoutMs) },
        );
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta" && event.delta.text !== "") yield { type: "text", text: event.delta.text };
          // The model writing the answer declined, and its fallback writes it again from the start: what came before
          // this block is the declined model's, and is dropped.
          else if (event.type === "content_block_start" && event.content_block.type === "fallback") yield { type: "restart" };
        }
        final = await stream.finalMessage();
      } catch (error) {
        throw fail(error, request.signal);
      }
      yield { type: "done", stop: stopOf(final.stop_reason), usage: usageFrom(request.model, final) };
    },

    async listModels(signal: AbortSignal): Promise<string[]> {
      const ids: string[] = [];
      try {
        for await (const model of client.models.list(undefined, { signal })) {
          ids.push(model.id);
          if (ids.length >= MAX_LISTED) break;
        }
      } catch (error) {
        throw fail(error, signal);
      }
      return ids;
    },
  };
}
