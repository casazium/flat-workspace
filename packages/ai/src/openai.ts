import OpenAI, { APIError } from "openai";
import { deadline, MAX_RETRIES, TIMEOUT_MS } from "./anthropic.ts";
import { AiError, classify } from "./errors.ts";
import type { ModelUsage, Provider, StopReason, StreamEvent, StreamRequest, ToolCall, Turn } from "./types.ts";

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
  if (reason === "tool_calls") return "tools";
  return "end";
}

/** At most this many calls in one turn, and this many characters of their inputs together, from a compatible server. */
export const MAX_CALLS = 20;
export const MAX_ARGUMENTS = 400_000;

/** The messages a turn makes. What a turn's calls came to is one `tool` message per call. */
export function messagesOf(turn: Turn): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  if (turn.role === "user") return [{ role: "user", content: turn.text }];
  if (turn.role === "tool") return turn.results.map((r) => ({ role: "tool" as const, tool_call_id: r.callId, content: r.error ? `Error: ${r.content}` : r.content }));
  if (turn.calls === undefined || turn.calls.length === 0) return [{ role: "assistant", content: turn.text }];
  return [
    {
      role: "assistant",
      content: turn.text === "" ? null : turn.text,
      tool_calls: turn.calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })),
    },
  ];
}

/**
 * Whether an answer is a tool call written out as text, which some models behind compatible servers do when the
 * server doesn't handle tools. Such calls are refused, never run (docs/design/m6-ai-mcp.md, "Where the model runs").
 */
export function looksLikeCall(text: string, names: readonly string[]): boolean {
  // A call's markers open the answer; an answer that only mentions them (about prompt formats, say) is an answer.
  if (/^\s*(?:<\|?tool_call\|?>|\[TOOL_CALLS\]|<function=|<\|python_tag\|>)/i.test(text)) return true;
  const trimmed = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    // Only a call of a tool that was offered: JSON naming anything else (a schema someone asked for) is an answer.
    const one = (v: unknown) =>
      typeof v === "object" && v !== null && names.includes((v as { name?: unknown }).name as string) && ("arguments" in v || "parameters" in v);
    return Array.isArray(parsed) ? parsed.length > 0 && parsed.every(one) : one(parsed);
  } catch {
    return false;
  }
}

type Partial = { id: string; name: string; arguments: string };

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
      const tools = request.tools ?? [];
      const partial: Partial[] = [];
      let argued = 0;
      let text = "";
      const until = deadline(request.signal, options.timeoutMs);
      try {
        const stream = await client.chat.completions.create(
          {
            model: request.model,
            messages: [{ role: "system", content: request.system }, ...request.turns.flatMap(messagesOf)],
            ...(tools.length === 0 ? {} : { tools: tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.schema as Record<string, unknown> } })), tool_choice: "auto" as const }),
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
          for (const delta of choice.delta.tool_calls ?? []) {
            // With no tools offered, a tool call is something the interface doesn't promise.
            if (tools.length === 0) throw new AiError("invalid", `${name} answered with a tool call`);
            if (!Number.isInteger(delta.index) || delta.index < 0 || delta.index >= MAX_CALLS) throw new AiError("invalid", `${name} answered with too many tool calls`);
            const call = (partial[delta.index] ??= { id: "", name: "", arguments: "" });
            if (delta.id) call.id = delta.id;
            // A name comes whole, once (some servers repeat it in every piece): it is set, never joined.
            if (delta.function?.name) call.name = delta.function.name;
            if (delta.function?.arguments) {
              call.arguments += delta.function.arguments;
              argued += delta.function.arguments.length;
            }
            if (argued > MAX_ARGUMENTS) throw new AiError("invalid", `${name} answered with tool calls too long to take`);
          }
          const piece = choice.delta.content;
          if (typeof piece === "string" && piece !== "") {
            text += piece;
            yield { type: "text", text: piece };
          }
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
      if (tools.length > 0 && looksLikeCall(text, tools.map((t) => t.name))) throw new AiError("invalid", `${name} wrote a tool call as text, which isn't run`);
      let stop = finishOf(finish);
      // A turn cut off at the reply limit, or declined, may hold a call cut short: none is run.
      const finished = stop === "end" || stop === "tools";
      // Array.from, so a call missing from the middle (index 2 without 1) is seen, not skipped as a hole.
      const calls: ToolCall[] = Array.from(finished ? partial : [], (p, i) => {
        if (p === undefined || p.name === "") throw new AiError("invalid", `${name} answered with a tool call without a name`);
        let input: unknown;
        try {
          input = p.arguments.trim() === "" ? {} : JSON.parse(p.arguments);
        } catch {
          throw new AiError("invalid", `${name} answered with a tool call whose input isn't JSON`);
        }
        return { id: p.id === "" ? `call_${i}` : p.id, name: p.name, input };
      });
      // Some servers end a turn of calls with "stop": the calls decide.
      if (calls.length > 0) {
        yield { type: "tools", calls, turn: { role: "assistant", text, calls } };
        stop = "tools";
      } else if (stop === "tools") stop = "end";
      yield { type: "done", stop, usage: usage === null ? null : [usage] };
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
