import OpenAI, { APIError } from "openai";
import { deadline, MAX_RETRIES, TIMEOUT_MS } from "./anthropic.ts";
import { AiError, classify } from "./errors.ts";
import type { ModelUsage, Provider, StopReason, StreamEvent, StreamRequest } from "./types.ts";

/**
 * OpenAI with a workspace's own key, and OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, LiteLLM), through the
 * `openai` SDK (decision 0078). Only `GET /v1/models` and streamed `POST /v1/chat/completions` are used, since those
 * are what compatible servers have in common.
 *
 * An endpoint's requests go through the `fetch` the server passes in: its own fetcher, which checks the address,
 * connects to the address it checked, follows no redirects and stops a reply at its size limit. The SDK has no way
 * round it.
 */
export type OpenAiOptions = {
  readonly apiKey: string;
  /** "openai" for OpenAI itself; "endpoint" for a compatible server, which is sent `max_tokens` rather than OpenAI's newer name. */
  readonly kind: "openai" | "endpoint";
  /** An endpoint's address, ending in /v1. OpenAI's own when absent. */
  readonly baseURL?: string;
  readonly fetch?: typeof fetch;
  /** Tests only: the longest a reply may take, in place of TIMEOUT_MS. */
  readonly timeoutMs?: number;
};

/** At most this many models are read when a key or endpoint is checked. */
const MAX_LISTED = 1_000;

export function finishOf(reason: string | null | undefined): StopReason {
  if (reason === "length") return "limit";
  if (reason === "content_filter") return "refusal";
  return "end";
}

type ChunkUsage = { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number | null } | null };

/** Cached tokens are part of the prompt's count: they are taken out of input and counted as cache reads. */
export function usageOfChunk(model: string, u: ChunkUsage): ModelUsage {
  const cached = Math.min(u.prompt_tokens_details?.cached_tokens ?? 0, u.prompt_tokens);
  return { model, input: u.prompt_tokens - cached, output: u.completion_tokens, cacheRead: cached, cacheWrite: 0 };
}

/** OpenAI's API, for a workspace's own OpenAI key. */
export const OPENAI_URL = "https://api.openai.com/v1";

export function openAiProvider(options: OpenAiOptions): Provider {
  const name = options.kind === "openai" ? "OpenAI" : "The endpoint";
  // Everything the SDK would otherwise read from the environment is given here, so the server's own OPENAI_* settings
  // never reach a workspace's key or endpoint: the address (OPENAI_BASE_URL), no organization, project or admin key
  // (OPENAI_ORG_ID, OPENAI_PROJECT_ID, OPENAI_ADMIN_KEY), and the log level (OPENAI_LOG=debug would log page text).
  // OPENAI_CUSTOM_HEADERS has no option; the server refuses to start with it set (apps/server/src/config.ts).
  const client = new OpenAI({
    apiKey: options.apiKey,
    adminAPIKey: null,
    organization: null,
    project: null,
    baseURL: options.baseURL ?? OPENAI_URL,
    logLevel: "warn",
    maxRetries: MAX_RETRIES,
    timeout: options.timeoutMs ?? TIMEOUT_MS,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const fail = (error: unknown, signal: AbortSignal) =>
    classify(error, signal, name, (e) => e instanceof OpenAI.APIUserAbortError || e instanceof OpenAI.APIConnectionTimeoutError, (e): e is APIError => e instanceof APIError && !(e instanceof OpenAI.APIConnectionError));

  return {
    async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
      let usage: ModelUsage | null = null;
      let finish: string | null = null;
      const until = deadline(request.signal, options.timeoutMs);
      try {
        const stream = await client.chat.completions.create(
          {
            model: request.model,
            messages: [{ role: "system", content: request.system }, ...request.turns.map((t) => ({ role: t.role, content: t.text }))],
            stream: true,
            stream_options: { include_usage: true },
            ...(options.kind === "openai" ? { max_completion_tokens: request.maxTokens } : { max_tokens: request.maxTokens }),
          },
          { signal: until },
        );
        for await (const chunk of stream) {
          if (chunk.usage) usage = usageOfChunk(chunk.model || request.model, chunk.usage);
          const choice = chunk.choices[0];
          if (choice === undefined) continue;
          // No tools are offered, so a tool call is something the interface doesn't promise.
          if ((choice.delta.tool_calls?.length ?? 0) > 0) throw new AiError("invalid", `${name} answered with a tool call`);
          const text = choice.delta.content;
          if (typeof text === "string" && text !== "") yield { type: "text", text };
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (error) {
        throw fail(error, request.signal);
      }
      // The SDK ends a stream quietly when its signal fires, so a stop or the deadline is told here, not as a break.
      if (request.signal.aborted) throw new AiError("cancelled", "cancelled");
      if (until.aborted) throw new AiError("unavailable", `${name} took too long`);
      // A stream that ended without saying why didn't finish: the connection went before the end.
      if (finish === null) throw new AiError("unavailable", `${name} stopped before the end of the answer`);
      yield { type: "done", stop: finishOf(finish), usage: usage === null ? null : [usage] };
    },

    async listModels(signal: AbortSignal): Promise<string[]> {
      const ids: string[] = [];
      try {
        for await (const model of client.models.list({ signal })) {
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
