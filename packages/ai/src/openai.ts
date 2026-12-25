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

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Where a call written as text may begin: a brace, a code fence or a call's marker. */
const MAY_CALL = /\{|```|<\|?tool_call|\[TOOL_CALLS\]|<function=|<\|python_tag/i;

/** The most of an answer's end that could be the start of a marker still arriving. */
const heldTail = (text: string): number => /(?:`{1,2}|\[[A-Z_]{0,10}|<[|a-z_]{0,11})$/i.exec(text)?.[0].length ?? 0;

/** The keys a call's input goes under, in the forms models write. */
const INPUT_KEYS = ["arguments", "parameters", "input"];

/**
 * Whether the text holds a JSON object with an offered tool's name and an input, its keys in any order, whole or cut
 * short. One pass, a character at a time: an answer can be megabytes of anything, and a pattern that looks back over it
 * could hold up the server.
 */
function holdsCall(text: string, names: ReadonlySet<string>): boolean {
  const open: Array<{ key: string; named: boolean; input: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") open.push({ key: "", named: false, input: false });
    else if (c === "}") open.pop();
    const at = open.at(-1);
    if (c !== '"' || at === undefined) continue;
    // A string, to its closing quote; JSON's never cross a line, so a stray quote in prose ends there.
    const from = ++i;
    while (i < text.length && text[i] !== '"' && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
    const value = text.slice(from, i);
    if (i >= text.length) return at.named && value !== "" && INPUT_KEYS.some((k) => k.startsWith(value));
    let next = i + 1;
    while (next < text.length && /\s/.test(text[next]!)) next++;
    if (text[next] === ":") {
      at.key = value;
      at.input ||= INPUT_KEYS.includes(value);
      i = next;
    } else {
      at.named ||= at.key === "name" && names.has(value);
      i = next - 1;
    }
    if (at.named && at.input) return true;
  }
  return false;
}

/**
 * Whether an answer holds a tool call written out as text, which some models behind compatible servers do. Such calls
 * are refused, never run (docs/design/m6-ai-mcp.md, "Where the model runs"; decision 0132).
 */
export function looksLikeCall(text: string, names: readonly string[]): boolean {
  // A call's marker opening the answer; one that is only mentioned (about prompt formats, say) is part of an answer.
  if (/^\s*(?:<\|?tool_call\|?>|\[TOOL_CALLS\]|<function=|<\|python_tag\|>)/i.test(text)) return true;
  // Further on, only a marker with an offered tool's name right after it, or JSON calling one: JSON naming anything
  // else (a schema someone asked for) is an answer.
  const offered = new Set(names);
  for (const m of text.matchAll(/(?:<\|?tool_call\|?>|\[TOOL_CALLS\]|<function=|<\|python_tag\|>)\s{0,20}([\w-]{1,100})/gi)) if (offered.has(m[1]!)) return true;
  return holdsCall(text, offered);
}

/**
 * What Ollama ends a stream with when a model's call isn't JSON, the call's input after it. Told by its words, there
 * being no code for it: the connection is fine, and the model can be asked for the call again (decision 0149).
 */
const GARBLED = /^error parsing tool call\b/i;
const garbled = (error: unknown): string | null => (error instanceof APIError && GARBLED.test(error.message.replace(/^\d{3} /, "")) ? error.message : null);
/** Ollama says a call cut short at the reply limit the same way. A long one that just stops is that, not a slip. */
const CUT_SHORT = /unexpected end of JSON input\W*$/;
const LONG_CALL = 8_000;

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
      // How much of the text has been passed on. With tools offered, what may be a call written as text is held until the
      // turn ends (`held`; null when no tools are, and nothing waits).
      let shown = 0;
      let held = tools.length === 0 ? null : false;
      // What was held, when the stream breaks off: words the person paid for, unless they are a call.
      const rest = (): StreamEvent[] => (shown < text.length && !looksLikeCall(text, tools.map((t) => t.name)) ? [{ type: "text", text: text.slice(shown) }] : []);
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
            const rest = held === true ? "" : text.slice(shown);
            const from = held === false ? rest.search(MAY_CALL) : -1;
            if (from !== -1) held = true;
            const passed = from !== -1 ? rest.slice(0, from) : held === false ? rest.slice(0, rest.length - heldTail(rest)) : rest;
            if (passed !== "") {
              shown += passed.length;
              yield { type: "text", text: passed };
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (error) {
        const said = tools.length === 0 ? null : garbled(error);
        if (said !== null && said.length > LONG_CALL && CUT_SHORT.test(said)) {
          yield* rest();
          return yield { type: "done", stop: "limit", usage: usage === null ? null : [usage] };
        }
        if (said !== null) return yield { type: "done", stop: "garbled", usage: usage === null ? null : [usage], raw: [...partial.map((p) => p?.arguments ?? ""), said].join("\n") };
        yield* rest();
        throw fail(error, request.signal);
      }
      // The SDK ends a stream quietly when its signal fires, so a stop or the deadline is told here, not as a break.
      if (request.signal.aborted) {
        // Chat's own time limit comes this way too, and the person is still there to read what was held.
        yield* rest();
        throw new AiError("cancelled", "cancelled");
      }
      if (until.aborted) {
        yield* rest();
        throw new AiError("unavailable", `${name} took too long`);
      }
      // A stream that ended without saying why didn't finish: the connection went before the end.
      if (finish === null) {
        yield* rest();
        throw new AiError("unavailable", `${name} stopped before the end of the answer`);
      }
      let stop = finishOf(finish);
      // A call written as text is never run, nor shown. Beside real calls it is only a model telling what it does: they
      // run, and it is dropped. Alone, it ends the turn, whose usage is known, rather than failing it.
      const written = tools.length > 0 && looksLikeCall(text, tools.map((t) => t.name));
      if (written && partial.length === 0 && stop !== "refusal") return yield { type: "done", stop: "written", usage: usage === null ? null : [usage] };
      if (written) text = text.slice(0, shown);
      const finished = stop === "end" || stop === "tools";
      if (finished && partial.some((p) => p !== undefined && p.arguments.trim() !== "" && !isJson(p.arguments))) return yield { type: "done", stop: "garbled", usage: usage === null ? null : [usage], raw: partial.map((p) => p?.arguments ?? "").join("\n") };
      yield* rest();
      // A turn cut off at the reply limit, or declined, may hold a call cut short: none is run.
      // Array.from, so a call missing from the middle (index 2 without 1) is seen, not skipped as a hole.
      const calls: ToolCall[] = Array.from(finished ? partial : [], (p, i) => {
        if (p === undefined || p.name === "") throw new AiError("invalid", `${name} answered with a tool call without a name`);
        const input: unknown = p.arguments.trim() === "" ? {} : JSON.parse(p.arguments);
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
