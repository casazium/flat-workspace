import Anthropic from "@anthropic-ai/sdk";
import { classify } from "./errors.ts";
import { FALLBACKS } from "./prices.ts";
import type { AssistantTurn, ModelUsage, Provider, StopReason, StreamEvent, StreamRequest, ToolCall, Turn } from "./types.ts";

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
  // Each attempt is kept on its own, even two by one model: a price tier is chosen by one request's prompt, so adding
  // attempts together could price them at a dearer tier than either was, and above what was reserved.
  return attempts.length > 0 ? attempts.map((it) => usageOf(it.model ?? requested, it)) : [usageOf(message.model, message.usage)];
}

export function stopOf(reason: string | null | undefined): StopReason {
  // Cut off by the reply limit or the context window: a call in it may be cut short, and none is run.
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") return "limit";
  if (reason === "refusal") return "refusal";
  if (reason === "tool_use") return "tools";
  return "end";
}

/**
 * Asked with tools (chat), a request says what to do with a thinking block whose conversation changed since it was
 * written: drop it and go on. The conversation is only ever added to within an answer, so this happens only where the
 * server left out old tool results to stay within its budget (apps/server/src/ai/chat.ts).
 */
export const BINDING_BETA = "thinking-binding-controls-2026-08-01";

type Block = { type: string; [key: string]: unknown };

/**
 * The turn to send back, from the final message's content. After a fallback mid-answer the declined model's thinking
 * and tool calls before the last `fallback` block are left out, its text kept, and the block itself stays where it was,
 * as the API requires; everything after it goes back as it came. Block types we don't know before it are left out too.
 */
export function replayOf(content: readonly Block[]): readonly Block[] {
  const boundary = content.map((b) => b.type).lastIndexOf("fallback");
  return content.filter((b, i) => i >= boundary || b.type === "text" || b.type === "fallback");
}

/** The calls the turn makes: tool calls after the last fallback, which are the model's that answered. */
export function callsOf(content: readonly Block[]): ToolCall[] {
  const boundary = content.map((b) => b.type).lastIndexOf("fallback");
  return content.flatMap((b, i) => (i > boundary && b.type === "tool_use" ? [{ id: String(b["id"]), name: String(b["name"]), input: b["input"] }] : []));
}

/** The text the turn shows: what came after the last fallback, since text before it was the declined model's. */
function textOfContent(content: readonly Block[]): string {
  const boundary = content.map((b) => b.type).lastIndexOf("fallback");
  return content.flatMap((b, i) => (i > boundary && b.type === "text" ? [String(b["text"])] : [])).join("");
}

/** A turn as the Messages API takes it. An assistant turn of ours goes back exactly as it came. */
export function messageOf(turn: Turn): { role: "user" | "assistant"; content: string | unknown[] } {
  if (turn.role === "user") return { role: "user", content: turn.text };
  if (turn.role === "tool") return { role: "user", content: turn.results.map((r) => ({ type: "tool_result", tool_use_id: r.callId, content: r.content, ...(r.error ? { is_error: true } : {}) })) };
  if (turn.raw?.provider === "anthropic") return { role: "assistant", content: [...turn.raw.content] };
  if (turn.calls === undefined || turn.calls.length === 0) return { role: "assistant", content: turn.text };
  return {
    role: "assistant",
    content: [...(turn.text === "" ? [] : [{ type: "text", text: turn.text }]), ...turn.calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input }))],
  };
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
      const tools = request.tools ?? [];
      let final;
      try {
        const stream = client.beta.messages.stream(
          {
            model: request.model,
            max_tokens: request.maxTokens,
            system: request.system,
            messages: request.turns.map(messageOf) as Anthropic.Beta.Messages.BetaMessageParam[],
            output_config: { effort: request.effort },
            ...(tools.length === 0
              ? { thinking: { type: "adaptive" as const }, ...(fallback === null ? {} : { betas: [FALLBACK_BETA], fallbacks: [{ model: fallback }] }) }
              : {
                  thinking: { type: "adaptive" as const, block_binding: { prefix_mismatch_behavior: "drop_block" as const } },
                  tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.Messages.BetaTool.InputSchema })),
                  tool_choice: { type: "auto" as const },
                  // The conversation so far, cached from one round to the next: the system prompt and tools are the same
                  // bytes every time, and a round only adds to the end.
                  cache_control: { type: "ephemeral" as const },
                  betas: fallback === null ? [BINDING_BETA] : [FALLBACK_BETA, BINDING_BETA],
                  ...(fallback === null ? {} : { fallbacks: [{ model: fallback }] }),
                }),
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
      const stop = stopOf(final.stop_reason);
      const content = final.content as unknown as Block[];
      const calls = callsOf(content);
      if (stop === "tools" && calls.length > 0 && tools.length > 0) {
        const turn: AssistantTurn = { role: "assistant", text: textOfContent(content), calls, raw: { provider: "anthropic", content: replayOf(content) } };
        yield { type: "tools", calls, turn };
      }
      // Calls the person's server didn't offer, or a turn that stopped for tools without any, end the answer as it is.
      yield { type: "done", stop: stop === "tools" && (calls.length === 0 || tools.length === 0) ? "end" : stop, usage: usageFrom(request.model, final) };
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
