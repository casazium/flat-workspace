import { describe, expect, it } from "vitest";
import { AiError } from "./errors.ts";
import { thinksAloud } from "./aloud.ts";
import { ALOUD_TURN, BLANK_TURN, CLAIMED_TURN, chatTurn, inlineTurn, type OpenPage, SYSTEM_PROMPT, WRITTEN_CALL_TURN } from "./prompts.ts";
import { chunks, scriptedProvider, standinProvider } from "./standin.ts";
import type { StreamEvent, StreamRequest } from "./types.ts";

const request = (selection: string, signal = new AbortController().signal): StreamRequest => ({
  model: "claude-opus-5-5",
  system: SYSTEM_PROMPT,
  turns: [inlineTurn({ action: "improve", selection, title: "T", before: "", after: "" })],
  maxTokens: 4000,
  effort: "low",
  signal,
});

async function run(stream: AsyncIterable<StreamEvent>): Promise<{ events: StreamEvent[]; error: AiError | null }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    if (!(error instanceof AiError)) throw error;
    return { events, error };
  }
  return { events, error: null };
}

const text = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");

describe("positive", () => {
  it("answers with the selection in capitals, in chunks, with usage", async () => {
    const { events, error } = await run(standinProvider().stream(request("hello world")));
    expect(error).toBeNull();
    expect(text(events)).toBe("HELLO WORLD");
    expect(events.filter((e) => e.type === "text").length).toBeGreaterThan(1);
    expect(events.at(-1)).toMatchObject({ type: "done", stop: "end", usage: [{ model: "claude-opus-5-5" }] });
  });

  it("chat's markers for a new title: proposed, written as text until told, or written every time", async () => {
    const chat = (words: string, ...after: StreamRequest["turns"]) =>
      run(standinProvider().stream({ ...request("x"), tools: [{ name: "rename_page", description: "x", schema: {} }], turns: [chatTurn("Earlier", null), { role: "assistant", text: "EARLIER" }, chatTurn(words, opened("p_1")), ...after] }));
    const proposed = { type: "tools", calls: [{ id: "call_0_rename_page", name: "rename_page", input: { pageId: "p_1", title: "Named by the stand-in" } }], turn: expect.anything() };
    const last = (r: { events: StreamEvent[] }) => r.events.at(-1);
    expect((await chat("[[rename]]")).events[0]).toEqual(proposed);
    expect(last(await chat("[[written]]"))).toMatchObject({ type: "done", stop: "written" });
    const told = [{ role: "assistant", text: "x" }, WRITTEN_CALL_TURN] as const;
    expect((await chat("[[written]]", ...told)).events[0]).toEqual(proposed);
    // The same for a change it claims and didn't propose.
    const caught = [{ role: "assistant", text: "x" }, CLAIMED_TURN] as const;
    for (const said of [await chat("[[claims]]"), await chat("[[boasts]]"), await chat("[[boasts]]", ...caught)]) expect(said.events.map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("I renamed the page.");
    expect((await chat("[[claims]]", ...caught)).events[0]).toEqual(proposed);
    // And for an answer that says nothing.
    const silent = [{ role: "assistant", text: "x" }, BLANK_TURN] as const;
    const looked = { role: "tool", results: [{ callId: "c", content: "{}", error: false }] } as const;
    for (const marker of ["[[blank]]", "[[mute]]"]) {
      expect((await chat(marker)).events[0]).toMatchObject({ type: "tools", calls: [{ name: "search" }] });
      expect((await chat(marker, looked)).events.map((e) => e.type)).toEqual(["done"]);
    }
    expect((await chat("[[blank]]", looked, ...silent)).events.map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("I found nothing about that.");
    expect((await chat("[[mute]]", looked, ...silent)).events.map((e) => e.type)).toEqual(["done"]);
    expect(last(await chat("[[stubborn]]", ...told))).toMatchObject({ type: "done", stop: "written" });
  });

  it("chat's marker to go slowly gives several lines after a proposal, and one without it", async () => {
    const after = (marker: string) => run(standinProvider().stream({ ...request("x"), tools: [{ name: "rename_page", description: "x", schema: {} }], turns: [chatTurn(marker, opened("p_1")), { role: "tool", results: [{ callId: "c", content: "{}", error: false }] }] }));
    const words = async (marker: string) => (await after(marker)).events.map((e) => (e.type === "text" ? e.text : "")).join("");
    const [once, often] = await Promise.all([words("[[rename]]"), words("[[rename]] [[slow]]")]);
    expect(often).toBe(Array.from({ length: 6 }, () => once).join(" "));
  }, 20_000);

  it("chat's marker for a title cut short: the whole one follows only once the card's title is read", async () => {
    const chat = (...after: StreamRequest["turns"]) => run(standinProvider().stream({ ...request("x"), tools: [{ name: "rename_page", description: "x", schema: {} }], turns: [chatTurn("[[misnamed]]", opened("p_1")), ...after] }));
    const result = (content: string) => ({ role: "tool" as const, results: [{ callId: "c", content, error: false }] });
    const titled = (title: string) => ({ type: "tools", calls: [{ name: "rename_page", input: { pageId: "p_1", title } }] });
    expect((await chat()).events[0]).toMatchObject(titled("Named"));
    expect((await chat(result(JSON.stringify({ card: { to: "Named" } })))).events[0]).toMatchObject(titled("Named by the stand-in"));
    for (const other of ["{}", "not JSON", JSON.stringify({ card: { to: "Else" } })]) expect((await chat(result(other))).events[0]).toMatchObject({ type: "text" });
    expect((await chat(result("{}"), result(JSON.stringify({ card: { to: "Named" } })))).events[0]).toMatchObject({ type: "text" });
  });

  it("a script runs as written", async () => {
    const provider = scriptedProvider(() => [{ text: "a" }, { restart: true }, { text: "b" }, { stop: "limit", usage: null }], ["m1", "m2"]);
    expect(await run(provider.stream(request("x")))).toEqual({ events: [{ type: "text", text: "a" }, { type: "restart" }, { type: "text", text: "b" }, { type: "done", stop: "limit", usage: null }], error: null });
    expect(await provider.listModels(new AbortController().signal)).toEqual(["m1", "m2"]);
  });

  it("long answers come in paragraphs", async () => {
    expect(text((await run(standinProvider().stream(request("[[long]]")))).events)).toBe("FIRST PARAGRAPH.\n\nSECOND PARAGRAPH.\n\nTHIRD PARAGRAPH.");
  });
});

describe("negative", () => {
  it("markers fail the way they say", async () => {
    const busy = await run(standinProvider().stream(request("[[busy]]")));
    expect([busy.error?.code, busy.error?.retryAfterS]).toEqual(["busy", 7]);
    const fail = await run(standinProvider().stream(request("abcdefgh [[fail]]")));
    expect(fail.error?.code).toBe("unavailable");
    expect(text(fail.events)).toBe("ABCD");
    const refuse = await run(standinProvider().stream(request("[[refuse]]")));
    expect(refuse.events).toEqual([{ type: "done", stop: "refusal", usage: [expect.objectContaining({ output: 0 })] }]);
  });

  it("a script that ends without a stop broke off", async () => {
    expect((await run(scriptedProvider(() => [{ text: "a" }]).stream(request("x")))).error?.code).toBe("unavailable");
  });

  it("a cancelled signal stops listing models", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(standinProvider().listModels(aborted.signal)).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("edge cases", () => {
  it("a cancel during a slow answer stops it at once", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);
    const { events, error } = await run(standinProvider().stream(request("slow [[slow]] answer here", controller.signal)));
    expect(error?.code).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(400);
    expect(events.some((e) => e.type === "done")).toBe(false);
  });

  it("a signal already aborted stops before the first chunk", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await run(scriptedProvider(() => [{ text: "a" }, { stop: "end", usage: null }]).stream(request("x", controller.signal)))).toEqual({ events: [], error: expect.objectContaining({ code: "cancelled" }) });
  });

  it("a signal aborted between steps stops before the next", async () => {
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    let error: unknown;
    try {
      for await (const event of scriptedProvider(() => [{ text: "a" }, { text: "b" }, { stop: "end", usage: null }]).stream(request("x", controller.signal))) {
        events.push(event);
        controller.abort();
      }
    } catch (e) {
      error = e;
    }
    expect(events).toEqual([{ type: "text", text: "a" }]);
    expect(error).toMatchObject({ code: "cancelled" });
  });

  it("usage can be left out", async () => {
    expect((await run(standinProvider().stream(request("x [[nousage]]")))).events.at(-1)).toEqual({ type: "done", stop: "end", usage: null });
  });

  it("chunks never split a character made of two code units", () => {
    expect(chunks("😀😀😀", 2)).toEqual(["😀😀", "😀"]);
    expect(chunks("", 4)).toEqual([]);
  });

  it("a failure on an empty answer still fails", async () => {
    expect((await run(standinProvider().stream(request("[[fail]]")))).error?.code).toBe("unavailable");
  });
});

describe("edge cases: the page of an earlier answer", () => {
  it("proposes a title for it with another page open, and for the open one where no answer was about another", async () => {
    const earlier: StreamRequest["turns"] = [
      { role: "user", text: "x" },
      { role: "assistant", text: "", calls: [{ id: "c", name: "rename_page", input: { pageId: "p_1", title: "T" } }] },
      { role: "tool", results: [{ callId: "c", content: "{}", error: false }] },
      { role: "assistant", text: "Proposed." },
    ];
    const target = async (open: string, before: StreamRequest["turns"]) => (await run(standinProvider().stream({ ...request("x"), tools: [{ name: "rename_page", description: "x", schema: {} }], turns: [...before, chatTurn("[[before]]", opened(open))] }))).events[0];
    expect(await target("p_2", earlier)).toMatchObject({ calls: [{ name: "rename_page", input: { pageId: "p_1" } }] });
    expect(await target("p_1", earlier)).toMatchObject({ calls: [{ input: { pageId: "p_1" } }] });
    expect(await target("p_2", [])).toMatchObject({ calls: [{ input: { pageId: "p_2" } }] });
  });
});

describe("edge cases: the open page, in a conversation that has gone on", () => {
  it("is still found, and what is said of it isn't answered in capitals", async () => {
    const at = async (words: string, talked: boolean) => (await run(standinProvider().stream({ ...request("x"), tools: [{ name: "rename_page", description: "x", schema: {} }], turns: [chatTurn(words, opened("p_1"), [], talked)] }))).events;
    for (const talked of [false, true]) {
      expect((await at("[[rename]]", talked))[0]).toMatchObject({ calls: [{ input: { pageId: "p_1" } }] });
      expect((await at("hello", talked)).map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("HELLO");
    }
  });
});

describe("positive: ids in an answer", () => {
  it("names the open page and a proposal by id, for the panel to clean", async () => {
    const { events } = await run(standinProvider().stream({ ...request("x"), tools: [{ name: "get_page", description: "x", schema: {} }], turns: [chatTurn("[[ids]]", opened("p_1"))] }));
    expect(events.map((e) => (e.type === "text" ? e.text : "")).join("")).toMatch(/^I proposed \*\*"LLMs"\*\* under the page you have open \(p_1\)\.\nReview the proposal \(pr_[0-9a-f-]{36}\) and apply it\.$/);
  });
});

describe("positive: a new database", () => {
  const chat = (words: string, rounds = 0) =>
    run(standinProvider().stream({ ...request("x"), tools: [{ name: "create_database", description: "x", schema: {} }], turns: [chatTurn(words, null), ...Array.from({ length: rounds }, () => ({ role: "tool" as const, results: [{ callId: "c", content: "{}", error: false }] }))] }));
  const made = async (words: string, rounds = 0) => {
    const [event] = (await chat(words, rounds)).events;
    return event?.type === "tools" ? (event.calls[0]!.input as { csv: string; private?: boolean }) : null;
  };

  it("proposes six people once, in Private when asked, and with an unclosed quote first when damaged", async () => {
    const whole = await made("[[table]]");
    expect(whole!.csv.split("\n")).toHaveLength(7);
    expect(whole).not.toHaveProperty("private");
    expect(await made("[[table]]", 1)).toBeNull();
    expect(await made("[[table]] [[private]]")).toMatchObject({ csv: whole!.csv, private: true });
    expect((await made("[[damaged]]"))!.csv.replace('"Cy', "Cy")).toBe(whole!.csv);
    expect((await made("[[damaged]]"))!.csv).not.toBe(whole!.csv);
    expect((await made("[[damaged]]", 1))!.csv).toBe(whole!.csv);
    expect(await made("[[damaged]]", 2)).toBeNull();
  });
});

describe("positive: a page and those inside it", () => {
  const calls = async (words: string, rounds: number) => {
    const turns = [chatTurn(words, null), ...Array.from({ length: rounds }, (_, i) => ({ role: "tool" as const, results: [{ callId: "c", content: JSON.stringify({ proposed: `pr_${i}` }), error: false }] }))];
    const [event] = (await run(standinProvider().stream({ ...request("x"), tools: [{ name: "create_page", description: "x", schema: {} }], turns }))).events;
    return event?.type === "tools" ? event.calls.map((c) => c.input as { title: string; parentId?: string; private?: boolean }) : null;
  };
  it("proposes them outer first, each under the card the last call came back with, and then stops", async () => {
    const rounds = await Promise.all([0, 1, 2, 3].map((n) => calls("[[family]]", n)));
    expect(rounds.map((r) => r?.map((c) => [c.title, c.parentId]) ?? null)).toEqual([[["Animals", undefined]], [["Cats", "pr_0"], ["Dogs", "pr_0"]], [["Kittens", "pr_1"]], null]);
    expect(rounds[0]![0]).not.toHaveProperty("private");
    expect((await calls("[[family]] [[private]]", 0))![0]).toMatchObject({ private: true });
  });
});

/** The open page, as chatTurn takes it: a page of text. */
function opened(id: string | null): OpenPage | null {
  return id === null ? null : { id, kind: "page" };
}

describe("the marker for a model that thinks aloud", () => {
  const TOOLS = [{ name: "list_pages", description: "x", schema: {} }];
  const words = async (...after: StreamRequest["turns"]) => {
    const { events } = await run(standinProvider().stream({ ...request("x"), tools: TOOLS, turns: [chatTurn("[[aloud]]", null), ...after] }));
    return { text: events.map((e) => (e.type === "text" ? e.text : "")).join(""), calls: events.filter((e) => e.type === "tools").length };
  };
  const looked = { role: "tool", results: [{ callId: "c", content: "{}", error: false }] } as const;

  it("thinks before its call and in place of an answer, which it gives once told", async () => {
    const [first, second, last] = await Promise.all([words(), words(looked), words(looked, { role: "assistant", text: "x" }, ALOUD_TURN)]);
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(0);
    for (const { text } of [first, second]) expect(thinksAloud(text, TOOLS, "[[aloud]]")).toBe(true);
    expect(last).toEqual({ text: "Refunds take 14 days.", calls: 0 });
  });
});
