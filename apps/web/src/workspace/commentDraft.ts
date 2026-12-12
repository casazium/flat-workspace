import type { DraftMention } from "@workspace/editor";

/**
 * A comment as it is written (M5 PR 2): plain text, and which stretches of it are mentions. Someone is mentioned by being
 * picked from the list, never by their name being typed, so two people of one name are told apart.
 */
export type Draft = { text: string; mentions: readonly DraftMention[] };
export const EMPTY_DRAFT: Draft = { text: "", mentions: [] };
export type Person = { id: string; name: string };

/**
 * The draft after its text changed, the caret ending at `caret`. Mentions after the change move with their text, and one
 * the change reached into is only text from then on. The caret says which of two equal stretches was changed.
 */
export function editDraft(draft: Draft, text: string, caret = text.length): Draft {
  const before = draft.text;
  const least = Math.min(before.length, text.length);
  const sameEnd = (n: number) => before[before.length - 1 - n] === text[text.length - 1 - n];
  // What follows the caret wasn't changed, if it reads the same; then as much as is the same before and after that.
  let suffix = Math.max(0, Math.min(text.length - caret, before.length));
  if (before.slice(before.length - suffix) !== text.slice(text.length - suffix)) suffix = 0;
  let prefix = 0;
  while (prefix < least - suffix && before[prefix] === text[prefix]) prefix++;
  while (suffix < least - prefix && sameEnd(suffix)) suffix++;
  const [from, to, moved] = [prefix, before.length - suffix, text.length - before.length];
  return {
    text,
    mentions: draft.mentions.flatMap((m) => {
      if (m.to <= from) return [m];
      if (m.from >= to) return [{ ...m, from: m.from + moved, to: m.to + moved }];
      return [];
    }),
  };
}

/** The "@" being typed at the caret, as in a page: after a space or at a line's start, and not in a mention. */
export function queryAt(draft: Draft, caret: number): { from: number; query: string } | null {
  const match = /(?:^|\s)@([^\s@]{0,30})$/.exec(draft.text.slice(0, caret));
  if (match === null) return null;
  const from = caret - match[1]!.length - 1;
  return draft.mentions.some((m) => m.from < caret && m.to > from) ? null : { from, query: match[1]! };
}

export const MAX_PEOPLE = 8;
export function suggestPeople(people: readonly Person[], query: string): Person[] {
  const q = query.toLowerCase();
  return people.filter((p) => p.name.trim() !== "" && p.name.toLowerCase().includes(q)).slice(0, MAX_PEOPLE);
}

/** Puts a person where the "@" was being typed, and a space after them. Returns the draft and where the caret goes. */
export function pickPerson(draft: Draft, at: { from: number; query: string }, person: Person): { draft: Draft; caret: number } {
  // A name with a line break in it would split over two paragraphs.
  const label = `@${person.name.replace(/\s+/g, " ").trim()}`;
  const end = at.from + 1 + at.query.length;
  const space = draft.text[end] === " " ? "" : " ";
  const next = editDraft(draft, `${draft.text.slice(0, at.from)}${label}${space}${draft.text.slice(end)}`, at.from + label.length + space.length);
  const mentions = [...next.mentions, { from: at.from, to: at.from + label.length, kind: "user" as const, targetId: person.id }].sort((a, b) => a.from - b.from);
  return { draft: { text: next.text, mentions }, caret: at.from + label.length + 1 };
}
