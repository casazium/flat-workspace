import { AiError } from "./errors.ts";
import { ALOUD_TURN, BLANK_TURN, CLAIMED_TURN, PROMISED_TURN, WRITTEN_CALL_TURN } from "./prompts.ts";
import type { ModelUsage, Provider, StopReason, StreamEvent, StreamRequest, ToolCall } from "./types.ts";

/**
 * A provider that answers from a script, so tests and the end-to-end suite never reach a real one
 * (docs/design/m6-ai-mcp.md, "Not breaking what works"). The server uses it only where AI_STANDIN=on, which
 * production refuses.
 */
export type Step =
  | { readonly text: string; readonly delayMs?: number }
  /** A fallback taking over: what came so far is dropped. */
  | { readonly restart: true; readonly delayMs?: number }
  | { readonly error: AiError; readonly delayMs?: number }
  /** The end. With `calls`, the model called tools: a `tools` event comes first, and the stop is "tools". */
  | { readonly stop: StopReason; readonly usage: readonly ModelUsage[] | null; readonly calls?: readonly ToolCall[]; readonly raw?: string };

export type Script = (request: StreamRequest) => readonly Step[];

/** Waits, or rejects as a cancel the moment the request's signal fires. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AiError("cancelled", "cancelled"));
    const done = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new AiError("cancelled", "cancelled"));
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export function scriptedProvider(script: Script, models: readonly string[] = ["stand-in"]): Provider {
  return {
    async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
      let text = "";
      for (const step of script(request)) {
        if ("delayMs" in step && step.delayMs !== undefined) await pause(step.delayMs, request.signal);
        if (request.signal.aborted) throw new AiError("cancelled", "cancelled");
        if ("error" in step) throw step.error;
        if ("text" in step) {
          text += step.text;
          yield { type: "text", text: step.text };
        } else if ("restart" in step) {
          text = "";
          yield { type: "restart" };
        } else {
          // As the providers do: a turn cut off or declined runs none of its calls, and "tools" with none is an end.
          const calls = step.stop === "end" || step.stop === "tools" ? (step.calls ?? []) : [];
          if (calls.length > 0) yield { type: "tools", calls, turn: { role: "assistant", text, calls } };
          return yield { type: "done", stop: calls.length > 0 ? "tools" : step.stop === "tools" ? "end" : step.stop, usage: step.usage, ...(step.raw === undefined ? {} : { raw: step.raw }) };
        }
      }
      // A script that ends without a stop is a stream that broke off.
      throw new AiError("unavailable", "the stand-in stopped before the end of the answer");
    },
    async listModels(signal: AbortSignal): Promise<string[]> {
      if (signal.aborted) throw new AiError("cancelled", "cancelled");
      return [...models];
    },
  };
}

/** Splits text into chunks of up to `size` characters, never splitting a surrogate pair. */
export function chunks(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

/** The person's latest words, the last user turn, and how many rounds of calls the answer has had since. */
const lastWords = (request: StreamRequest) => {
  let rounds = 0;
  for (let i = request.turns.length - 1; i >= 0; i--) {
    const turn = request.turns[i]!;
    if (turn.role === "user") return { text: turn.text, rounds };
    if (turn.role === "tool") rounds++;
  }
  return { text: "", rounds };
};

const selectionOf = (request: StreamRequest) => /<selection>([\s\S]*)<\/selection>/.exec(lastWords(request).text)?.[1] ?? "";

/** What the last call came to, read as JSON, or null. */
function lastResult(request: StreamRequest): unknown {
  const turn = request.turns.at(-1);
  if (turn?.role !== "tool") return null;
  try {
    return JSON.parse(turn.results[0]?.content ?? "");
  } catch {
    return null;
  }
}

/**
 * Chat in the end-to-end suite. The person's message decides: `[[read]]` reads the open page and names it,
 * `[[append]]` reads it and proposes a line at its end, `[[replace]]` reads it and proposes new text for its first
 * block, `[[row]]` proposes a row in the open database, `[[loop]]` searches until the server stops it, and `[[busy]]`,
 * `[[refuse]]`, `[[slow]]` and `[[fail]]` do as they do for inline assist. `[[rename]]` proposes a new title for the
 * open page, `[[written]]` writes that call as text until told to use the tools, and `[[stubborn]]` goes on writing it.
 * `[[misnamed]]` proposes a title cut short, and the whole one once it reads what the card offers.
 * `[[before]]` proposes that title for the page an earlier answer was about, as a model may that mistakes "this page".
 * `[[table]]` proposes a database of six people, and `[[private]]` with it one in Private; `[[damaged]]` first sends its
 * table with an unclosed quote. `[[ids]]` answers with the open page's id, a proposal's and a name in bold, as some models do.
 * `[[family]]` proposes a page, Animals, with Cats and Dogs inside it and Kittens inside Cats.
 * `[[claims]]` says it renamed the open page and proposes that only once told it didn't; `[[boasts]]` goes on saying so.
 * `[[blank]]` searches and says nothing until told so; `[[mute]]` goes on saying nothing.
 * `[[aloud]]` thinks aloud before it searches, and again in place of its answer, until told so.
 * Anything else is answered in capitals.
 */
function chatScript(request: StreamRequest): Step[] {
  const said = lastWords(request);
  const { rounds } = said;
  // Told it wrote a call as text, claimed a change or said nothing: the person's message is the one before.
  const told = said.text === WRITTEN_CALL_TURN.text || said.text === CLAIMED_TURN.text || said.text === PROMISED_TURN.text || said.text === BLANK_TURN.text || said.text === ALOUD_TURN.text;
  const text = told ? (request.turns.filter((t) => t.role === "user").at(-2)?.text ?? "") : said.text;
  const open = /\(The (?:page|database) I have open: ([\w-]+)/.exec(text)?.[1] ?? null;
  const words = text.replace(/\n\n\(The (?:page|database) I have open: [^)]+\)$/, "").replace(/\[\[\w+\]\]/g, "").trim();
  const usage = (answer: string): ModelUsage[] => [{ model: request.model, input: 300 + Math.ceil(text.length / 4) + rounds * 200, output: Math.ceil(answer.length / 4) + 20, cacheRead: 0, cacheWrite: 0 }];
  const call = (name: string, input: unknown): Step => ({ stop: "tools", usage: usage(""), calls: [{ id: `call_${rounds}_${name}`, name, input }] });
  const say = (answer: string, delayMs = 20): Step[] => [...chunks(answer, 4).map((t): Step => ({ text: t, delayMs })), { stop: "end", usage: usage(answer) }];
  if (text.includes("[[busy]]")) return [{ error: new AiError("busy", "the stand-in is rate limiting requests", 7) }];
  if (text.includes("[[refuse]]")) return [{ stop: "refusal", usage: usage("") }];
  if (text.includes("[[fail]]")) return [{ text: "Half" }, { error: new AiError("unavailable", "the stand-in broke off"), delayMs: 20 }];
  if (text.includes("[[loop]]")) return [call("search", { query: "stand-in" })];
  const page = lastResult(request) as { page?: { id?: string; title?: string }; blocks?: Array<{ id: string | null; hash: string }> } | null;
  const reads = ["[[read]]", "[[append]]", "[[replace]]"].some((m) => text.includes(m));
  if (reads && open !== null && rounds === 0) return [call("get_page", { pageId: open })];
  if (text.includes("[[read]]") && rounds === 1) return say(`I read [${page?.page?.title || "the page"}](fw-page:${open}).`);
  if (text.includes("[[append]]") && rounds === 1) return [call("append_to_page", { pageId: open, markdown: "Added by the stand-in." })];
  const first = page?.blocks?.[0];
  if (text.includes("[[replace]]") && rounds === 1 && first?.id) return [call("update_page", { pageId: open, from: first.id, to: first.id, hashes: [first.hash], markdown: "Replaced by the stand-in." })];
  if (text.includes("[[row]]") && open !== null && rounds === 0) return [call("create_row", { databaseId: open, title: "Row from the stand-in" })];
  // A page, then two inside it by the id its card came back with, and one inside the first of those.
  if (text.includes("[[family]]") && rounds < 3) {
    const { proposed } = (lastResult(request) as { proposed?: string } | null) ?? {};
    const pages = [["Animals"], ["Cats", "Dogs"], ["Kittens"]][rounds]!;
    return [{ stop: "tools", usage: usage(""), calls: pages.map((title) => ({ id: `call_${rounds}_${title}`, name: "create_page", input: { title, markdown: `All about ${title.toLowerCase()}, written by the stand-in.\n\nA second paragraph.`, ...(rounds === 0 ? (text.includes("[[private]]") ? { private: true } : {}) : { parentId: proposed }) } })) }];
  }
  const damaged = text.includes("[[damaged]]");
  if ((text.includes("[[table]]") && rounds === 0) || (damaged && rounds <= 1)) {
    const people = ["Name,City,Joined,Active", "Ada,Oslo,2026-01-05,yes", 'Bo,"Bergen, Vest",2026-02-01,no', "Cy,Oslo,2026-03-09,yes", "Di,Bergen,2026-04-12,yes", "Ed,Oslo,2026-05-20,no", "Flo,Bergen,2026-06-30,yes"];
    const csv = people.join("\n");
    return [call("create_database", { title: "People from the stand-in", csv: damaged && rounds === 0 ? csv.replace("Cy", '"Cy') : csv, ...(text.includes("[[private]]") ? { private: true } : {}) })];
  }
  const rename = { pageId: open, title: "Named by the stand-in" };
  if (text.includes("[[stubborn]]") || (text.includes("[[written]]") && !told)) return [{ text: `I'll rename it. ${JSON.stringify({ name: "rename_page", parameters: rename })}` }, { stop: "written", usage: usage("") }];
  if (text.includes("[[boasts]]") || (text.includes("[[claims]]") && !told)) return say("I renamed the page.");
  if ((text.includes("[[rename]]") || text.includes("[[written]]") || text.includes("[[claims]]")) && rounds === 0) return [call("rename_page", rename)];
  if (text.includes("[[before]]") && rounds === 0) {
    const earlier = request.turns.flatMap((t) => (t.role === "assistant" ? (t.calls ?? []) : [])).map((c) => (c.input as { pageId?: string }).pageId);
    return [call("rename_page", { ...rename, pageId: earlier.find((id) => id !== undefined && id !== open) ?? open })];
  }
  if (text.includes("[[misnamed]]")) {
    const card = (lastResult(request) as { card?: { to?: string } } | null)?.card;
    if (rounds === 0) return [call("rename_page", { ...rename, title: "Named" })];
    if (rounds === 1 && card?.to === "Named") return [call("rename_page", rename)];
  }
  if (text.includes("[[ids]]")) return say(`I proposed **"LLMs"** under the page you have open (${open}).\nReview the proposal (pr_d9f2790a-91cc-4390-b277-8da9e67549f8) and apply it.`);
  if (text.includes("[[mute]]") || (text.includes("[[blank]]") && !told)) return rounds === 0 && !told ? [call("search", { query: "stand-in" })] : [{ stop: "end", usage: usage("") }];
  if (text.includes("[[blank]]")) return say("I found nothing about that.");
  if (text.includes("[[aloud]]")) {
    if (told) return say("Refunds take 14 days.");
    const thought = "We need to look for refunds. Use list_pages, or search again.";
    return rounds === 0 ? [{ text: thought }, call("search", { query: "refund" })] : say(thought);
  }
  // `[[slow]]` with it: words go on coming over the card, line after line.
  if (rounds > 0) return text.includes("[[slow]]") ? say("I proposed a change: apply it if it looks right. ".repeat(6).trim(), 100) : say("I proposed a change: apply it if it looks right.");
  return say(words.toUpperCase(), text.includes("[[slow]]") ? 400 : 20);
}

/**
 * The end-to-end suite's provider. It answers with the selection in capitals, a few characters at a time, and does
 * what a marker in the selection asks: `[[slow]]` streams slowly enough to cancel, `[[fail]]` breaks off after the
 * first chunk, `[[refuse]]` declines, `[[busy]]` is rate limited, `[[nousage]]` leaves usage out, `[[long]]` answers
 * with three paragraphs.
 */
export function standinProvider(): Provider {
  return scriptedProvider((request) => {
    if ((request.tools?.length ?? 0) > 0) return chatScript(request);
    const selection = selectionOf(request);
    const usage = (answer: string): ModelUsage[] => [{ model: request.model, input: Math.ceil(selection.length / 4) + 200, output: Math.ceil(answer.length / 4), cacheRead: 0, cacheWrite: 0 }];
    if (selection.includes("[[busy]]")) return [{ error: new AiError("busy", "the stand-in is rate limiting requests", 7) }];
    if (selection.includes("[[refuse]]")) return [{ stop: "refusal", usage: usage("") }];
    const answer = selection.includes("[[long]]") ? "FIRST PARAGRAPH.\n\nSECOND PARAGRAPH.\n\nTHIRD PARAGRAPH." : selection.replace(/\[\[\w+\]\]/g, "").trim().toUpperCase();
    const delayMs = selection.includes("[[slow]]") ? 400 : 20;
    const parts = chunks(answer, 4).map((text): Step => ({ text, delayMs }));
    if (selection.includes("[[fail]]")) return [parts[0] ?? { text: "" }, { error: new AiError("unavailable", "the stand-in broke off"), delayMs }];
    return [...parts, { stop: "end", usage: selection.includes("[[nousage]]") ? null : usage(answer) }];
  }, ["stand-in", "stand-in-2"]);
}
