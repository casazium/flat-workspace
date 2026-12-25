/**
 * What the server asks of a model, and what comes back (docs/design/m6-ai-mcp.md, "Where the model runs"). One small
 * interface with an implementation per provider, so the server's routes, metering and caps never see an SDK. Nothing
 * here imports a database, the UI or the network policy: whoever makes a provider passes those in.
 */

/** The features that ask a model, each with its own reply limit. */
export type Feature = "inline" | "chat";

/** Where a workspace's requests go: our account, its own key for a provider, or an OpenAI-compatible endpoint. */
export type Mode = "managed" | "anthropic-key" | "openai-key" | "endpoint";

export type Effort = "low" | "medium" | "high";

/**
 * A tool the model may call (M6 PR 2c): its name, what it does in words the model reads, and a JSON schema of its input.
 * The same bytes on every request of a conversation, in the same order, so the prompt cache and the model's thinking
 * stay valid from one round to the next.
 */
export type ToolSpec = { readonly name: string; readonly description: string; readonly schema: Readonly<Record<string, unknown>> };

/** A call the model made. `input` is whatever it sent: every tool checks its own input. */
export type ToolCall = { readonly id: string; readonly name: string; readonly input: unknown };

/** What a call came to, as the model reads it. */
export type ToolResult = { readonly callId: string; readonly content: string; readonly error: boolean };

/** The person's words, or for inline assist the instruction and the page text labelled as content (prompts.ts). */
export type UserTurn = { readonly role: "user"; readonly text: string };

/**
 * What the model answered. `raw` is the provider's own record of the turn, sent back exactly as it came within one
 * answer, so the model's reasoning between tool calls stays its own; a provider ignores a `raw` that isn't its own and
 * sends the text and the calls instead.
 */
export type AssistantTurn = { readonly role: "assistant"; readonly text: string; readonly calls?: readonly ToolCall[]; readonly raw?: Raw };

/** What the calls in the turn before came to. Page text reaches a chat's model only here (prompts.ts). */
export type ToolTurn = { readonly role: "tool"; readonly results: readonly ToolResult[] };

/** One turn of the conversation. */
export type Turn = UserTurn | AssistantTurn | ToolTurn;

/** A provider's own form of an assistant turn. */
export type Raw = { readonly provider: "anthropic"; readonly content: readonly unknown[] };

export type StreamRequest = {
  readonly model: string;
  readonly system: string;
  readonly turns: readonly Turn[];
  /** Tools the model may call; none for inline assist. The model chooses whether to (`auto`). */
  readonly tools?: readonly ToolSpec[];
  /** The most the reply may be, in tokens, thinking included. */
  readonly maxTokens: number;
  readonly effort: Effort;
  /** Stops the request at the provider: the person cancelled, or their browser went away. */
  readonly signal: AbortSignal;
};

/** Tokens one model used. Output includes thinking. */
export type ModelUsage = { readonly model: string; readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };

/**
 * Why the reply ended: it was finished, it reached the reply limit, every model that ran declined it, the model
 * called tools and waits for what they came to, it wrote a call of a tool out as text, which is never run
 * (decision 0132), or it called a tool with an input that isn't JSON (decision 0149).
 */
export type StopReason = "end" | "limit" | "refusal" | "tools" | "written" | "garbled";

export type StreamEvent =
  | { readonly type: "text"; readonly text: string }
  /** The model that was writing declined and a fallback starts the answer again: drop the text that came so far. */
  | { readonly type: "restart" }
  /** The model called tools: the calls, and the turn to send back before what they came to. Just before `done`. */
  | { readonly type: "tools"; readonly calls: readonly ToolCall[]; readonly turn: AssistantTurn }
  /**
   * The end. `usage` lists each model that ran (a fallback adds one), or is null when the provider didn't say, which
   * the server charges as the reservation. `raw`, with a garbled stop: what came of the calls, broken as it is. It holds a
   * page's text, so it isn't logged.
   */
  | { readonly type: "done"; readonly stop: StopReason; readonly usage: readonly ModelUsage[] | null; readonly raw?: string };

export interface Provider {
  /** Streams a reply. Throws an AiError for anything the provider refused or that failed on the way. */
  stream(request: StreamRequest): AsyncIterable<StreamEvent>;
  /** The models the key or endpoint can use: how a key is checked when it is saved. */
  listModels(signal: AbortSignal): Promise<string[]>;
}
