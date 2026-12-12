import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { editDraft, EMPTY_DRAFT, MAX_PEOPLE, pickPerson, queryAt, suggestPeople, type Draft } from "./commentDraft.ts";

const BEN = { id: "u_ben", name: "Ben" };
const OTHER = { id: "u_ben2", name: "Ben" };
/** Types "@" and a query at the end, and picks. */
const pick = (draft: Draft, person: { id: string; name: string }): Draft => {
  const typed = editDraft(draft, `${draft.text}@${person.name[0]}`);
  return pickPerson(typed, queryAt(typed, typed.text.length)!, person).draft;
};
const said = (draft: Draft) => draft.mentions.map((m) => [draft.text.slice(m.from, m.to), m.targetId]);

describe("positive", () => {
  it("puts the person picked where the @ was, with a space, and the caret after it", () => {
    const typed = editDraft(EMPTY_DRAFT, "Ask @be about it", 7);
    expect(queryAt(typed, 7)).toEqual({ from: 4, query: "be" });
    const { draft, caret } = pickPerson(typed, queryAt(typed, 7)!, BEN);
    expect([draft.text, caret]).toEqual(["Ask @Ben about it", 9]);
    expect(said(draft)).toEqual([["@Ben", "u_ben"]]);
  });

  it("moves mentions with the text around them, and tells two people of one name apart", () => {
    let draft = pick(pick(EMPTY_DRAFT, BEN), OTHER);
    expect(draft.text).toBe("@Ben @Ben ");
    draft = editDraft(draft, "Hi @Ben @Ben ", 3);
    draft = editDraft(draft, "Hi @Ben and @Ben ", 12);
    expect(said(draft)).toEqual([["@Ben", "u_ben"], ["@Ben", "u_ben2"]]);
  });

  it("suggests people whose name has the query in it", () => {
    expect(suggestPeople([BEN, { id: "u_a", name: "Ada" }], "EN")).toEqual([BEN]);
  });
});

describe("negative", () => {
  it("makes a mention only text once any of it is changed", () => {
    const draft = pick(EMPTY_DRAFT, BEN);
    expect(editDraft(draft, "@Be ", 3).mentions).toEqual([]);
    expect(editDraft(draft, "@Bxen ", 3).mentions).toEqual([]);
    expect(editDraft(draft, "", 0).mentions).toEqual([]);
  });

  it("drops the one that was changed, of two that read the same", () => {
    const draft = { text: "@Ben@Ben", mentions: [{ from: 0, to: 4, kind: "user" as const, targetId: "first" }, { from: 4, to: 8, kind: "user" as const, targetId: "second" }] };
    expect(said(editDraft(draft, "@Be@Ben", 3))).toEqual([["@Ben", "second"]]);
    expect(said(editDraft(draft, "@Ben@Be", 7))).toEqual([["@Ben", "first"]]);
  });

  it("offers nothing in an address, in a mention, or after a space", () => {
    const at = (text: string) => queryAt(editDraft(EMPTY_DRAFT, text), text.length);
    expect([at("me@b"), at("@b c"), at("no"), at("@@")]).toEqual([null, null, null, null]);
    const picked = pick(EMPTY_DRAFT, BEN);
    expect(queryAt(picked, 4)).toBeNull();
  });
});

describe("edge cases", () => {
  it("keeps every mention reading as picked, whatever is typed around it", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(40), fc.nat(6), fc.string({ maxLength: 6 })), { maxLength: 12 }), (edits) => {
        let draft = pick(pick(editDraft(EMPTY_DRAFT, "Hello "), BEN), OTHER);
        for (const [from, gone, put] of edits) {
          const start = Math.min(from, draft.text.length);
          draft = editDraft(draft, draft.text.slice(0, start) + put + draft.text.slice(start + gone), start + put.length);
          for (const [text] of said(draft)) expect(text).toBe("@Ben");
        }
      }),
    );
  });

  it("works out an edit by the text alone when the caret doesn't say, as after a spelling fix", () => {
    const draft = pick(editDraft(EMPTY_DRAFT, "teh "), BEN);
    expect(said(editDraft(draft, "the @Ben ", 5))).toEqual([["@Ben", "u_ben"]]);
  });

  it("puts a name with a line break on one line, and doesn't double a space", () => {
    const typed = editDraft(EMPTY_DRAFT, "@a b", 2);
    const { draft, caret } = pickPerson(typed, queryAt(typed, 2)!, { id: "u", name: " A\nB " });
    expect([draft.text, caret]).toEqual(["@A B b", 5]);
  });

  it("offers at most eight, and nobody without a name", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, name: i === 0 ? " " : `P${i}` }));
    expect(suggestPeople(many, "").map((p) => p.id)).toEqual(Array.from({ length: MAX_PEOPLE }, (_, i) => `u${i + 1}`));
  });
});
