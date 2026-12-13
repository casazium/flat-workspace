import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { excerpt, MAX_EXCERPT, mentionLabel, NOTIFICATION_KINDS, recipients, type NotifyEvent } from "./index.ts";

const all = () => true;
const comment = (over: Partial<Extract<NotifyEvent, { kind: "comment" }>> = {}): NotifyEvent => ({ kind: "comment", actor: "ann", mentioned: [], thread: [], opens: false, pageCreator: null, ...over });

describe("positive", () => {
  it("tells people mentioned in a page", () => {
    expect(recipients({ kind: "mention", actor: "ann", mentioned: ["ben", "cy"] }, all)).toEqual([
      { userId: "ben", kind: "mention" },
      { userId: "cy", kind: "mention" },
    ]);
  });

  it("tells a comment's mentions, its thread, and the page's creator for a new thread", () => {
    expect(recipients(comment({ mentioned: ["ben"], thread: ["cy"], opens: true, pageCreator: "dee" }), all)).toEqual([
      { userId: "ben", kind: "comment_mention" },
      { userId: "cy", kind: "reply" },
      { userId: "dee", kind: "new_thread" },
    ]);
  });

  it("tells only the people an edit adds", () => {
    expect(recipients({ kind: "comment_edit", actor: "ann", mentioned: ["ben", "cy"], before: ["ben"] }, all)).toEqual([{ userId: "cy", kind: "comment_mention" }]);
  });

  it("names people and dates in an excerpt", () => {
    const label = mentionLabel((id) => (id === "u1" ? "Ben" : undefined));
    expect([label("user", "u1"), label("date", "2026-12-12")]).toEqual(["Ben", "2026-12-12"]);
  });
});

describe("negative", () => {
  it("never tells the actor, however they're in it", () => {
    expect(recipients(comment({ mentioned: ["ann"], thread: ["ann"], opens: true, pageCreator: "ann" }), all)).toEqual([]);
    expect(recipients({ kind: "mention", actor: "ann", mentioned: ["ann"] }, all)).toEqual([]);
  });

  it("tells nobody who can't read the page", () => {
    expect(recipients(comment({ mentioned: ["ben"], thread: ["cy"] }), (id) => id === "cy")).toEqual([{ userId: "cy", kind: "reply" }]);
  });

  it("doesn't tell the page's creator about a reply in a thread they aren't in", () => {
    expect(recipients(comment({ pageCreator: "dee" }), all)).toEqual([]);
  });

  it("doesn't name a page or a person the recipient may not know", () => {
    const label = mentionLabel(() => undefined);
    expect([label("page", "p_secret"), label("user", "u_secret"), mentionLabel(() => "  ")("user", "u1")]).toEqual(["a page", "someone", "someone"]);
  });
});

describe("edge cases", () => {
  it("gives a person in an event several times the strongest kind, once", () => {
    expect(recipients(comment({ mentioned: ["ben", "ben"], thread: ["ben"], opens: true, pageCreator: "ben" }), all)).toEqual([{ userId: "ben", kind: "comment_mention" }]);
    expect(recipients(comment({ thread: ["ben"], opens: true, pageCreator: "ben" }), all)).toEqual([{ userId: "ben", kind: "reply" }]);
  });

  it("holds for any event: one each, no actor, readers only, and nobody outside the event", () => {
    const user = fc.constantFrom<string[]>("a", "b", "c", "d", "e");
    const users = fc.array(user, { maxLength: 6 });
    const event: fc.Arbitrary<NotifyEvent> = fc.oneof(
      fc.record({ kind: fc.constant("mention" as const), actor: user, mentioned: users }),
      fc.record({ kind: fc.constant("comment" as const), actor: user, mentioned: users, thread: users, opens: fc.boolean(), pageCreator: fc.option(user) }),
      fc.record({ kind: fc.constant("comment_edit" as const), actor: user, mentioned: users, before: users }),
    );
    fc.assert(
      fc.property(event, fc.uniqueArray(user), (e, readers) => {
        const told = recipients(e, (id) => readers.includes(id));
        const ids = told.map((r) => r.userId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).not.toContain(e.actor);
        for (const id of ids) expect(readers).toContain(id);
        // Whoever is mentioned for the first time and can read it is told as mentioned, whatever else they are.
        const fresh = e.kind === "comment_edit" ? e.mentioned.filter((id) => !e.before.includes(id)) : e.mentioned;
        for (const id of fresh) if (id !== e.actor && readers.includes(id)) expect(told.find((r) => r.userId === id)?.kind).toBe(e.kind === "mention" ? "mention" : "comment_mention");
        for (const r of told) expect(NOTIFICATION_KINDS).toContain(r.kind);
      }),
    );
  });

  it("cuts an excerpt at its limit, on one line, never inside a character", () => {
    expect(excerpt("")).toBe("");
    expect(excerpt("  a\n\n b\tc ")).toBe("a b c");
    expect(excerpt("\u0000a\u0000b \u0000")).toBe("a b");
    expect(excerpt("x".repeat(MAX_EXCERPT))).toBe("x".repeat(MAX_EXCERPT));
    expect(excerpt("x".repeat(MAX_EXCERPT + 1))).toBe(`${"x".repeat(MAX_EXCERPT - 1)}…`);
    const emoji = excerpt(`${"x".repeat(MAX_EXCERPT - 2)}😀😀`);
    expect(emoji).toBe(`${"x".repeat(MAX_EXCERPT - 2)}…`);
    expect(emoji.isWellFormed()).toBe(true);
  });
});
