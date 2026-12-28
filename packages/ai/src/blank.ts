import type { ToolSpec } from "./types.ts";

/** The longest answer read for a tool's input: a search or a page's id is short. */
const MOST = 1_000;

/**
 * Whether an answer says nothing (decision 0175): it has no words, or is only the input of one of the tools offered,
 * `{"query":"Refund"}`, as a small model writes that lost its way. Not where the person speaks of JSON: that may be
 * what they asked for.
 */
export function saysNothing(words: string, tools: readonly ToolSpec[], asks: string): boolean {
  const text = words.trim();
  if (text === "") return true;
  if (text.length > MOST || !text.startsWith("{") || !text.endsWith("}") || /json|[{}]/i.test(asks)) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  const names = Object.keys(value as object);
  return names.length === 0 || tools.some(({ schema }) => names.every((name) => Object.hasOwn((schema["properties"] as object | undefined) ?? {}, name)));
}
