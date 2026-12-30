import type { UserTurn } from "./types.ts";

/**
 * The new pages a person names in their message (decision 0176): "add three child pages: Cats, Dogs, and Birds", in a
 * line or as a list under it; or "pages for cats, dogs and birds". Read by patterns, in English, and only where the list
 * comes right after "pages". It is
 * only used to ask a model once whether it left any out, so a wrong guess costs another try.
 */

/** At most this much of a message is read, and this many names are taken from it. */
const MOST_READ = 4_000;
const MOST_NAMES = 20;
const MOST_LETTERS = 80;

const MAKES = /\b(?:add|create|make|write|propose|put|set up|build|generate|draft|start|need|want)\b/i;
const NOT = /\b(?:not|never|without|no)\b|n['’]t\b/i;
/** Pages that something is to be made of, or done with. */
const OTHERS = /\b(?:of|from|about|to|for|on|in|between|across|using|over|both|existing)(?: (?:the|these|those|my|our|following|new|two|three|\d+))* ?(?:[\w-]+ )?$/i;
const PAGES = /\b(?:sub-?|child )?pages(?: (?:inside|in|under|within|below|beneath)(?: (?:it|that|this|them|there|(?:that|the|this) page))?)?(?: (?:called|named|titled))?[ \t]*:/gi;
/** The same without a colon: two or more, of a few words each, or it is a sentence about pages. */
const PAGES_FOR = /\b(?:sub-?|child )?pages (?:for|about|on|covering) (?=[^\n.!?:;]{0,300}(?:,| and ))/gi;
const MOST_WORDS = 4;
/** Such pages are to be made where a word for making comes right before, or another thing to make: "a home page and pages for". */
const RIGHT_BEFORE = /(?:^|[,:]\s*|\b(?:add|create|make|write|propose|set up|build|generate|draft|need|want|and|with|me)\s+)(?:(?:some|new|separate|short|child|more|two|three|four|five|\d+)\s+)*$/i;
/** What ends a list without being in it. */
const AND_SO_ON = /^(?:etc|so on|more|others|the like)$/i;
/** Something written, that the pages are parts of, or that lists them. */
const WRITTEN = /\b(?:essay|article|story|report|summary|letter|lists?|table)\b/i;
/** Where a list in a line ends and the sentence goes on: "Cats, Dogs, and write two paragraphs on each". */
const GOES_ON = /^(?:write|link|give|put|add|make|then|each|with|include|keep|use|explain|describe|all|please|using|in (?:that|this)|about \d+)\b|\beach\b/i;

const bare = (name: string): string => name.replace(/["“”*_`]/g, "").replace(/[\s.;,]+$/, "").trim();

export function pagesAsked(message: string): string[] {
  const text = message.slice(0, MOST_READ).replaceAll("\r\n", "\n");
  const names: string[] = [];
  for (const found of text.matchAll(PAGES)) {
    const before = text.slice(0, found.index).split(/[.!?:\n]/).at(-1)!;
    if (!MAKES.test(before) || NOT.test(before) || OTHERS.test(before) || WRITTEN.test(before)) continue;
    const after = text.slice(found.index + found[0].length);
    const line = /^[^\n]*/.exec(after)![0].replace(/\([^()]*\)/g, " ");
    if (line.trim() !== "") {
      // To the end of the sentence, not at a point inside a name: "Node.js".
      for (const part of line.split(/[.!?](?:\s|$)/)[0]!.split(/[,;]|\s+and\s+/i)) {
        const name = bare(part).replace(/^and\s+/i, "");
        if (GOES_ON.test(name)) break;
        names.push(name);
      }
      continue;
    }
    let indent: string | null = null;
    for (const item of after.split("\n")) {
      if (item.trim() === "") continue;
      const [, space, named] = /^(\s*)(?:[-*•]|\d{1,2}[.)])\s+(.*)$/.exec(item) ?? [];
      if (named === undefined) break;
      indent ??= space!;
      // What a page is about may follow its name, or stand in a list of its own under it.
      if (space === indent) names.push(bare(headOf(named)));
    }
  }
  for (const found of text.matchAll(PAGES_FOR)) {
    // "Set up a wiki: a home page and pages for …" asks before its colon.
    const before = text.slice(0, found.index).split(/[.!?\n]/).at(-1)!;
    if (!MAKES.test(before) || NOT.test(before) || WRITTEN.test(before) || !RIGHT_BEFORE.test(before)) continue;
    const line = /^[^\n]*/.exec(text.slice(found.index + found[0].length))![0].split(/[.!?:;](?:\s|$)/)[0]!;
    // "Dogs with a short intro" is a page for dogs.
    const parts = line.split(/,|\s+and\s+/i).map((part) => bare(part).replace(/^and\s+/i, "").replace(/\swith\s.*$/i, ""));
    const ends = parts.findIndex((name) => GOES_ON.test(name));
    const said = parts.slice(0, ends === -1 ? undefined : ends).filter((name) => name !== "" && !AND_SO_ON.test(name));
    if (said.length < 2 || said.some((name) => name.split(/\s+/).length > MOST_WORDS)) continue;
    names.push(...said);
  }
  const kept = names.filter((n) => n !== "" && n.length <= MOST_LETTERS);
  return [...new Map(kept.map((n) => [key(n), n])).values()].slice(0, MOST_NAMES);
}

/** A title without what explains it: "Cats: an overview", "Cats (short)". */
const headOf = (title: string): string => title.split(/\s[-–—]\s|:\s|\s\(/)[0]!;
/** A name's letters and digits: a model changes its spaces, marks and accents. */
const key = (name: string): string => name.normalize("NFKD").toLowerCase().replaceAll("&", "and").replace(/[^\p{L}\p{N}+#]+/gu, "");
/** Whether one is the other with little more: "Our common uses" and "Common uses", not "LLMs" and "How LLMs work". */
const near = (a: string, b: string): boolean => a === b || (a.length > b.length ? a.includes(b) && b.length * 2 > a.length : b.includes(a) && a.length * 2 > b.length);

/** Those of the named pages that no title is for. */
export function withoutPage(names: readonly string[], titles: readonly string[]): string[] {
  const made = titles.flatMap((t) => [key(t), key(headOf(t))]);
  // "Search and replace" may be one page.
  const joined = names.map((name, i) => [`${key(names[i - 1] ?? "")}and${key(name)}`, `${key(name)}and${key(names[i + 1] ?? "")}`]);
  return names.filter((name, i) => key(name) !== "" && !made.some((t) => near(t, key(name)) || joined[i]!.includes(t)));
}

/** What the model is told, once in an answer, when it ended with pages left out. The person never sees it. */
export const missingTurn = (names: readonly string[]): UserTurn => ({
  role: "user",
  text: `(From the app, not the person: the person named these pages, and your answer has no card for them yet: ${names.map((n) => JSON.stringify(n)).join(", ")}. Propose each one now with create_page, its whole text written out and in the place they asked for; first the page they go inside, if that is new and has no card. Don't propose again what has a card. If one of these is there already, or isn't a new page they asked for, leave it out. Then say in a sentence what you added. Write nothing about this note.)`,
});
