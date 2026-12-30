import { describe, expect, it } from "vitest";
import { anthropicProvider, BINDING_BETA, callsOf, FALLBACK_BETA, messageOf, replayOf, stopOf } from "./anthropic.ts";
import { AiError } from "./errors.ts";
import { fakeFetch, sse } from "./fake-fetch.ts";
import { finishOf, looksLikeCall, MAX_CALLS, messagesOf, openAiProvider } from "./openai.ts";
import { bytesOf, chatPrompt, chatTurn, MAX_MESSAGE, type OpenPage, PromptError } from "./prompts.ts";
import { scriptedProvider, standinProvider } from "./standin.ts";
import type { StreamEvent, StreamRequest, ToolSpec, Turn } from "./types.ts";

/** Tool use (M6 PR 2c): what each provider sends with tools, and the calls and turn it gives back. */

const TOOLS: ToolSpec[] = [{ name: "get_page", description: "Reads a page.", schema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] } }];

const request = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  model: "claude-opus-5-5",
  system: chatPrompt({ app: "Acme", databases: true, families: true }),
  turns: [{ role: "user", text: "What does the plan say?" }],
  maxTokens: 8000,
  effort: "medium",
  signal: new AbortController().signal,
  tools: TOOLS,
  ...over,
});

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

// Anthropic's stream, as server-sent events.
const start = (model = "claude-opus-5-5") => ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1 } } }] as const;
const thinking = (index: number, signature: string) =>
  [
    ["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }],
    ["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature } }],
    ["content_block_stop", { type: "content_block_stop", index }],
  ] as const;
const text = (index: number, words: string) =>
  [
    ["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: words } }],
    ["content_block_stop", { type: "content_block_stop", index }],
  ] as const;
const toolUse = (index: number, id: string, name: string, input: unknown) =>
  [
    ["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }],
    ["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }],
    ["content_block_stop", { type: "content_block_stop", index }],
  ] as const;
const fallback = (index: number) =>
  [
    ["content_block_start", { type: "content_block_start", index, content_block: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal" } } }],
    ["content_block_stop", { type: "content_block_stop", index }],
  ] as const;
const end = (stop: string) =>
  [
    ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30, input_tokens: 50 } }],
    ["message_stop", { type: "message_stop" }],
  ] as const;

// OpenAI's stream.
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => [null, { id: "c1", object: "chat.completion.chunk", created: 1, model: "local", choices: [{ index: 0, delta, finish_reason: finish }] }] as const;
const done = [null, "[DONE]"] as const;
const endpoint = (fetch: typeof globalThis.fetch) => openAiProvider({ apiKey: "none", kind: "endpoint", baseURL: "https://models.example.com/v1", fetch });

describe("positive", () => {
  it("sends Anthropic the tools, asks it to drop thinking whose conversation changed, and caches the conversation", async () => {
    const { fetch, calls } = fakeFetch([sse([start(), ...thinking(0, "sig-1"), ...toolUse(1, "toolu_1", "get_page", { pageId: "p_1" }), ...end("tool_use")])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(calls[0]!.headers.get("anthropic-beta")).toBe(`${FALLBACK_BETA},${BINDING_BETA}`);
    expect(calls[0]!.body).toMatchObject({
      tools: [{ name: "get_page", description: "Reads a page.", input_schema: TOOLS[0]!.schema }],
      tool_choice: { type: "auto" },
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      cache_control: { type: "ephemeral" },
      fallbacks: [{ model: "claude-opus-4-8" }],
    });
    const calledWith = { id: "toolu_1", name: "get_page", input: { pageId: "p_1" } };
    expect(events[0]).toEqual({
      type: "tools",
      calls: [calledWith],
      // The turn goes back as it came, thinking and its signature included.
      turn: {
        role: "assistant",
        text: "",
        calls: [calledWith],
        raw: { provider: "anthropic", content: [{ type: "thinking", thinking: "", signature: "sig-1" }, { type: "tool_use", ...calledWith }] },
      },
    });
    expect(events[1]).toMatchObject({ type: "done", stop: "tools" });
  });

  it("sends a turn of Anthropic's back exactly, and what its calls came to as tool results", async () => {
    const raw = [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "t1", name: "get_page", input: { pageId: "p_1" } }];
    const turns: Turn[] = [
      { role: "user", text: "Q" },
      { role: "assistant", text: "", calls: [{ id: "t1", name: "get_page", input: { pageId: "p_1" } }], raw: { provider: "anthropic", content: raw } },
      { role: "tool", results: [{ callId: "t1", content: "{\"markdown\":\"x\"}", error: false }] },
    ];
    const { fetch, calls } = fakeFetch([sse([start(), ...text(0, "It says x."), ...end("end_turn")])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request({ turns })));
    expect((calls[0]!.body as { messages: unknown }).messages).toEqual([
      { role: "user", content: "Q" },
      { role: "assistant", content: raw },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{\"markdown\":\"x\"}" }] },
    ]);
    expect(events).toEqual([{ type: "text", text: "It says x." }, { type: "done", stop: "end", usage: [{ model: "claude-opus-5-5", input: 50, output: 30, cacheRead: 0, cacheWrite: 0 }] }]);
  });

  it("gives OpenAI-compatible servers the tools as functions, and puts together calls that come in pieces", async () => {
    const { fetch, calls } = fakeFetch([
      sse([
        chunk({ role: "assistant", content: "" }),
        chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "get_page", arguments: "{\"page" } }] }),
        // Some servers repeat the name in every piece: it is the same name, not more of it.
        chunk({ tool_calls: [{ index: 0, function: { name: "get_page", arguments: "Id\":\"p_1\"}" } }] }),
        chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "get_page", arguments: "" } }] }, "tool_calls"),
        done,
      ]),
    ]);
    const events = await collect(endpoint(fetch).stream(request({ model: "local" })));
    expect(calls[0]!.body).toMatchObject({ tools: [{ type: "function", function: { name: "get_page", description: "Reads a page.", parameters: TOOLS[0]!.schema } }], tool_choice: "auto" });
    const made = [
      { id: "call_a", name: "get_page", input: { pageId: "p_1" } },
      // No arguments at all is an empty input, which the tool then refuses for what's missing.
      { id: "call_b", name: "get_page", input: {} },
    ];
    expect(events).toEqual([{ type: "tools", calls: made, turn: { role: "assistant", text: "", calls: made } }, { type: "done", stop: "tools", usage: null }]);
  });

  it("sends an OpenAI-compatible server the turn of calls, and one tool message for each result", () => {
    expect(messagesOf({ role: "assistant", text: "Looking.", calls: [{ id: "c1", name: "get_page", input: { pageId: "p" } }], raw: { provider: "anthropic", content: [] } })).toEqual([
      { role: "assistant", content: "Looking.", tool_calls: [{ id: "c1", type: "function", function: { name: "get_page", arguments: "{\"pageId\":\"p\"}" } }] },
    ]);
    expect(messagesOf({ role: "tool", results: [{ callId: "c1", content: "ok", error: false }, { callId: "c2", content: "no such page", error: true }] })).toEqual([
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "tool", tool_call_id: "c2", content: "Error: no such page" },
    ]);
  });

  it("scripts calls in the stand-in, and the end-to-end stand-in reads the open page, then proposes from what it read", async () => {
    const scripted = scriptedProvider(() => [{ text: "Let me look." }, { stop: "end", usage: null, calls: [{ id: "c", name: "get_page", input: {} }] }]);
    expect(await collect(scripted.stream(request()))).toEqual([
      { type: "text", text: "Let me look." },
      { type: "tools", calls: [{ id: "c", name: "get_page", input: {} }], turn: { role: "assistant", text: "Let me look.", calls: [{ id: "c", name: "get_page", input: {} }] } },
      { type: "done", stop: "tools", usage: null },
    ]);
    const asked = chatTurn("[[replace]] please", opened("p_9"));
    const first = await collect(standinProvider().stream(request({ turns: [asked] })));
    const call = first.find((e) => e.type === "tools");
    expect(call).toMatchObject({ calls: [{ name: "get_page", input: { pageId: "p_9" } }] });
    const read = JSON.stringify({ page: { id: "p_9", title: "Plan" }, blocks: [{ id: "b_1", hash: "0123456789abcdef" }] });
    const turns: Turn[] = [asked, (call as { turn: Turn }).turn, { role: "tool", results: [{ callId: "call_0_get_page", content: read, error: false }] }];
    const second = await collect(standinProvider().stream(request({ turns })));
    expect(second.find((e) => e.type === "tools")).toMatchObject({
      calls: [{ name: "update_page", input: { pageId: "p_9", from: "b_1", to: "b_1", hashes: ["0123456789abcdef"], markdown: "Replaced by the stand-in." } }],
    });
  });

  it("tells the model which page is open by id only, and counts tools and every turn in the bytes reserved", () => {
    expect(chatTurn("  Summarize this  ", opened("p_1"))).toEqual({ role: "user", text: "Summarize this\n\n(The page I have open: p_1)" });
    expect(chatTurn("Hi", null)).toEqual({ role: "user", text: "Hi" });
    const turns: Turn[] = [
      { role: "user", text: "é" },
      { role: "assistant", text: "a", calls: [{ id: "c", name: "n", input: 1 }] },
      { role: "tool", results: [{ callId: "c", content: "ü", error: false }] },
    ];
    const calls = JSON.stringify([{ id: "c", name: "n", input: 1 }]);
    expect(bytesOf("s", turns)).toBe(1 + 2 + 1 + calls.length + 1 + 2);
    expect(bytesOf("s", turns, TOOLS)).toBe(bytesOf("s", turns) + JSON.stringify(TOOLS[0]).length);
  });

  it("names a stop for tools", () => {
    expect(stopOf("tool_use")).toBe("tools");
    expect(finishOf("tool_calls")).toBe("tools");
  });
});

describe("negative", () => {
  it("refuses an answer that writes a tool call as text, in the forms models use", async () => {
    for (const written of ['{"name": "get_page", "arguments": {"pageId": "p"}}', '<tool_call>{"name":"x"}</tool_call>', "[TOOL_CALLS] get_page", '```json\n[{"name":"get_page","parameters":{}}]\n```', "<function=get_page>{}</function>"]) {
      expect(looksLikeCall(written, ["get_page", "search"])).toBe(true);
      const { fetch } = fakeFetch([sse([chunk({ content: written }, "stop"), done])]);
      // Ended as written, with its usage as far as it is known; none of it is passed on, and nothing is run.
      expect(await collect(endpoint(fetch).stream(request({ model: "local" })))).toEqual([{ type: "done", stop: "written", usage: null }]);
    }
  });

  it("finds a written call after a sentence, in a wrapper, cut short, and drops one beside a real call, which runs", async () => {
    const call = '{"name": "get_page", "parameters": {"pageId": "p"}}';
    for (const written of [`I'll read it. ${call}`, `Sure.\n\n\`\`\`json\n${call}\n\`\`\`\nDone!`, `{"type": "function", "function": ${call}}`, 'On it: {"name":"get_page","arguments":{"pageId":', `{ "name" : "Ada" } then {\n  "name" : "get_page",\n  "arguments" : {} }`, 'I will. {"arguments":{},"name":"get_page"}', 'I will. {"name":"get_page","id":"c1","parameters":{}}', "Sure. <tool_call><function=get_page><parameter=pageId>p", "Sure. <function=get_page>{}", "Sure. [TOOL_CALLS]get_page{}", "Sure. <tool_call>[TOOL_CALLS] get_page", "Sure. <tool_call>get_page\n<arg_key>pageId</arg_key>", 'Sure. <|python_tag|>get_page.call(pageId="p")', 'Sure. {"name":"get_page","arg', 'ok {"name":"get_page","input":{}}', 'Use { "hi\n{"name":"get_page","arguments":{}}', 'Use { "hi\n{"a \\" b": 1, "name":"get_page","arguments":{}}']) {
      expect(looksLikeCall(written, ["get_page"]), written).toBe(true);
    }
    const usage = { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: null };
    const { fetch } = fakeFetch([sse([chunk({ content: "I'll read it. " }), chunk({ content: call, tool_calls: [{ index: 0, id: "c", function: { name: "get_page", arguments: "{}" } }] }, "tool_calls"), [null, { id: "x", object: "chat.completion.chunk", created: 1, model: "local", choices: [], usage }], done])]);
    expect(await collect(endpoint(fetch).stream(request({ model: "local" })))).toEqual([
      { type: "text", text: "I'll read it. " },
      { type: "tools", calls: [{ id: "c", name: "get_page", input: {} }], turn: { role: "assistant", text: "I'll read it. ", calls: [{ id: "c", name: "get_page", input: {} }] } },
      { type: "done", stop: "tools", usage: [{ model: "local", input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }] },
    ]);
  });

  it("refuses calls without a name, past the number allowed, or offered no tools", async () => {
    const cases: Array<[unknown[], string]> = [
      [[chunk({ tool_calls: [{ index: 0, id: "c", function: { arguments: "{}" } }] }, "tool_calls")], "without a name"],
      [[chunk({ tool_calls: [{ index: 1, id: "c", function: { name: "get_page", arguments: "{}" } }] }, "tool_calls")], "without a name"],
      [[chunk({ tool_calls: [{ index: MAX_CALLS, id: "c", function: { name: "get_page" } }] })], "too many"],
      [[chunk({ tool_calls: [{ index: -1, id: "c", function: { name: "get_page" } }] })], "too many"],
      [[chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "get_page", arguments: "x".repeat(400_001) } }] })], "too long"],
    ];
    for (const [chunks, words] of cases) {
      const { fetch } = fakeFetch([sse([...(chunks as Array<readonly [null, unknown]>), done])]);
      const error = await failure(endpoint(fetch).stream(request({ model: "local" })));
      expect(error.message).toContain(words);
    }
    const { fetch } = fakeFetch([sse([chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "get_page", arguments: "{}" } }] }, "tool_calls"), done])]);
    expect(await failure(endpoint(fetch).stream(request({ model: "local", tools: [] })))).toMatchObject({ code: "invalid", message: "The endpoint answered with a tool call" });
  });

  it("refuses an empty message or one too long", () => {
    expect(() => chatTurn(" \n ", null)).toThrow(PromptError);
    expect(() => chatTurn("x".repeat(MAX_MESSAGE + 1), null)).toThrow(/at most 20,000/);
    expect(chatTurn("x".repeat(MAX_MESSAGE), null).text).toHaveLength(MAX_MESSAGE);
  });

  it("runs no call from a turn cut off at the reply limit or declined", async () => {
    for (const finish of ["length", "content_filter"]) {
      const { fetch } = fakeFetch([sse([chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "get_page", arguments: "{\"pageI" } }] }, finish), done])]);
      const events = await collect(endpoint(fetch).stream(request({ model: "local" })));
      expect(events).toEqual([{ type: "done", stop: finish === "length" ? "limit" : "refusal", usage: null }]);
    }
    const { fetch } = fakeFetch([sse([start(), ...toolUse(0, "t", "get_page", { pageId: "p" }), ...end("max_tokens")])]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    expect(events.map((e) => e.type)).toEqual(["done"]);
    expect(events[0]).toMatchObject({ stop: "limit" });
  });

  it("ends an answer that stops for tools without offering any, or without a call", async () => {
    const { fetch } = fakeFetch([sse([start(), ...toolUse(0, "t", "get_page", {}), ...end("tool_use")]), sse([start(), ...text(0, "hm"), ...end("tool_use")])]);
    const provider = anthropicProvider({ apiKey: "k", fetch });
    expect((await collect(provider.stream(request({ tools: [] })))).map((e) => (e.type === "done" ? e.stop : e.type))).toEqual(["end"]);
    expect((await collect(provider.stream(request()))).map((e) => (e.type === "done" ? e.stop : e.type))).toEqual(["text", "end"]);
  });
});

describe("edge cases", () => {
  it(`takes exactly ${MAX_CALLS} calls and 400,000 characters of input in all, and not a character more`, async () => {
    const many = Array.from({ length: MAX_CALLS }, (_, i) => chunk({ tool_calls: [{ index: i, id: `c${i}`, function: { name: "get_page", arguments: "{}" } }] }));
    const { fetch } = fakeFetch([sse([...many, chunk({}, "tool_calls"), done])]);
    const events = await collect(endpoint(fetch).stream(request({ model: "local" })));
    expect((events[0] as unknown as { calls: unknown[] }).calls).toHaveLength(MAX_CALLS);
    // Two calls of 200,000 characters each are the whole allowance; one more character across them is past it.
    const big = (n: number) => `{"pageId":"${"x".repeat(n - 13)}"}`;
    const two = (second: number) => [chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "get_page", arguments: big(200_000) } }] }), chunk({ tool_calls: [{ index: 1, id: "b", function: { name: "get_page", arguments: big(second) } }] }, "tool_calls")];
    const fits = fakeFetch([sse([...two(200_000), done])]);
    expect((await collect(endpoint(fits.fetch).stream(request({ model: "local" }))))[0]).toMatchObject({ type: "tools" });
    const over = fakeFetch([sse([...two(200_001), done])]);
    expect((await failure(endpoint(over.fetch).stream(request({ model: "local" })))).message).toContain("too long");
  });

  it("puts together calls whose pieces interleave, with an id that comes after the first piece", async () => {
    const { fetch } = fakeFetch([
      sse([
        chunk({ tool_calls: [{ index: 0, function: { name: "get_page", arguments: '{"pageId":' } }] }),
        chunk({ tool_calls: [{ index: 1, id: "b", function: { name: "get_page", arguments: '{"pageId":"p_2"}' } }] }),
        chunk({ tool_calls: [{ index: 0, id: "a", function: { arguments: '"p_1"}' } }] }, "tool_calls"),
        done,
      ]),
    ]);
    const events = await collect(endpoint(fetch).stream(request({ model: "local" })));
    expect((events[0] as unknown as { calls: unknown[] }).calls).toEqual([
      { id: "a", name: "get_page", input: { pageId: "p_1" } },
      { id: "b", name: "get_page", input: { pageId: "p_2" } },
    ]);
  });

  it("runs no Anthropic call from a reply declined or cut off by the context window", async () => {
    for (const [reason, stop] of [["refusal", "refusal"], ["model_context_window_exceeded", "limit"]] as const) {
      const { fetch } = fakeFetch([sse([start(), ...toolUse(0, "t", "get_page", { pageId: "p" }), ...end(reason)])]);
      const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
      expect(events.map((e) => e.type)).toEqual(["done"]);
      expect(events[0]).toMatchObject({ stop });
    }
  });

  it("stops the stand-in as the providers stop: no call from a reply cut off or declined, and no tools without a call", async () => {
    const calls = [{ id: "c", name: "get_page", input: {} }];
    for (const stop of ["limit", "refusal"] as const) {
      expect(await collect(scriptedProvider(() => [{ stop, usage: null, calls }]).stream(request()))).toEqual([{ type: "done", stop, usage: null }]);
    }
    expect(await collect(scriptedProvider(() => [{ stop: "tools", usage: null }]).stream(request()))).toEqual([{ type: "done", stop: "end", usage: null }]);
  });

  it("after a fallback, sends back the declined model's text but not its thinking or calls, keeping the fallback where it was", async () => {
    const { fetch } = fakeFetch([
      sse([
        start(),
        ...thinking(0, "declined"),
        ...text(1, "Starting"),
        ...toolUse(2, "t_old", "get_page", { pageId: "x" }),
        ...fallback(3),
        ...thinking(4, "answering"),
        ...toolUse(5, "t_new", "get_page", { pageId: "p_1" }),
        ...end("tool_use"),
      ]),
    ]);
    const events = await collect(anthropicProvider({ apiKey: "k", fetch }).stream(request()));
    const tools = events.find((e) => e.type === "tools") as Extract<StreamEvent, { type: "tools" }>;
    expect(tools.calls).toEqual([{ id: "t_new", name: "get_page", input: { pageId: "p_1" } }]);
    expect(tools.turn.text).toBe("");
    expect(tools.turn.raw?.content.map((b) => (b as { type: string }).type)).toEqual(["text", "fallback", "thinking", "tool_use"]);
    expect(events.map((e) => e.type)).toEqual(["text", "restart", "tools", "done"]);
  });

  it("keeps everything when there was no fallback, and leaves out block types it doesn't know only before one", () => {
    const blocks = [{ type: "thinking" }, { type: "text", text: "a" }, { type: "tool_use", id: "1", name: "n", input: {} }];
    expect(replayOf(blocks)).toEqual(blocks);
    expect(replayOf([{ type: "mystery" }, { type: "fallback" }, { type: "mystery" }])).toEqual([{ type: "fallback" }, { type: "mystery" }]);
    // Two fallbacks: only the last is the boundary.
    expect(callsOf([{ type: "tool_use", id: "1", name: "a", input: {} }, { type: "fallback" }, { type: "tool_use", id: "2", name: "b", input: {} }, { type: "fallback" }, { type: "tool_use", id: "3", name: "c", input: 1 }])).toEqual([{ id: "3", name: "c", input: 1 }]);
  });

  it("sends a turn from another provider as its text and calls, and one without calls as text", () => {
    expect(messageOf({ role: "assistant", text: "Hi", calls: [{ id: "c", name: "n", input: { a: 1 } }] })).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Hi" }, { type: "tool_use", id: "c", name: "n", input: { a: 1 } }],
    });
    expect(messageOf({ role: "assistant", text: "", calls: [{ id: "c", name: "n", input: {} }] })).toEqual({ role: "assistant", content: [{ type: "tool_use", id: "c", name: "n", input: {} }] });
    expect(messageOf({ role: "assistant", text: "Just words", calls: [] })).toEqual({ role: "assistant", content: "Just words" });
    expect(messagesOf({ role: "assistant", text: "Words" })).toEqual([{ role: "assistant", content: "Words" }]);
    expect(messagesOf({ role: "assistant", text: "", calls: [{ id: "c", name: "n", input: undefined }] })).toEqual([{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "n", arguments: "{}" } }] }]);
    expect(messageOf({ role: "tool", results: [{ callId: "c", content: "gone", error: true }] })).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "gone", is_error: true }] });
  });

  it("takes calls that end with stop rather than tool_calls, and names calls without ids", async () => {
    const { fetch } = fakeFetch([sse([chunk({ content: "Checking. " }), chunk({ tool_calls: [{ index: 0, function: { name: "get_page", arguments: " " } }] }, "stop"), done])]);
    const events = await collect(endpoint(fetch).stream(request({ model: "local" })));
    expect(events.filter((e) => e.type !== "text")).toEqual([
      { type: "tools", calls: [{ id: "call_0", name: "get_page", input: {} }], turn: { role: "assistant", text: "Checking. ", calls: [{ id: "call_0", name: "get_page", input: {} }] } },
      { type: "done", stop: "tools", usage: null },
    ]);
  });

  it("holds back what may be a written call, however it is cut, and passes on all of an ordinary answer", async () => {
    const streamed = async (pieces: string[], over: Partial<StreamRequest> = {}) => {
      const { fetch } = fakeFetch([sse([...pieces.map((content) => chunk({ content })), chunk({}, "stop"), done])]);
      const events = await collect(endpoint(fetch).stream(request({ model: "local", ...over })));
      return { texts: events.flatMap((e) => (e.type === "text" ? [e.text] : [])), stop: (events.at(-1) as { stop: string }).stop };
    };
    // One character at a time, no part of the call, its fence or its marker is ever passed on.
    for (const written of ['```json\n{"name":"get_page","arguments":{}}\n```', '{"name":"get_page","arguments":{}}', '<tool_call>{"name":"get_page","arguments":{}}</tool_call>', '<|python_tag|>{"name":"get_page","parameters":{}}', '[TOOL_CALLS] {"name":"get_page","arguments":{}}']) {
      const { texts, stop } = await streamed([...`Yes. ${written}`]);
      expect([texts.join(""), stop], written).toEqual(["Yes. ", "written"]);
    }
    // Ordinary answers arrive whole: links as they come, and from a brace on, with the end.
    expect(await streamed(["See [", "Plan](fw-page:p) ", "a < b and `x`"])).toEqual({ texts: ["See ", "[Plan](fw-page:p) ", "a < b and `x", "`"], stop: "end" });
    expect(await streamed(["Use {", "x} ", "here"])).toEqual({ texts: ["Use ", "{x} here"], stop: "end" });
    // With no tools offered, nothing waits.
    expect(await streamed(["{", "a}"], { tools: [] })).toEqual({ texts: ["{", "a}"], stop: "end" });
  });

  it("passes on what was held when the stream breaks off, unless it is a call", async () => {
    for (const [content, passed] of [["Take {a", ["Take ", "{a"]], ['Yes {"name":"get_page","arguments":{', ["Yes "]]] as const) {
      const { fetch } = fakeFetch([sse([chunk({ content })])]);
      const events: StreamEvent[] = [];
      await expect(async () => {
        for await (const e of endpoint(fetch).stream(request({ model: "local" }))) events.push(e);
      }).rejects.toMatchObject({ code: "unavailable" });
      expect(events).toEqual(passed.map((text) => ({ type: "text", text })));
    }
  });

  it("passes on what was held when time runs out, the provider's own or the caller's", async () => {
    for (const own of [true, false]) {
      const encoder = new TextEncoder();
      const stalled = (async (_url: unknown, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const content of ["Use ", "{x} and more"]) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk({ content })[1])}\n\n`));
              init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )) as typeof fetch;
      const provider = openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: "http://localhost:1/v1", fetch: stalled, ...(own ? { timeoutMs: 100 } : {}) });
      const texts: string[] = [];
      await expect(async () => {
        for await (const e of provider.stream(request({ model: "local", ...(own ? {} : { signal: AbortSignal.timeout(100) }) }))) if (e.type === "text") texts.push(e.text);
      }).rejects.toMatchObject({ code: own ? "unavailable" : "cancelled" });
      expect(texts).toEqual(["Use ", "{x} and more"]);
    }
  });

  it("passes on what was held when the connection drops", async () => {
    const encoder = new TextEncoder();
    let sent = false;
    const dropped = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (sent) return controller.error(new TypeError("terminated"));
            sent = true;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk({ content: "Use {x}" })[1])}\n\n`));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )) as unknown as typeof fetch;
    const texts: string[] = [];
    await expect(async () => {
      for await (const e of endpoint(dropped).stream(request({ model: "local" }))) if (e.type === "text") texts.push(e.text);
    }).rejects.toMatchObject({ code: "unavailable" });
    expect(texts).toEqual(["Use ", "{x}"]);
  });

  it("reads megabytes of anything without holding up the server", () => {
    const long = 1_000_000;
    const began = performance.now();
    for (const text of [" ".repeat(long), "\n".repeat(long), "{".repeat(long), `{${'"'.repeat(long)}`, `{"${'\\"'.repeat(long)}`, `{${'"name" '.repeat(long / 5)}`, `{"name"${" ".repeat(long)}`, "[TOOL_CALLS] ".repeat(long / 10), "<tool_call>".repeat(long / 10)]) {
      looksLikeCall(`a${text}b`, ["get_page"]);
    }
    // Under a second here; a pattern that looks back takes minutes.
    expect(performance.now() - began).toBeLessThan(10_000);
  });

  it("a declined answer is a refusal, though it held a call", async () => {
    const { fetch } = fakeFetch([sse([chunk({ content: 'No. {"name":"get_page","arguments":{}}' }, "content_filter"), done])]);
    expect(await collect(endpoint(fetch).stream(request({ model: "local" })))).toEqual([{ type: "text", text: "No. " }, { type: "done", stop: "refusal", usage: null }]);
  });

  it("says why an answer cut off at its limit or declined ended, and passes on what was held", async () => {
    for (const [reason, stop] of [["length", "limit"], ["content_filter", "refusal"]] as const) {
      const { fetch } = fakeFetch([sse([chunk({ content: "Take {a" }, reason), done])]);
      expect(await collect(endpoint(fetch).stream(request({ model: "local" })))).toEqual([{ type: "text", text: "Take " }, { type: "text", text: "{a" }, { type: "done", stop, usage: null }]);
    }
  });

  it("calls an ordinary answer an answer: JSON of another shape, or text that only mentions a call", async () => {
    for (const written of ['{"name": "Ada"}', "[]", "[1, 2]", "{not json", "Use get_page to read it.", '"name"']) expect(looksLikeCall(written, ["get_page"])).toBe(false);
    // A schema someone asked for names no tool offered, and an answer about prompt formats only mentions the markers.
    for (const written of ['{"name":"add_row","parameters":{"type":"object"}}', '```json\n{"name":"add_row","parameters":{}}\n```', "Hermes models wrap calls in <tool_call> tags.", "Mistral uses [TOOL_CALLS] before them.", "They write <function=add_row> or [TOOL_CALLS]add_row.", 'The tool {"name":"get_page"} reads a page.', 'Two endpoints:\n{"name":"get_page","method":"GET"}\n{"name":"add_user","parameters":["email"]}', '{"name":"get_page","', '"name":"get_page","arguments":{}', '{"title":"get_page","arguments":{}}']) {
      expect(looksLikeCall(written, ["get_page"])).toBe(false);
    }
    const { fetch } = fakeFetch([sse([chunk({ content: '{"name": "Ada"}' }, "tool_calls"), done])]);
    // A server that says tool_calls with no call: the answer simply ends.
    expect(await collect(endpoint(fetch).stream(request({ model: "local" })))).toEqual([{ type: "text", text: '{"name": "Ada"}' }, { type: "done", stop: "end", usage: null }]);
  });

  it("runs the end-to-end stand-in's other chat markers", async () => {
    const stream = (message: string, open: string | null = "p_1") => standinProvider().stream(request({ turns: [chatTurn(message, opened(open))] }));
    const run = (message: string, open: string | null = "p_1") => collect(stream(message, open));
    expect((await run("hello there")).filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("HELLO THERE");
    expect(await failure(stream("[[busy]]"))).toMatchObject({ code: "busy", retryAfterS: 7 });
    expect((await run("[[refuse]]")).at(-1)).toMatchObject({ stop: "refusal" });
    expect(await failure(stream("[[fail]]"))).toMatchObject({ code: "unavailable" });
    expect((await run("[[loop]]")).find((e) => e.type === "tools")).toMatchObject({ calls: [{ name: "search" }] });
    expect((await run("[[row]]", "db_1")).find((e) => e.type === "tools")).toMatchObject({ calls: [{ name: "create_row", input: { databaseId: "db_1" } }] });
    // Without an open page there is nothing to read: the words are answered.
    expect((await run("[[read]] it", null)).find((e) => e.type === "tools")).toBeUndefined();
    const asked = chatTurn("[[read]]", opened("p_1"));
    const first = await collect(standinProvider().stream(request({ turns: [asked] })));
    const turn = (first.find((e) => e.type === "tools") as { turn: Turn }).turn;
    // A result that isn't JSON still gets an answer.
    const second = await collect(standinProvider().stream(request({ turns: [asked, turn, { role: "tool", results: [{ callId: "x", content: "not json", error: true }] }] })));
    expect(second.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("I read [the page](fw-page:p_1).");
    const appended = await collect(standinProvider().stream(request({ turns: [chatTurn("[[append]]", opened("p_1")), turn, { role: "tool", results: [{ callId: "x", content: "{}", error: false }] }] })));
    expect(appended.find((e) => e.type === "tools")).toMatchObject({ calls: [{ name: "append_to_page", input: { pageId: "p_1", markdown: "Added by the stand-in." } }] });
    const later = await collect(standinProvider().stream(request({ turns: [chatTurn("thanks", null), turn, { role: "tool", results: [] }] })));
    expect(later.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toContain("I proposed a change");
  });
});

describe("positive: pages named", () => {
  it("tells each by the person's words, its kind and id, after the open page", () => {
    expect(chatTurn("Add it to Tasks", opened("p_1"), [{ id: "p_2", kind: "database", words: "Tasks" }, { id: "p_3", kind: "row", words: "Book venue" }]).text).toBe('Add it to Tasks\n\n(The page I have open: p_1)\n(The database I call "Tasks": p_2)\n(The row I call "Book venue": p_3)');
  });
});

describe("negative: pages named", () => {
  it("still refuses an empty message", () => {
    expect(() => chatTurn(" ", null, [{ id: "p_2", kind: "page", words: "Tasks" }])).toThrow(PromptError);
  });
});

describe("edge cases: pages named", () => {
  it("tells one with no page open, and adds nothing for none", () => {
    expect(chatTurn("Read Plan", null, [{ id: "p_2", kind: "page", words: "Plan" }]).text).toBe('Read Plan\n\n(The page I call "Plan": p_2)');
    expect(chatTurn("Hi", null, []).text).toBe("Hi");
  });
});

describe("positive: the open page in a conversation that has gone on", () => {
  it("is explained as what \"this page\" means, and only then, and only where one is open", () => {
    expect(chatTurn("Shorten this page", opened("p_1"), [], true).text).toBe('Shorten this page\n\n(The page I have open: p_1. "This page" and "here" mean that one, even if we were talking about another.)');
    expect(chatTurn("Shorten this page", opened("p_1"), [], false).text).toBe("Shorten this page\n\n(The page I have open: p_1)");
    expect(chatTurn("Shorten it", null, [], true).text).toBe("Shorten it");
  });
});

/** A call whose input isn't JSON, which chat asks for again (decision 0149). */
describe("a call that can't be read", () => {
  const OLLAMA = `error parsing tool call: raw='{"title":"Tea","markdown":"a "quote""}', err=invalid character 'q' after object key:value pair`;
  const call_ = (args: string, index = 0) => ({ index, id: `c${index}`, function: { name: "get_page", arguments: args } });
  const run = (body: Parameters<typeof sse>[0], over: Partial<StreamRequest> = {}) => collect(endpoint(fakeFetch([sse(body)]).fetch).stream(request({ model: "local", ...over })));

  it("positive: ends the turn as garbled, whether we find it or the server says so in its stream", async () => {
    expect(await run([chunk({ tool_calls: [call_("{broken")] }, "tool_calls"), done])).toEqual([{ type: "done", stop: "garbled", usage: null, raw: "{broken" }]);
    expect(await run([chunk({ content: "I'll read it." }), [null, { error: { message: OLLAMA, type: "api_error" } }]])).toEqual([
      { type: "text", text: "I'll read it." },
      { type: "done", stop: "garbled", usage: null, raw: `\n${OLLAMA}`.slice(1) },
    ]);
  });

  it("negative: any other failure in the stream is still a failure, and so is this one where no tools were offered", async () => {
    const body = (message: string) => [[null, { error: { message } }] as const];
    expect(await failure(endpoint(fakeFetch([sse(body("model runner stopped"))]).fetch).stream(request({ model: "local" })))).toMatchObject({ code: "unavailable" });
    // A message that only quotes it isn't it.
    expect(await failure(endpoint(fakeFetch([sse(body(`out of memory after ${OLLAMA}`))]).fetch).stream(request({ model: "local" })))).toMatchObject({ code: "unavailable" });
    expect(await failure(endpoint(fakeFetch([sse(body(OLLAMA))]).fetch).stream(request({ model: "local", tools: [] })))).toMatchObject({ code: "unavailable" });
  });

  it("edge case: one that can't be read beside one that can runs neither, and no input at all is an empty one", async () => {
    expect(await run([chunk({ tool_calls: [call_('{"pageId":"p"}'), call_("{", 1)] }, "tool_calls"), done])).toEqual([{ type: "done", stop: "garbled", usage: null, raw: '{"pageId":"p"}\n{' }]);
    const events = await run([chunk({ tool_calls: [call_(" ")] }, "tool_calls"), done]);
    expect(events[0]).toMatchObject({ type: "tools", calls: [{ input: {} }] });
  });

  it("edge case: stopped by the person as it came, it is a stop", async () => {
    const stop = new AbortController();
    const { fetch } = fakeFetch([sse([chunk({ content: "Hi" }), [null, { error: { message: OLLAMA } }]])]);
    const seen: string[] = [];
    const error = await (async () => {
      for await (const e of endpoint(fetch).stream(request({ model: "local", signal: stop.signal }))) {
        seen.push(e.type);
        stop.abort();
      }
    })().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "cancelled" });
    expect(seen).toEqual(["text"]);
  });

  it("edge case: a long one that just stops was cut off at the reply limit; a short one, or a long one with a slip, is garbled", async () => {
    const said = (length: number, err: string) => [[null, { error: { message: `error parsing tool call: raw='{"markdown":"${"x".repeat(length)}', err=${err}` } }] as const];
    const stop = async (length: number, err: string) => (await run(said(length, err)).then((e) => e.at(-1))) as { stop: string };
    expect((await stop(8_000, "unexpected end of JSON input")).stop).toBe("limit");
    expect((await stop(1_500, "unexpected end of JSON input")).stop).toBe("garbled");
    expect((await stop(8_000, "invalid character 'q'")).stop).toBe("garbled");
  });
});

/** The open page, as chatTurn takes it: a page of text. */
function opened(id: string | null): OpenPage | null {
  return id === null ? null : { id, kind: "page" };
}

/** What is open is told by its kind (decision 0183). */
describe("what kind of page is open", () => {
  it("positive: a database is told as one, with what a request that names none is about", () => {
    expect(chatTurn("Add a task: call the printer", { id: "p_1", kind: "database" }).text).toBe(
      "Add a task: call the printer\n\n(The database I have open: p_1. When I ask about rows or figures, or add or change a row or task, and don't say where, try this one first. Where it has nothing of the kind, search for the one that has)",
    );
  });

  it("negative: a page of text is told as before, and so is a row, which has text too", () => {
    expect(chatTurn("Hi", { id: "p_1", kind: "page" }).text).toBe("Hi\n\n(The page I have open: p_1)");
    expect(chatTurn("Add a line here", { id: "p_2", kind: "row" }).text).toBe("Add a line here\n\n(The page I have open: p_2)");
  });

  it("edge case: in a conversation that has gone on, \"this page\" is explained after it, for every kind", () => {
    for (const open of [{ id: "p_1", kind: "page" }, { id: "p_1", kind: "database" }, { id: "p_1", kind: "row" }] as const) {
      // Right after the id: after the rest, "that one" would be the table to search for.
      expect(chatTurn("Shorten it", open, [], true).text).toContain(' I have open: p_1. "This page" and "here" mean that one, even if we were talking about another.');
    }
    // What was talked of is an exception only where something was.
    expect(chatTurn("And in Austin?", { id: "p_1", kind: "database" }, [], true).text).toBe(
      'And in Austin?\n\n(The database I have open: p_1. "This page" and "here" mean that one, even if we were talking about another. When I ask about rows or figures, or add or change a row or task, and don\'t say where or go on about another table, try the open one first. Where it has nothing of the kind, search for the one that has)',
    );
    expect(chatTurn("And in Austin?", { id: "p_1", kind: "database" }).text).not.toContain("go on about");
  });

  it("negative: a request that names another page or database is told of an open database as before; one that names a row isn't", () => {
    const open = { id: "p_1", kind: "database" } as const;
    const text = (...kinds: Array<"page" | "database" | "row">) => chatTurn("Add a task to it", open, kinds.map((kind, i) => ({ id: `p_${i + 2}`, kind, words: "X" }))).text;
    expect(text("page")).toBe('Add a task to it\n\n(The page I have open: p_1)\n(The page I call "X": p_2)');
    expect(text("database")).toContain("(The page I have open: p_1)");
    expect(text("row", "page")).toContain("(The page I have open: p_1)");
    expect(chatTurn("Add it", { id: "p_1", kind: "row" }, [{ id: "p_2", kind: "page", words: "X" }]).text).toBe('Add it\n\n(The page I have open: p_1)\n(The page I call "X": p_2)');
    expect(text("row", "row")).toContain("try this one first");
  });

  it("edge case: the stand-in finds each kind, and doesn't answer with what is said of it", async () => {
    for (const open of [{ id: "p_1", kind: "page" }, { id: "p_1", kind: "database" }, { id: "p_1", kind: "row" }] as const) {
      for (const talked of [false, true]) {
        const row = await collect(standinProvider().stream(request({ turns: [chatTurn("[[row]]", open, [], talked)] })));
        expect(row.find((e) => e.type === "tools")).toMatchObject({ calls: [{ input: { databaseId: "p_1" } }] });
        const said = await collect(standinProvider().stream(request({ turns: [chatTurn("hello", open, [], talked)] })));
        expect(said.map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("HELLO");
      }
    }
  });
});
