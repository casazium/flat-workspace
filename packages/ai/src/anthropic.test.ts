import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicProvider, deadline, FALLBACK_BETA, stopOf, usageFrom } from "./anthropic.ts";
import { AiError } from "./errors.ts";
import { fakeFetch, json, sse } from "./fake-fetch.ts";
import type { StreamEvent, StreamRequest } from "./types.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const request = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  model: "claude-opus-5-5",
  system: "system prompt",
  turns: [{ role: "user", text: "hello" }],
  maxTokens: 4000,
  effort: "low",
  signal: new AbortController().signal,
  ...over,
});

const start = (model = "claude-opus-5-5") => ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } }] as const;
const textBlock = (index: number, text: string) =>
  [
    ["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index }],
  ] as const;
const end = (stop: string, usage: Record<string, unknown>) =>
  [
    ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage }],
    ["message_stop", { type: "message_stop" }],
  ] as const;

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

async function failure(stream: AsyncIterable<StreamEvent>): Promise<AiError> {
  try {
    await collect(stream);
  } catch (error) {
    if (error instanceof AiError) return error;
    throw error;
  }
  throw new Error("expected the stream to fail");
}

describe("positive", () => {
  it("streams text and ends with the usage of the model that ran", async () => {
    const { fetch, calls } = fakeFetch([sse([start(), ...textBlock(0, "Hel"), ...textBlock(1, "lo"), ...end("end_turn", { output_tokens: 7, input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 })])]);
    const events = await collect(anthropicProvider({ apiKey: "sk-test", fetch }).stream(request()));
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "done", stop: "end", usage: [{ model: "claude-opus-5-5", input: 12, output: 7, cacheRead: 3, cacheWrite: 2 }] },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(calls[0]!.headers.get("anthropic-beta")).toBe(FALLBACK_BETA);
    expect(calls[0]!.body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      system: "system prompt",
      stream: true,
      messages: [{ role: "user", content: "hello" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
      fallbacks: [{ model: "claude-opus-4-8" }],
    });
  });

  it("meters each model that ran when a fallback finished the answer", async () => {
    const iterations = [
      { type: "message", model: null, input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
      { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 110, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
    ];
    const fallbackBlock = [
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal" } } }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
    ] as const;
    const { fetch } = fakeFetch([sse([start(), ...textBlock(0, "part"), ...fallbackBlock, ...textBlock(2, " rest"), ...end("end_turn", { input_tokens: 110, output_tokens: 40, iterations })])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    // The declined model's "part" is followed by a restart, so what the person sees is only the fallback's answer.
    expect(events.filter((e) => e.type !== "done")).toEqual([{ type: "text", text: "part" }, { type: "restart" }, { type: "text", text: " rest" }]);
    expect(events.at(-1)).toEqual({
      type: "done",
      stop: "end",
      usage: [
        { model: "claude-opus-5-5", input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        { model: "claude-opus-4-8", input: 110, output: 40, cacheRead: 0, cacheWrite: 0 },
      ],
    });
  });

  it("asks Haiku 5.5 for no fallback, which it doesn't have", async () => {
    const { fetch, calls } = fakeFetch([sse([start("claude-haiku-5-5"), ...textBlock(0, "x"), ...end("end_turn", { output_tokens: 1 })])]);
    await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request({ model: "claude-haiku-5-5", effort: "medium" })));
    expect(calls[0]!.body).not.toHaveProperty("fallbacks");
    expect(calls[0]!.headers.get("anthropic-beta")).toBeNull();
    expect(calls[0]!.body).toMatchObject({ output_config: { effort: "medium" } });
  });

  it("lists the key's models", async () => {
    const { fetch, calls } = fakeFetch([json(200, { data: [{ id: "claude-opus-5-5", type: "model", display_name: "Opus", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "a", last_id: "a" })]);
    expect(await anthropicProvider({ apiKey: "k", fetch }).listModels(new AbortController().signal)).toEqual(["claude-opus-5-5"]);
    expect(calls[0]!.url).toContain("/v1/models");
  });

  it("names the reasons a reply stops", () => {
    expect(stopOf("end_turn")).toBe("end");
    expect(stopOf("max_tokens")).toBe("limit");
    expect(stopOf("refusal")).toBe("refusal");
  });
});

describe("negative", () => {
  it("a refused key is a key error", async () => {
    const { fetch } = fakeFetch([json(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })]);
    const error = await failure(anthropicProvider({ apiKey: "bad", fetch }).stream(request()));
    expect(error.code).toBe("key");
  });

  it("a 403 is a key error too", async () => {
    const { fetch } = fakeFetch([json(403, { type: "error", error: { type: "permission_error", message: "no" } })]);
    expect((await failure(anthropicProvider({ apiKey: "k", fetch }).stream(request()))).code).toBe("key");
  });

  it("rate limiting is busy, with the provider's wait", async () => {
    const { fetch } = fakeFetch([json(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "30" })]);
    const error = await failure(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(error.code).toBe("busy");
    expect(error.retryAfterS).toBe(30);
  });

  it("a bad request is rejected and a server error is unavailable", async () => {
    const bad = fakeFetch([json(400, { type: "error", error: { type: "invalid_request_error", message: "no" } })]);
    expect((await failure(anthropicProvider({ apiKey: "k", fetch: bad.fetch }).stream(request()))).code).toBe("rejected");
    const down = fakeFetch([json(529, { type: "error", error: { type: "overloaded_error", message: "busy" } })]);
    expect((await failure(anthropicProvider({ apiKey: "k", fetch: down.fetch }).stream(request()))).code).toBe("unavailable");
  });

  it("a connection that breaks mid-stream is unavailable, not a finished answer", async () => {
    const { fetch } = fakeFetch([sse([start(), ...textBlock(0, "par")], { cutAfter: 3 }), sse([start()], { cutAfter: 1 }), sse([start()], { cutAfter: 1 })]);
    const seen: StreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of anthropicProvider({ apiKey: "k", fetch }).stream(request())) seen.push(event);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AiError);
    expect((caught as AiError).code).toBe("unavailable");
    expect(seen.some((e) => e.type === "done")).toBe(false);
  });

  it("a key the provider refuses can't list models", async () => {
    const { fetch } = fakeFetch([json(401, { type: "error", error: { type: "authentication_error", message: "no" } })]);
    await expect(anthropicProvider({ apiKey: "k", fetch }).listModels(new AbortController().signal)).rejects.toMatchObject({ code: "key" });
  });

  it("a network failure listing models is unavailable", async () => {
    const fetch = (async () => {
      throw new TypeError("network down");
    }) as typeof globalThis.fetch;
    await expect(anthropicProvider({ apiKey: "k", fetch }).listModels(new AbortController().signal)).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("edge cases", () => {
  it("a refusal from every model ends with refusal and its usage", async () => {
    const { fetch } = fakeFetch([sse([start(), ...end("refusal", { input_tokens: 12, output_tokens: 0 })])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(events).toEqual([{ type: "done", stop: "refusal", usage: [{ model: "claude-opus-5-5", input: 12, output: 0, cacheRead: 0, cacheWrite: 0 }] }]);
  });

  it("an answer cut at the reply limit says so", async () => {
    const { fetch } = fakeFetch([sse([start(), ...textBlock(0, "long"), ...end("max_tokens", { output_tokens: 4000 })])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(events.at(-1)).toMatchObject({ type: "done", stop: "limit" });
  });

  it("our own cancel is a cancel, before or during the request", async () => {
    const before = new AbortController();
    before.abort();
    const { fetch } = fakeFetch([sse([start()])]);
    expect((await failure(anthropicProvider({ apiKey: "k", fetch }).stream(request({ signal: before.signal })))).code).toBe("cancelled");

    const during = new AbortController();
    const slow = fakeFetch([
      (req) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const [name, data] = start();
              controller.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
              req.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ]);
    const stream = anthropicProvider({ apiKey: "k", fetch: slow.fetch }).stream(request({ signal: during.signal }));
    setTimeout(() => during.abort(), 20);
    expect((await failure(stream)).code).toBe("cancelled");
  });

  it("thinking blocks never reach the answer", async () => {
    const thinking = [
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "secret" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ] as const;
    const { fetch } = fakeFetch([sse([start(), ...thinking, ...textBlock(1, "visible"), ...end("end_turn", { output_tokens: 9 })])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "visible" }]);
  });

  it("keeps each attempt apart, even two by one model, and reads top-level usage without iterations", () => {
    const u = (model: string | null, input: number) => ({ type: "message", model, input_tokens: input, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 });
    expect(usageFrom("m", { model: "m", usage: { input_tokens: 0, output_tokens: 0, iterations: [u(null, 5), u("m", 7), { ...u("x", 1), type: "compaction" }] } })).toEqual([
      { model: "m", input: 5, output: 1, cacheRead: 1, cacheWrite: 1 },
      { model: "m", input: 7, output: 1, cacheRead: 1, cacheWrite: 1 },
    ]);
    expect(usageFrom("m", { model: "served", usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: null, iterations: [] } })).toEqual([{ model: "served", input: 3, output: 4, cacheRead: 0, cacheWrite: 0 }]);
    expect(usageFrom("m", { model: "served", usage: { input_tokens: 3, output_tokens: 4 } })).toEqual([{ model: "served", input: 3, output: 4, cacheRead: 0, cacheWrite: 0 }]);
  });

  it("an empty text delta isn't sent on", async () => {
    const { fetch } = fakeFetch([sse([start(), ...textBlock(0, ""), ...end("end_turn", { output_tokens: 0 })])]);
    expect((await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()))).map((e) => e.type)).toEqual(["done"]);
  });

  it("takes nothing from the server's environment: not its address, a second credential, or a debug log", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://169.254.169.254");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "our-own-token");
    vi.stubEnv("ANTHROPIC_API_KEY", "our-own-key");
    vi.stubEnv("ANTHROPIC_LOG", "debug");
    const logged = vi.spyOn(console, "debug").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { fetch, calls } = fakeFetch([sse([start(), ...end("end_turn", { output_tokens: 0 })])]);
    await collect(anthropicProvider({ apiKey: "workspace-key", fetch }).stream(request()));
    expect(calls[0]!.url.startsWith("https://api.anthropic.com/v1/messages")).toBe(true);
    // The SDK sends the key it is given as a bearer token; ours from the environment would have replaced it.
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer workspace-key");
    expect(calls[0]!.headers.get("x-api-key")).toBeNull();
    expect([logged.mock.calls, info.mock.calls]).toEqual([[], []]);
  });

  it("sends no trace context, even where the server has OpenTelemetry set up", async () => {
    // The OpenTelemetry API the SDK itself loads, with a propagator such as a traced server would register.
    type Otel = { propagation: { setGlobalPropagator(p: object): boolean; disable(): void } };
    const require = createRequire(import.meta.url);
    const otel = createRequire(require.resolve("@anthropic-ai/sdk"))("@opentelemetry/api") as Otel;
    otel.propagation.setGlobalPropagator({
      inject: (_context: unknown, carrier: unknown, setter: { set(c: unknown, k: string, v: string): void }) => setter.set(carrier, "traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"),
      extract: (context: unknown) => context,
      fields: () => ["traceparent"],
    });
    try {
      vi.stubEnv("ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE", "content");
      const { fetch, calls } = fakeFetch([sse([start(), ...end("end_turn", { output_tokens: 0 })])]);
      await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
      expect(calls[0]!.headers.get("traceparent")).toBeNull();
    } finally {
      otel.propagation.disable();
    }
  });

  it("a reply whose body stalls past its deadline took too long; the caller's own cancel is still a cancel", async () => {
    // Headers and the first event come at once, then nothing: the SDK's own timeout has already stopped counting.
    const stalled = (request: Request) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify(start()[1])}\n\n`));
          request.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const late = await failure(anthropicProvider({ apiKey: "k", fetch: fakeFetch([stalled]).fetch, timeoutMs: 30 }).stream(request()));
    expect([late.code, late.message]).toEqual(["unavailable", "Anthropic took too long"]);
    const caller = new AbortController();
    const cancelled = anthropicProvider({ apiKey: "k", fetch: fakeFetch([stalled]).fetch, timeoutMs: 60_000 }).stream(request({ signal: caller.signal }));
    setTimeout(() => caller.abort(), 20);
    expect((await failure(cancelled)).code).toBe("cancelled");
    const both = deadline(new AbortController().signal, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(both.aborted).toBe(true);
  });

  it("uses the base URL it is given", async () => {
    const { fetch, calls } = fakeFetch([sse([start(), ...end("end_turn", { output_tokens: 0 })])]);
    await collect(anthropicProvider({ apiKey: "k", fetch, baseURL: "http://127.0.0.1:9" }).stream(request()));
    expect(calls[0]!.url.startsWith("http://127.0.0.1:9/v1/messages")).toBe(true);
  });
});
