import type { UserTurn } from "./types.ts";

/**
 * The new pages a person names in their message (decision 0176): "add three child pages: Cats, Dogs, and Birds", in a
 * line or as a list under it. Read by patterns, in English. It is only used to ask a model once whether it left any
 * out, so a wrong guess costs another try and never changes what is proposed.
 */

/** At most this much of a message is read, and this many names are taken from it. */
const MOST_READ = 4_000;
const MOST_NAMES = 20;
const MOST_LETTERS = 80;

const MAKES = /\b(?:add|create|make|write|propose|put|set up|build|generate|draft|start|new)\b/i;
/** Pages that are there already, or that something is to be made of. */
const OTHERS = /\b(?:of|from|about|to|between|across|using|these|those|existing|my|our|your|linked|open)(?: (?:the|these|those|my|our|following|two|three|\d+))* ?(?:[\w-]+ )?$/i;
const PAGES = /\b(?:sub-?|child )?pages\b([^:.!?\n]{0,40}):/gi;

const bare = (name: string): string =>
  name
    .replace(/\([^()]*\)/g, " ")
    .replace(/["“”*_`]/g, "")
    .replace(/^\s*(?:and|&|one (?:for|on|about|called)|a page (?:for|on|about|called))\s+/i, "")
    .replace(/[\s.;,]+$/, "")
    .trim();

export function pagesAsked(message: string): string[] {
  const text = message.slice(0, MOST_READ);
  const names: string[] = [];
  for (const found of text.matchAll(PAGES)) {
    const before = text.slice(0, found.index).split(/[.!?:\n]/).at(-1)!;
    if (!MAKES.test(before) || OTHERS.test(before)) continue;
    const after = text.slice(found.index + found[0].length);
    const line = /^[^\n]*/.exec(after)![0];
    if (line.trim() !== "") {
      // To the end of the sentence, not at a point inside a name: "Node.js".
      const list = line.split(/[.!?](?:\s|$)/)[0]!;
      names.push(...list.split(/[,;]|\s+and\s+/i));
      continue;
    }
    for (const item of after.replace(/^\s*\n/, "").split("\n")) {
      const named = /^\s*(?:[-*•]|\d{1,2}[.)])\s+(.*)$/.exec(item)?.[1];
      if (named === undefined) break;
      // What the page is about may follow its name.
      names.push(named.split(/\s[-–—]\s|:\s/)[0]!);
    }
  }
  const kept = names.map(bare).filter((n) => n !== "" && n.length <= MOST_LETTERS);
  return [...new Map(kept.map((n) => [key(n), n])).values()].slice(0, MOST_NAMES);
}

/** A name's letters and digits: a model changes its spaces and marks. */
const key = (name: string): string => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Those of the named pages that no title is for: one that holds the other is for it. */
export function withoutPage(names: readonly string[], titles: readonly string[]): string[] {
  const made = titles.map(key).filter((t) => t !== "");
  return names.filter((name) => key(name) !== "" && !made.some((t) => t.includes(key(name)) || key(name).includes(t)));
}

/** What the model is told, once in an answer, when it ended with pages left out. The person never sees it. */
export const missingTurn = (names: readonly string[]): UserTurn => ({
  role: "user",
  text: `(From the app, not the person: your answer isn't finished. The person named these pages, and there is no card for them yet: ${names.map((n) => JSON.stringify(n)).join(", ")}. Propose each one now with create_page, its whole text written out and in the place they asked for. Don't propose again what has a card. If one of these is there already, or isn't a new page they asked for, leave it out. Then say in a sentence or two what you proposed. Write nothing about this note.)`,
});
