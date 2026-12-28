import type { ToolCall } from "./types.ts";

/**
 * What earlier answers in a chat proposed, given back to the model as the calls it made (decision 0138). With only its
 * words given back, a model reads that an answer to "rename this" is a sentence, and the next time writes the sentence
 * and calls nothing.
 */
export const EARLIER_TOOLS = ["edit_page", "create_page", "create_database", "rename_page", "create_row", "update_row"] as const;
/** What became of a proposal, as the person's tab knows it. */
export const EARLIER_STATES = ["open", "applying", "applied", "discarded", "changed", "failed"] as const;
export type EarlierState = (typeof EARLIER_STATES)[number];
export type EarlierProposal = { tool: (typeof EARLIER_TOOLS)[number]; input: Record<string, unknown>; state: EarlierState } & {
  /** The input was too long to give back whole. */
  cut?: boolean;
  /** The page or row it made or changed, once applied. */
  made?: string;
};

/** At most this many proposals go back, the latest: enough to show what a change looks like. */
export const MAX_EARLIER = 20;
/** The most of any one text, and of any list, given back; and of a whole proposal, as JSON. */
export const EARLIER_TEXT = 1_000;
export const EARLIER_ITEMS = 20;
export const EARLIER_CHARS = 6_000;
const DEPTH = 6;

const RESULT: Record<EarlierState, string> = {
  open: "Shown to the person as a card. They haven't applied or discarded it yet, so nothing has changed.",
  applying: "Shown to the person as a card. They are applying it now.",
  applied: "Shown to the person as a card, and they applied it: the change was made.",
  discarded: "Shown to the person as a card, and they discarded it: nothing was changed.",
  changed: "Shown to the person as a card. It couldn't be applied, because the page had changed since: nothing was changed.",
  failed: "Shown to the person as a card. Applying it failed, and it may or may not have been made: read the page to see.",
};

/** The same for a database, which has no page to have changed. */
const TABLE_RESULT: Partial<Record<EarlierState, string>> = {
  changed: "Shown to the person as a card. It couldn't be made as the card showed it: nothing was made.",
  failed: "Shown to the person as a card. Applying it failed, and it may or may not have been made: list the pages to see.",
};

/** Added to what became of a proposal that isn't given back whole, so its shortened text isn't taken for all of it. */
const CUT = " (Its input is shortened here: the card had all of it. Don't copy it from here.)";
/** Of a page meant to go inside another that was only proposed then. */
const INSIDE = " It was to go inside another page proposed in the same answer.";
/** Names a JSON parser guarding against prototype pollution refuses: one in a model's input would stop the whole request. */
const UNSAFE = new Set(["__proto__", "constructor"]);

type Short = { cut: boolean };

/** The value with long texts and lists cut, and anything nested too deep left out. Shortening twice changes nothing more. */
function shortened(value: unknown, seen: Short, depth = 0): unknown {
  if (typeof value === "string") {
    if (value.length <= EARLIER_TEXT) return value;
    seen.cut = true;
    return `${value.slice(0, EARLIER_TEXT - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
  }
  if (typeof value !== "object" || value === null) return value;
  if (depth >= DEPTH) {
    seen.cut = true;
    return null;
  }
  const items = Array.isArray(value) ? value : Object.entries(value).filter(([k]) => !UNSAFE.has(k));
  if (items.length > EARLIER_ITEMS) seen.cut = true;
  const kept = items.slice(0, EARLIER_ITEMS);
  if (Array.isArray(value)) return kept.map((v) => shortened(v, seen, depth + 1));
  return Object.fromEntries(kept.map(([k, v]: [string, unknown]) => [k, shortened(v, seen, depth + 1)]));
}

/** A proposal's input short enough to give back, or null when it still isn't: that one is left out. */
export function shortInput(input: Record<string, unknown>): { input: Record<string, unknown>; cut: boolean } | null {
  const seen: Short = { cut: false };
  const short = shortened(input, seen) as Record<string, unknown>;
  return JSON.stringify(short).length > EARLIER_CHARS ? null : { input: short, cut: seen.cut };
}

/** The call the model made for a proposal, from the input Apply takes, and what it came to. Null for one it can't have made. */
export function earlierCall({ tool, input, state, made: madeId, cut = false }: EarlierProposal, id: string): { call: ToolCall; result: string } | null {
  const whole = shortInput(input);
  if (whole === null) return null;
  const short = whole.input;
  const made = (name: string, from: Record<string, unknown>) => ({ call: { id, name, input: from }, result: `${(tool === "create_database" ? TABLE_RESULT[state] : undefined) ?? RESULT[state]}${state === "applied" && madeId !== undefined && (tool === "create_page" || tool === "create_database" || tool === "create_row") ? ` Its id: ${madeId}.` : ""}${cut || whole.cut ? CUT : ""}` });
  if (tool === "rename_page") return made(tool, { pageId: short["pageId"], title: short["title"] });
  if (tool === "create_page" || tool === "create_database") {
    // Where the person moved it from, and the hash of a table, are the card's to know: the tool takes no such field.
    const { from: _from, hash: _hash, under, ...asked } = short;
    const it = made(tool, asked);
    // Its card's id means nothing in a later answer, where the page is known by its own once it is made.
    return under === undefined ? it : { ...it, result: `${it.result}${INSIDE}` };
  }
  if (tool !== "edit_page") return made(tool, short);
  const { pageId, place, markdown } = short;
  if (place === "end") return made("append_to_page", { pageId, markdown });
  if (typeof place !== "object" || place === null) return null;
  const { after, from, to, hashes } = place as Record<string, unknown>;
  if (after !== undefined) return made("append_to_page", { pageId, markdown, after, hash: Array.isArray(hashes) ? hashes[0] : undefined });
  return from === undefined ? null : made("update_page", { pageId, from, to, hashes, markdown });
}
