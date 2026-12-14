import { afterEach, describe, expect, it, vi } from "vitest";
import { AiError } from "./errors.ts";
import { fakeFetch, json, sse } from "./fake-fetch.ts";
import { finishOf, openAiProvider, usageOfChunk } from "./openai.ts";
import type { StreamEvent, StreamRequest } from "./types.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const request = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  model: "gpt-test",
  system: "system prompt",
  turns: [{ role: "user", text: "hello" }],
  maxTokens: 4000,
  effort: "low",
  signal: new AbortController().signal,
  ...over,
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => [null, { id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta, finish_reason: finish }] }] as const;
const usageChunk = (prompt: number, completion: number, cached?: number) =>
  [null, { id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) } }] as const;
const done = [null, "[DONE]"] as const;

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
  it("streams OpenAI's answer with usage, sending the newer limit name", async () => {
    const { fetch, calls } = fakeFetch([sse([chunk({ role: "assistant", content: "" }), chunk({ content: "Hi" }), chunk({ content: " there" }, "stop"), usageChunk(20, 5, 8), done])]);
    const events = await collect(openAiProvider({ apiKey: "sk-test", kind: "openai", fetch }).stream(request()));
    expect(events).toEqual([
      { type: "text", text: "Hi" },
      { type: "text", text: " there" },
      { type: "done", stop: "end", usage: [{ model: "gpt-test", input: 12, output: 5, cacheRead: 8, cacheWrite: 0 }] },
    ]);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(calls[0]!.body).toEqual({
      model: "gpt-test",
      messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "hello" },
      ],
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 4000,
    });
  });

  it("sends an endpoint max_tokens, to its own address", async () => {
    const { fetch, calls } = fakeFetch([sse([chunk({ content: "ok" }, "stop"), usageChunk(3, 1), done])]);
    await collect(openAiProvider({ apiKey: "none", kind: "endpoint", baseURL: "https://llm.example.com/v1", fetch }).stream(request()));
    expect(calls[0]!.url).toBe("https://llm.example.com/v1/chat/completions");
    expect(calls[0]!.body).toMatchObject({ max_tokens: 4000 });
    expect(calls[0]!.body).not.toHaveProperty("max_completion_tokens");
  });

  it("lists models", async () => {
    const { fetch } = fakeFetch([json(200, { object: "list", data: [{ id: "a", object: "model", created: 1, owned_by: "x" }, { id: "b", object: "model", created: 1, owned_by: "x" }] })]);
    expect(await openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://llm.example.com/v1", fetch }).listModels(new AbortController().signal)).toEqual(["a", "b"]);
  });

  it("names finish reasons", () => {
    expect(finishOf("stop")).toBe("end");
    expect(finishOf("length")).toBe("limit");
    expect(finishOf("content_filter")).toBe("refusal");
  });
});

describe("negative", () => {
  it("a refused key, rate limiting and a bad request", async () => {
    const key = fakeFetch([json(401, { error: { message: "bad key" } })]);
    expect((await failure(openAiProvider({ apiKey: "k", kind: "openai", fetch: key.fetch }).stream(request()))).code).toBe("key");
    const busy = fakeFetch([json(429, { error: { message: "slow" } }, { "retry-after": "12" })]);
    const error = await failure(openAiProvider({ apiKey: "k", kind: "openai", fetch: busy.fetch }).stream(request()));
    expect([error.code, error.retryAfterS]).toEqual(["busy", 12]);
    const bad = fakeFetch([json(404, { error: { message: "no such model" } })]);
    expect((await failure(openAiProvider({ apiKey: "k", kind: "openai", fetch: bad.fetch }).stream(request()))).code).toBe("rejected");
  });

  it("a tool call is refused, never passed on", async () => {
    const { fetch } = fakeFetch([sse([chunk({ tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "x", arguments: "{}" } }] }), chunk({}, "tool_calls"), done])]);
    const error = await failure(openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://e.example.com/v1", fetch }).stream(request()));
    expect(error.code).toBe("invalid");
  });

  it("a stream that ends without a finish reason didn't finish", async () => {
    const { fetch } = fakeFetch([sse([chunk({ content: "half" }), done])]);
    const error = await failure(openAiProvider({ apiKey: "k", kind: "openai", fetch }).stream(request()));
    expect(error.code).toBe("unavailable");
  });

  it("a redirect from an endpoint is a failure, not followed", async () => {
    // The server's fetcher hands redirects back as they are; the SDK treats them as errors.
    const { fetch, calls } = fakeFetch([new Response(null, { status: 302, headers: { location: "http://169.254.169.254/", "x-should-retry": "false" } })]);
    const error = await failure(openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://e.example.com/v1", fetch }).stream(request()));
    expect(error.code).toBe("unavailable");
    expect(calls).toHaveLength(1);
  });

  it("an endpoint that can't list models fails the check", async () => {
    const { fetch } = fakeFetch([json(500, { error: { message: "down" } })]);
    await expect(openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://e.example.com/v1", fetch }).listModels(new AbortController().signal)).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("edge cases", () => {
  it("takes nothing from the server's environment: not its address, organization, project or a debug log", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "http://169.254.169.254/v1");
    vi.stubEnv("OPENAI_ORG_ID", "org-ours");
    vi.stubEnv("OPENAI_PROJECT_ID", "proj-ours");
    vi.stubEnv("OPENAI_ADMIN_KEY", "admin-ours");
    vi.stubEnv("OPENAI_API_KEY", "sk-ours");
    vi.stubEnv("OPENAI_LOG", "debug");
    const logged = vi.spyOn(console, "debug").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { fetch, calls } = fakeFetch([sse([chunk({ content: "ok" }, "stop"), usageChunk(3, 1), done]), sse([chunk({ content: "ok" }, "stop"), usageChunk(3, 1), done])]);
    await collect(openAiProvider({ apiKey: "sk-workspace", kind: "openai", fetch }).stream(request()));
    await collect(openAiProvider({ apiKey: "none", kind: "endpoint", baseURL: "https://llm.example.com/v1", fetch }).stream(request()));
    expect(calls.map((c) => c.url)).toEqual(["https://api.openai.com/v1/chat/completions", "https://llm.example.com/v1/chat/completions"]);
    for (const call of calls) {
      expect([call.headers.get("openai-organization"), call.headers.get("openai-project")]).toEqual([null, null]);
    }
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer sk-workspace", "Bearer none"]);
    expect([logged.mock.calls, info.mock.calls]).toEqual([[], []]);
  });

  it("missing usage ends with null, which the server charges as reserved", async () => {
    const { fetch } = fakeFetch([sse([chunk({ content: "x" }, "stop"), done])]);
    const events = await collect(openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://e.example.com/v1", fetch }).stream(request()));
    expect(events.at(-1)).toEqual({ type: "done", stop: "end", usage: null });
  });

  it("cut at the limit, and a content filter", async () => {
    const limit = fakeFetch([sse([chunk({ content: "x" }, "length"), done])]);
    expect((await collect(openAiProvider({ apiKey: "k", kind: "openai", fetch: limit.fetch }).stream(request()))).at(-1)).toMatchObject({ stop: "limit" });
    const filtered = fakeFetch([sse([chunk({}, "content_filter"), done])]);
    expect((await collect(openAiProvider({ apiKey: "k", kind: "openai", fetch: filtered.fetch }).stream(request()))).at(-1)).toMatchObject({ stop: "refusal" });
  });

  it("cached tokens never exceed the prompt", () => {
    expect(usageOfChunk("m", { prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } })).toEqual({ model: "m", input: 0, output: 1, cacheRead: 5, cacheWrite: 0 });
    expect(usageOfChunk("m", { prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: null })).toEqual({ model: "m", input: 5, output: 1, cacheRead: 0, cacheWrite: 0 });
  });

  it("a cancel is a cancel", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const { fetch } = fakeFetch([sse([done])]);
    expect((await failure(openAiProvider({ apiKey: "k", kind: "openai", fetch }).stream(request({ signal: aborted.signal })))).code).toBe("cancelled");
  });

  it("a stop or the deadline during the answer is told as such, though the SDK ends the stream quietly", async () => {
    // The first chunk comes at once, then nothing until the signal fires.
    const stalled = (request: Request) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "Hal" })[1])}\n\n`));
          request.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const caller = new AbortController();
    const stopped = openAiProvider({ apiKey: "k", kind: "openai", fetch: fakeFetch([stalled]).fetch, timeoutMs: 60_000 }).stream(request({ signal: caller.signal }));
    setTimeout(() => caller.abort(), 30);
    expect((await failure(stopped)).code).toBe("cancelled");
    const late = await failure(openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "https://llm.example/v1", fetch: fakeFetch([stalled]).fetch, timeoutMs: 30 }).stream(request()));
    expect(late.code).toBe("unavailable");
    expect(late.message).toMatch(/took too long/);
  });

  it("a chunk without choices and a model name keeps the requested model", async () => {
    const { fetch } = fakeFetch([sse([chunk({ content: "a" }, "stop"), [null, { id: "c", object: "chat.completion.chunk", created: 1, model: "", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }], done])]);
    const events = await collect(openAiProvider({ apiKey: "k", kind: "openai", fetch }).stream(request()));
    expect(events.at(-1)).toMatchObject({ usage: [{ model: "gpt-test" }] });
  });
});
