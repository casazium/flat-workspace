/**
 * What the server asks of a model, and what comes back (docs/design/m6-ai-mcp.md, "Where the model runs"). One small
 * interface with an implementation per provider, so the server's routes, metering and caps never see an SDK. Nothing
 * here imports a database, the UI or the network policy: whoever makes a provider passes those in.
 */

/** The features that ask a model, each with its own reply limit. */
export type Feature = "inline";

/** Where a workspace's requests go: our account, its own key for a provider, or an OpenAI-compatible endpoint. */
export type Mode = "managed" | "anthropic-key" | "openai-key" | "endpoint";

export type Effort = "low" | "medium" | "high";

/** One turn of the conversation. Page text only ever arrives inside user turns, labelled as content (prompts.ts). */
export type Turn = { readonly role: "user" | "assistant"; readonly text: string };

export type StreamRequest = {
  readonly model: string;
  readonly system: string;
  readonly turns: readonly Turn[];
  /** The most the reply may be, in tokens, thinking included. */
  readonly maxTokens: number;
  readonly effort: Effort;
  /** Stops the request at the provider: the person cancelled, or their browser went away. */
  readonly signal: AbortSignal;
};

/** Tokens one model used. Output includes thinking. */
export type ModelUsage = { readonly model: string; readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };

/** Why the reply ended: it was finished, it reached the reply limit, or every model that ran declined it. */
export type StopReason = "end" | "limit" | "refusal";

export type StreamEvent =
  | { readonly type: "text"; readonly text: string }
  /** The model that was writing declined and a fallback starts the answer again: drop the text that came so far. */
  | { readonly type: "restart" }
  /**
   * The end. `usage` lists each model that ran (a fallback adds one), or is null when the provider didn't say, which
   * the server charges as the reservation.
   */
  | { readonly type: "done"; readonly stop: StopReason; readonly usage: readonly ModelUsage[] | null };

export interface Provider {
  /** Streams a reply. Throws an AiError for anything the provider refused or that failed on the way. */
  stream(request: StreamRequest): AsyncIterable<StreamEvent>;
  /** The models the key or endpoint can use: how a key is checked when it is saved. */
  listModels(signal: AbortSignal): Promise<string[]>;
}
