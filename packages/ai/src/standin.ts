import { AiError } from "./errors.ts";
import type { ModelUsage, Provider, StopReason, StreamEvent, StreamRequest } from "./types.ts";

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
  | { readonly stop: StopReason; readonly usage: readonly ModelUsage[] | null };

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
      for (const step of script(request)) {
        if ("delayMs" in step && step.delayMs !== undefined) await pause(step.delayMs, request.signal);
        if (request.signal.aborted) throw new AiError("cancelled", "cancelled");
        if ("error" in step) throw step.error;
        if ("text" in step) yield { type: "text", text: step.text };
        else if ("restart" in step) yield { type: "restart" };
        else return yield { type: "done", stop: step.stop, usage: step.usage };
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

const selectionOf = (request: StreamRequest) => /<selection>([\s\S]*)<\/selection>/.exec(request.turns.at(-1)?.text ?? "")?.[1] ?? "";

/**
 * The end-to-end suite's provider. It answers with the selection in capitals, a few characters at a time, and does
 * what a marker in the selection asks: `[[slow]]` streams slowly enough to cancel, `[[fail]]` breaks off after the
 * first chunk, `[[refuse]]` declines, `[[busy]]` is rate limited, `[[nousage]]` leaves usage out, `[[long]]` answers
 * with three paragraphs.
 */
export function standinProvider(): Provider {
  return scriptedProvider((request) => {
    const selection = selectionOf(request);
    const usage = (answer: string): ModelUsage[] => [{ model: request.model, input: Math.ceil(selection.length / 4) + 200, output: Math.ceil(answer.length / 4), cacheRead: 0, cacheWrite: 0 }];
    if (selection.includes("[[busy]]")) return [{ error: new AiError("busy", "the stand-in is rate limiting requests", 7) }];
    if (selection.includes("[[refuse]]")) return [{ stop: "refusal", usage: usage("") }];
    const answer = selection.includes("[[long]]") ? "FIRST PARAGRAPH.\n\nSECOND PARAGRAPH.\n\nTHIRD PARAGRAPH." : selection.replace(/\[\[\w+\]\]/g, "").trim().toUpperCase();
    const delayMs = selection.includes("[[slow]]") ? 400 : 20;
    const parts = chunks(answer, 4).map((text): Step => ({ text, delayMs }));
    if (selection.includes("[[fail]]")) return [parts[0] ?? { text: "" }, { error: new AiError("unavailable", "the stand-in broke off"), delayMs }];
    return [...parts, { stop: "end", usage: selection.includes("[[nousage]]") ? null : usage(answer) }];
  });
}
