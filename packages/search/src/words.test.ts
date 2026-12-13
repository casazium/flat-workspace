import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { indexWords, marksIn, matchAll, MAX_QUERY_CHARS, MAX_QUERY_WORDS, MAX_WORD, parseQuery, pieces, termsMatched, whichMatch } from "./words.ts";

/** Does a query find this text, as the server's index would? Every term must match one of the text's words. */
const finds = (query: string, text: string): boolean => {
  const terms = parseQuery(query);
  const words = indexWords(text);
  return (
    terms.length > 0 &&
    terms.every((t) => (t.kind === "prefix" ? [...words].some((w) => w.startsWith(t.word)) : t.grams.every((g) => words.has(g)) && whichMatch(text, [t])[0]))
  );
};
const words = (text: string) => [...indexWords(text)];

describe("positive", () => {
  it("lower-cases Latin, Greek and Cyrillic and takes their accents off", () => {
    expect(words("Ångström Café NAÏVE")).toEqual(["angstrom", "cafe", "naive"]);
    expect(words("Ἀθῆναι ΟΔΥΣΣΕΥΣ Οδυσσευς")).toEqual(["αθηναι", "οδυσσευσ"]);
    expect(words("Ёлка МОСКВА")).toEqual(["елка", "москва"]);
  });

  it("folds the letters that don't come apart, and keeps й", () => {
    expect(words("Øl Łódź Đặng straße Æsir Œuvre ıspanak þing")).toEqual(["ol", "lodz", "dang", "strasse", "aesir", "oeuvre", "ispanak", "thing"]);
    expect(words("Йошкар-Ола")).toEqual(["йошкар", "ола"]);
    expect(finds("и", "йод")).toBe(false);
  });

  it("finds words in eight scripts by their beginning, whatever their case and accents", () => {
    const cases: Array<[script: string, text: string, query: string]> = [
      ["Latin", "The quarterly Réunion notes", "REUN"],
      ["Greek", "Συνάντηση ομάδας", "συναν"],
      ["Cyrillic", "Встреча команды", "ВСТРЕ"],
      ["Arabic", "اجتماع الفريق", "اجتم"],
      ["Hebrew", "פגישת צוות", "פגיש"],
      ["Devanagari", "हिन्दी बैठक", "हिन्दी"],
      ["Korean", "팀 회의록", "회의록"],
      ["Chinese", "东京都的会议记录", "会议"],
      ["Japanese", "東京都の会議メモ", "会議"],
      ["Thai", "บันทึกการประชุม", "ประชุม"],
    ];
    for (const [script, text, query] of cases) expect(finds(query, text), script).toBe(true);
  });

  it("keeps the marks of scripts where they are letters: か and が, हिन्दी whole", () => {
    expect(finds("か", "がっこう")).toBe(false);
    expect(finds("が", "がっこう")).toBe(true);
    expect(words("हिन्दी")).toEqual(["हिन्दी"]);
    expect(words("한국어")).toEqual(["한국어"]);
  });

  it("splits text without spaces into characters and pairs, and needs a longer phrase to stand together", () => {
    expect(words("会議メモ")).toEqual(["会", "会議", "議", "議メ", "メ", "メモ", "モ"]);
    expect(finds("東京都", "東京都の会議")).toBe(true);
    // Its pairs are on the page, but apart.
    expect(finds("東京都", "東京と京都")).toBe(false);
    expect(finds("都", "東京都")).toBe(true);
  });

  it("says what finds identifiers, addresses and versions", () => {
    const table: Array<[text: string, foundBy: string[], notBy: string[]]> = [
      ["user_id", ["user", "id", "user id", "user_id"], ["userid"]],
      ["user-id", ["user", "id", "user-id"], ["userid"]],
      ["C#", ["c", "C#"], ["#"]],
      ["v1.2.3", ["v1", "v1.2", "2", "v1.2.3"], ["123"]],
      ["ana.lima@example.com", ["ana", "lima", "example.com", "ana.lima@example"], ["ana.lima@example.org"]],
      ["https://example.com/a/b?c=1", ["example", "https", "c 1"], ["example.org"]],
      ["getUserById", ["get", "user", "by", "getuser", "getUserById"], ["userby"]],
      ["HTTPServer", ["http", "server", "httpserver"], ["tps"]],
    ];
    for (const [text, foundBy, notBy] of table) {
      for (const q of foundBy) expect(finds(q, text), `${q} finds ${text}`).toBe(true);
      for (const q of notBy) expect(finds(q, text), `${q} doesn't find ${text}`).toBe(false);
    }
  });

  it("folds compatibility forms: ligatures, full-width letters, half-width kana", () => {
    expect(words("ﬁle ＡＢＣ ｶﾞ ①")).toEqual(["file", "abc", "ガ", "1"]);
    expect(finds("ガ", "ｶﾞｲﾄﾞ")).toBe(true);
  });

  it("keeps where each word came from, so a match is marked over the original letters", () => {
    const text = "ﬁ İstanbul and Straße";
    expect(marksIn(text, parseQuery("fi istanbul strasse")).map(([s, e]) => text.slice(s, e))).toEqual(["ﬁ", "İstanbul", "Straße"]);
    const decomposed = "Café au lait";
    expect(marksIn(decomposed, parseQuery("cafe")).map(([s, e]) => decomposed.slice(s, e))).toEqual(["Café"]);
  });

  it("marks camel-case parts and phrases where they stand", () => {
    const text = "call getUserById at 東京都";
    expect(marksIn(text, parseQuery("user 京都")).map(([s, e]) => text.slice(s, e))).toEqual(["User", "京都"]);
  });

  it("matches when every term does, in any order", () => {
    expect(matchAll("Quarterly planning notes", parseQuery("notes plan"))).toEqual([
      [10, 18],
      [19, 24],
    ]);
    expect(termsMatched("Quarterly planning notes", parseQuery("notes plan budget"))).toBe(2);
  });
});

describe("negative", () => {
  it("makes no terms from text without letters or digits", () => {
    for (const q of ["", "   ", "!!! ??? ---", "🙂👍", "́́", "\u0000‍"]) expect(parseQuery(q), JSON.stringify(q)).toEqual([]);
  });

  it("matches nothing when a term is missing, and nothing with no terms", () => {
    expect(matchAll("Quarterly planning notes", parseQuery("notes budget"))).toBeNull();
    expect(matchAll("Quarterly planning notes", [])).toBeNull();
    expect(marksIn("Quarterly", parseQuery("budget"))).toEqual([]);
  });

  it("finds no word by its middle or end", () => {
    expect(finds("ning", "planning")).toBe(false);
    expect(finds("tanbul", "İstanbul")).toBe(false);
  });

  it("doesn't take query syntax for anything but separators", () => {
    expect(parseQuery("a & !b | c:* 'd' (e) <-> f\\")).toEqual(["a", "b", "c", "d", "e", "f"].map((word) => ({ kind: "prefix", word })));
  });
});

describe("edge cases", () => {
  it("keeps at most ten words of a query, each once, from its first 200 characters", () => {
    expect(parseQuery("one two three four five six seven eight nine ten eleven").map((t) => (t.kind === "prefix" ? t.word : ""))).toHaveLength(MAX_QUERY_WORDS);
    expect(parseQuery("plan Plan PLAN plán 東京 東京")).toEqual([
      { kind: "prefix", word: "plan" },
      { kind: "phrase", units: ["東", "京"], grams: ["東京"] },
    ]);
    expect(parseQuery(`${"x".repeat(MAX_QUERY_CHARS - 1)} late`)).toEqual([{ kind: "prefix", word: "x".repeat(MAX_WORD) }]);
  });

  it("cuts long words to the same length in the index and the query, so a long word is still found by its beginning", () => {
    const long = "a".repeat(300) + "b";
    expect(words(long)).toEqual(["a".repeat(MAX_WORD)]);
    expect(finds(long.slice(0, 200), long)).toBe(true);
    expect(Buffer.byteLength([...indexWords("𝔘".repeat(500))][0]!)).toBeLessThanOrEqual(2046);
  });

  it("takes one character of a text without spaces as itself, and two as their pair", () => {
    expect(parseQuery("東")).toEqual([{ kind: "phrase", units: ["東"], grams: ["東"] }]);
    expect(parseQuery("東京")).toEqual([{ kind: "phrase", units: ["東", "京"], grams: ["東京"] }]);
    expect(parseQuery("ああああ")).toEqual([{ kind: "phrase", units: ["あ", "あ", "あ", "あ"], grams: ["ああ"] }]);
  });

  it("splits mixed scripts where the kind of writing changes", () => {
    expect(pieces("東京tower3階").map((p) => (p.kind === "word" ? p.word.text : p.units.map((u) => u.text).join("")))).toEqual(["東京", "tower3", "階"]);
  });

  it("leaves out a mark with no letter before it, and keeps one after a letter with it", () => {
    expect(words("́abc d́")).toEqual(["abc", "d"]);
    expect(pieces("x ́y")).toHaveLength(2);
  });

  it("holds a character outside the basic plane whole", () => {
    const text = "𝐁old 𠀋字";
    expect(marksIn(text, parseQuery("bold 𠀋")).map(([s, e]) => text.slice(s, e))).toEqual(["𝐁old", "𠀋"]);
  });

  it("never throws, and every word's place holds text that folds back to it, for any text", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 60 }), (text) => {
        for (const piece of pieces(text)) {
          const ws = piece.kind === "word" ? [piece.word, ...piece.parts] : piece.units;
          for (const w of ws) {
            expect(w.text.length).toBeGreaterThan(0);
            expect(w.start).toBeLessThan(w.end);
            expect(w.end).toBeLessThanOrEqual(text.length);
            expect(/^[\p{L}\p{N}\p{M}]+$/u.test(w.text)).toBe(true);
            expect([...w.text].length).toBeLessThanOrEqual(MAX_WORD);
          }
        }
        for (const w of indexWords(text)) expect(/^[\p{L}\p{N}\p{M}]+$/u.test(w)).toBe(true);
        const terms = parseQuery(text);
        expect(terms.length).toBeLessThanOrEqual(MAX_QUERY_WORDS);
        // Text always matches a query made of its own first 200 characters' words, when there are any.
        if (terms.length > 0 && text.length <= MAX_QUERY_CHARS) expect(matchAll(text, terms)).not.toBeNull();
      }),
      { numRuns: 500 },
    );
  });
});
