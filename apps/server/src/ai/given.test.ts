import { describe, expect, it } from "vitest";
import { given } from "./given.ts";

/** A tool call's input as the model meant it (decision 0140). What chat does with it is in chat.test.ts. */
const P = "p_4f0c2a91d7";

describe("positive", () => {
  it("a title's narrow and unbroken spaces are plain ones, and other text keeps its own", () => {
    expect(given("rename_page", { pageId: P, title: "Popular\u00a0models\u202f2" })).toEqual({ pageId: P, title: "Popular models 2" });
    expect(given("create_page", { title: "\u732b\u3000\u72ac", markdown: "5\u00a0km" })).toEqual({ title: "\u732b\u3000\u72ac", markdown: "5\u00a0km" });
  });

  it("leaves alone a call that fills in only what it means", () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["append_to_page", { pageId: P, markdown: "Text", after: "b_1", hash: "0123456789abcdef" }],
      ["create_page", { title: "Plan", markdown: "", parentId: P, private: true }],
      ["list_pages", { parentId: P, cursor: "WyJhIl0" }],
      ["update_row", { rowId: "r_1", title: "New", cells: { s: "o_done" } }],
    ];
    for (const [tool, input] of calls) expect(given(tool, input)).toEqual(input);
  });

  it.each([
    ["append_to_page", "after"],
    ["create_page", "parentId"],
    ["list_pages", "parentId"],
    ["list_pages", "cursor"],
    ["get_rows", "cursor"],
    ["summarize_rows", "property"],
    ["summarize_rows", "groupBy"],
  ])("%s: a blank %s is one left out", (tool, field) => {
    for (const blank of ["", "  ", "\n", "None", "none", "null", " NULL ", null]) expect(given(tool, { keep: "x", [field]: blank })).toEqual({ keep: "x" });
  });

  it("reads a yes or a no written as text", () => {
    for (const yes of ["true", "True", " TRUE ", "yes", "Yes"]) expect(given("create_page", { private: yes })).toEqual({ private: true });
    for (const no of ["false", "False", " FALSE\n", "no"]) expect(given("create_page", { private: no })).toEqual({ private: false });
  });

  it("takes a blank title beside a row's new values as one left out", () => {
    expect(given("update_row", { rowId: "r_1", title: "", cells: { s: "o_done" } })).toEqual({ rowId: "r_1", cells: { s: "o_done" } });
    for (const blank of ["  ", "None", null]) expect(given("update_row", { rowId: "r_1", title: blank, cells: { s: null } })).toEqual({ rowId: "r_1", cells: { s: null } });
  });

  it("takes blank values beside a row's new title as left out", () => {
    for (const blank of ["", "None", null]) expect(given("update_row", { rowId: "r_1", title: "New", cells: blank })).toEqual({ rowId: "r_1", title: "New" });
  });
});

describe("positive: line breaks written out", () => {
  const read = (markdown: string, tool = "append_to_page") => given(tool, { markdown })["markdown"];

  it("makes real ones of them: what was seen on staging", () => {
    expect(given("create_page", { title: "Holidays", markdown: String.raw`# Holidays\n\nOur team values work-life balance.\n\nFor travel, follow the travel policy.` })["markdown"]).toBe(
      "Our team values work-life balance.\n\nFor travel, follow the travel policy.",
    );
  });

  it.each([
    [String.raw`One.\n\nTwo\nand three`, "One.\n\nTwo\nand three"],
    [String.raw`To do:\n- milk\n\t- oat\n- bread`, "To do:\n- milk\n\t- oat\n- bread"],
    [String.raw`Steps\n1. Ask\n2. Wait`, "Steps\n1. Ask\n2. Wait"],
    [String.raw`# Plan\nWe start in May`, "# Plan\nWe start in May"],
    [String.raw`We start.\nDana leads.`, "We start.\nDana leads."],
    [String.raw`| A | B |\n| --- | --- |\n| 1 | 2 |`, "| A | B |\n| --- | --- |\n| 1 | 2 |"],
    [String.raw`She said "go."\n\nWe went (all of us)\n\nThen "rest"\n\nEnd`, 'She said "go."\n\nWe went (all of us)\n\nThen "rest"\n\nEnd'],
    [String.raw`One.\r\n\r\nTwo.`, "One.\n\nTwo."],
    [String.raw`One.\\n\\nTwo.`, "One.\n\nTwo."],
    [String.raw`One.\n\nTwo.` + "\n", "One.\n\nTwo.\n"],
    [String.raw`Intro\n**Bold** words`, "Intro\n**Bold** words"],
    [String.raw`See\n[the plan](https://a.test).\n[More](https://b.test)`, "See\n[the plan](https://a.test).\n[More](https://b.test)"],
    [String.raw`Text\n---\nMore`, "Text\n---\nMore"],
    [String.raw`Run\n~~~\nls\n~~~`, "Run\n~~~\nls\n~~~"],
    [String.raw`Run\n${"```"}\nls\n${"```"}`, "Run\n```\nls\n```"],
    [String.raw`Bring\n• a cup`, "Bring\n• a cup"],
    [String.raw`Bring\n* a cup`, "Bring\n* a cup"],
    [String.raw`Bring\n+ a cup`, "Bring\n+ a cup"],
    [String.raw`He said\n> go`, "He said\n> go"],
    [String.raw`Then\n### Next`, "Then\n### Next"],
    [String.raw`Last\n100) a cup`, "Last\n100) a cup"],
    [String.raw`Done!\n🎉 party`, "Done!\n🎉 party"],
    [String.raw`Party?\nÉlan`, "Party?\nÉlan"],
    [String.raw`第一段。\n第二段。`, "第一段。\n第二段。"],
    [String.raw`One. \n\n Two.`, "One. \n\n Two."],
    [String.raw`- e\n\ne também`, "- e\n\ne também"],
    [String.raw`See C:\new\notes.\n\nThen go`, "See C:\\new\\notes.\n\nThen go"],
  ])("%s", (written, meant) => {
    for (const tool of ["append_to_page", "update_page", "create_page"]) expect(read(written, tool)).toBe(meant);
  });
});

describe("negative: line breaks written out", () => {
  it.each([
    ["in what the text is about", String.raw`Write \n for a new line, and \n\n for an empty one.`],
    ["in code", "End a paragraph with `one\\n\\ntwo`."],
    ["in quotes", String.raw`Split it at "\n\n" first.`],
    ["in a folder's name", String.raw`It is in C:\new\notes.txt.`],
    ["in a formula", String.raw`Here $a \neq b$ and $\nabla f = \nu$.`],
    ["in what a command prints", String.raw`Use printf "Hello.\nWorld" in the shell.`],
    ["in single quotes", String.raw`Use printf 'a\n\nb' here.`],
    ["in what is replaced", String.raw`Try s/a\n\nb/c/ or s/\n\n/\n/g.`],
    ["in sample data", String.raw`{"text": "Hello\n\nWorld"}`],
    ["in a format", String.raw`git log --format="%H\n\n%b"`],
    ["in curly quotes", String.raw`Use “Hello.\nWorld” here.`],
    ["in a pattern", String.raw`The regex .\n[a-z]+ matches, and (.*)\n\n(.*) too.`],
    ["in code between two marks", "Use ``a\\n\\nb`` here."],
    ["in a sentence without spaces", String.raw`区切りは\n\nです。`],
    ["in low quotes", String.raw`Schreib „\n\n“ dazwischen.`],
    ["in a heading that names a folder", String.raw`# C:\n8n setup`],
    ["in a heading, before a small letter", String.raw`# The file\name`],
    ["at the end", String.raw`One line.\n`],
    ["in text that has real ones", "One.\n\nPrint `a\\n\\nb`, or a\\n\\nb."],
  ])("stays %s", (_, markdown) => {
    for (const tool of ["append_to_page", "create_page"]) expect(given(tool, { title: "T", markdown })["markdown"]).toBe(markdown);
  });

  it("stays in a table, which is mended where it is read, and in a title", () => {
    for (const csv of ['Mark,Means\n"\\n",a new line', String.raw`Constant,Value\npi,3.14\ne,2.718`]) {
      const input = { title: String.raw`One\n\nTwo`, csv };
      expect(given("create_database", input)).toEqual(input);
    }
  });
});

describe("edge cases: line breaks written out", () => {
  const read = (markdown: unknown) => given("append_to_page", { markdown })["markdown"];

  it("keeps code, formulas and code's own breaks in text whose breaks it mends", () => {
    expect(read("Use `\\n` here.\\n\\nWhere $a \\neq b$.\\n\\n```js\\nprint(\"a\\\\nb\");\\n```")).toBe('Use `\\n` here.\n\nWhere $a \\neq b$.\n\n```js\nprint("a\\nb");\n```');
  });

  it.each(["abla", "cong", "e", "earrow", "eg", "eq", "eqq", "geq", "leq", "ot", "otin", "subseteq", "supseteq", "u", "vdash", "warrow"])("keeps \\n%s in a formula", (name) => {
    for (const formula of [`$a \\n${name} b$`, `$\\n${name}$`, `$(\\n${name})$`, `$x\\n${name} 0$`]) expect(read(`One.\\n\\n${formula} is it.`)).toBe(`One.\n\n${formula} is it.`);
    // Not where a word goes on.
    expect(read(`One.\\n\\nTwo\\n${name}xyz`)).toBe(`One.\n\nTwo\n${name}xyz`);
  });

  it("keeps the ends of a formula's rows", () => {
    expect(read("One.\\n\\n$$\\na \\\\\\nb\\n$$")).toBe("One.\n\n$$\na \\\\\nb\n$$");
  });

  it("keeps the other kind of break where code says it", () => {
    expect(read("One.\\n\\nHeaders end with `\\r\\n` always.")).toBe("One.\n\nHeaders end with `\\r\\n` always.");
    expect(read('Run\\n```\\nsend("a\\\\r\\\\nb")\\n```')).toBe('Run\n```\nsend("a\\r\\nb")\n```');
  });

  it.each([
    ["what code prints", 'One.\\n\\n```python\\nprint("Hello\\nWorld")\\n```', 'One.\n\n```python\nprint("Hello\\nWorld")\n```'],
    ["a break in quotes", String.raw`Use '\n'.join(x).\nThen print.`, "Use '\\n'.join(x).\nThen print."],
    ["a break in curly quotes", String.raw`Say “a\nb” or «c\nd».\n\nThen go.`, "Say “a\\nb” or «c\\nd».\n\nThen go."],
    ["a break in quotes that start with their other mark", String.raw`Sag »a\nb« dazu.\n\nDann los.`, "Sag »a\\nb« dazu.\n\nDann los."],
    ["a break in quotes that start a line", String.raw`One.\n\n"a\nb" is it.`, 'One.\n\n"a\\nb" is it.'],
    ["the name of a break", String.raw`One.\n\nThe \n character.`, "One.\n\nThe \\n character."],
    ["what is replaced", String.raw`One.\n\nTry s/a\nb/c/ now.`, "One.\n\nTry s/a\\nb/c/ now."],
    ["a folder with spaces", String.raw`See C:\Program Files\new\app.\n\nThen go`, "See C:\\Program Files\\new\\app.\n\nThen go"],
    ["a formula without its marks", String.raw`One.\n\nSo a \ne b here.`, "One.\n\nSo a \\ne b here."],
    ["a folder, and none of the lines after it", String.raw`Open C:\new.\n\nThen wait\nand go`, "Open C:\\new.\n\nThen wait\nand go"],
    ["a folder on a server", String.raw`See \\server\new.\n\nThen go`, "See \\\\server\\new.\n\nThen go"],
  ])("keeps %s in text it mends", (_, markdown, meant) => {
    expect(read(markdown)).toBe(meant);
  });

  it.each([
    ['"We are ready," Dana said.', "We start in May."],
    ["The „Start“ im Team.", "Dann «los» und »weiter« gehts."],
    ["So “one”, ‘two’, 'three' and \"four\": done.", "It's 'five' then."],
    ["This is for him, s/he knows.", "They, s/he.", "Next"],
  ])("goes on after quotes that are closed: %s", (...lines) => {
    expect(read(`# Notes\\n\\n${lines.join("\\n\\n")}\\n\\n- Ask early`)).toBe(`# Notes\n\n${lines.join("\n\n")}\n\n- Ask early`);
  });

  it("goes on after code whose strings end after a space, to the end of its block", () => {
    const code = ["```python", 'who = input("Your name: ")', 'print(", ".join(who))', "print('Total: ', 5)", "```", "After."];
    expect(read(`Run.\\n\\n${code.join("\\n")}`)).toBe(`Run.\n\n${code.join("\n")}`);
  });

  it("two spaces that end a line are not a space on each side", () => {
    expect(read(String.raw`One.\n\nRoses  \n  are red`)).toBe("One.\n\nRoses  \n  are red");
  });

  it("takes a mark after a number, and one that shortens a year, for no quote", () => {
    expect(read(String.raw`A 5" pipe.\n\nNext`)).toBe('A 5" pipe.\n\nNext');
    expect(read(String.raw`In the '90s.\n\nNext`)).toBe("In the '90s.\n\nNext");
    expect(read(String.raw`Go get 'em.\n\nNext`)).toBe("Go get 'em.\n\nNext");
    expect(read(String.raw`Press the " key.\n\nNext`)).toBe('Press the " key.\n\nNext');
    // A quote is over where its line is.
    expect(read(String.raw`Dana's plan.\n\n"Go."\n\nIt's done.`)).toBe('Dana\'s plan.\n\n"Go."\n\nIt\'s done.');
  });

  it("comes to the same when read twice, and leaves what isn't text", () => {
    const once = read(String.raw`Print a\\nb.\n\nThen \\n\\n again.`);
    expect(once).toBe("Print a\\nb.\n\nThen \\n\\n again.");
    expect(read(once)).toBe(once);
    for (const odd of [undefined, null, 5, "", "\\n", "\\n\\n", "\\", "n"]) expect(read(odd)).toBe(odd);
  });

  it("is quick with the longest text, whatever is in it", async () => {
    // By how time grows with the length, which a busy machine doesn't change: eight times the text takes eight times as
    // long, and 64 times where each break reads the whole of it again. The best of three; too short a time tells nothing.
    const best = (text: string) => {
      const times = [0, 1, 2].map(() => {
        const at = performance.now();
        read(text);
        return performance.now() - at;
      });
      return Math.min(...times);
    };
    for (const piece of ["\\", "`", "\\n", "# ", "`a", "\\\\n\\t", "a\\n\\n", ". ", "\\r", "# a ", "' ", '"a.\\nB" ', "C:\\n", "$\\n", "'s/", "s/", "\\n ", ".\\n[", "a\\nu ", "\\nA ", "\\n[a"]) {
      const texts = (length: number) => {
        const long = piece.repeat(Math.floor(length / piece.length));
        return [`${long} x.\\n\\nB`, `One.\\n\\n${long}`, `${long}\\n`, `# a${long}\\n\\nB`, `$${long}`];
      };
      const short = texts(25_000);
      for (const [i, text] of texts(200_000).entries()) {
        const tooLong = () => {
          const took = best(text);
          return took > 50 && took > 20 * best(short[i]!);
        };
        // Once is enough for most. A machine that stands still for a moment holds up all three: what is slow is so again
        // a while later.
        const at = performance.now();
        read(text);
        let still = performance.now() - at > 50 && tooLong();
        for (let again = 0; still && again < 5; again++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          still = tooLong();
        }
        expect(still, `slow: ${text.slice(0, 20)}…`).toBe(false);
      }
    }
    // It judges how time grows, so a slow machine may take its time.
  }, 60_000);
});

describe("negative", () => {
  it("keeps anything else said about Private, to be refused rather than guessed at", () => {
    for (const odd of ["", " ", "None", "1", "truefalse", "yes please", 1, 0, {}, []]) expect(given("create_page", { private: odd })).toEqual({ private: odd });
  });

  it("keeps a blank where the tool needs something, so it is refused as before", () => {
    expect(given("append_to_page", { pageId: "", markdown: "" })).toEqual({ pageId: "", markdown: "" });
    expect(given("update_page", { pageId: P, from: "", to: "", hashes: [], markdown: "" })).toEqual({ pageId: P, from: "", to: "", hashes: [], markdown: "" });
    expect(given("rename_page", { pageId: P, title: "" })).toEqual({ pageId: P, title: "" });
    expect(given("get_rows", { databaseId: "None" })).toEqual({ databaseId: "None" });
  });

  it("changes nothing for a tool it doesn't know, whatever its name", () => {
    for (const tool of ["delete_everything", "", "constructor", "__proto__", "toString"]) expect(given(tool, { after: "", parentId: "", private: "true" })).toEqual({ after: "", parentId: "", private: "true" });
  });
});

describe("edge cases", () => {
  it("clears a row's title when that is all that was asked", () => {
    for (const cells of [undefined, null, {}, "", "text"]) expect(given("update_row", { rowId: "r_1", title: "", cells })).toHaveProperty("title", "");
  });

  it("takes only the whole word None or null for a blank", () => {
    for (const id of ["none_1", "p_null", "nonenull", "undefined", "0", "end"]) expect(given("append_to_page", { after: id })).toEqual({ after: id });
    for (const id of [0, false, [], {}]) expect(given("append_to_page", { after: id })).toEqual({ after: id });
  });

  it("keeps titles and text that say None, true or nothing", () => {
    const input = { title: "None", markdown: "true" };
    expect(given("create_page", input)).toEqual(input);
    expect(given("update_row", { title: "None", cells: {} })).toEqual({ title: "None", cells: {} });
  });

  it("copes with no fields at all, comes to the same when read twice, and leaves its input as it was", () => {
    expect(given("list_pages", {})).toEqual({});
    const input = Object.freeze({ title: "T", parentId: "", private: "True" });
    const once = given("create_page", input);
    expect(once).toEqual({ title: "T", private: true });
    expect(given("create_page", once)).toEqual(once);
    expect(input).toEqual({ title: "T", parentId: "", private: "True" });
  });
});

describe("a new page's text that starts with its title again (decision 0146)", () => {
  const text = (title: unknown, markdown: unknown, tool = "create_page") => given(tool, { title, markdown })["markdown"];

  it("positive: loses that heading, of any size and with marks around it, and the blank lines after it", () => {
    expect(text("Ferries", "# Ferries\n\nFerries are watercraft.\n\n## Types\n")).toBe("Ferries are watercraft.\n\n## Types\n");
    for (const heading of ["# Ferries", "### ferries", "# **Ferries**", "#  Ferries  ", "# Ferries #", "\n \n  # Ferries"]) expect(text(" Ferries ", `${heading}\r\n\r\nText`)).toBe("Text");
    expect(text("Bob’s “big” page", "# Bob's \"big\"  page\nText")).toBe("Text");
  });

  it("negative: keeps any other start", () => {
    for (const markdown of ["# Ferries of Norway\n\nText", "## Types\n\n# Ferries", "Ferries\n\nText", "#Ferries\nText", "    # Ferries\nText", "- # Ferries", "```\n# Ferries\n```", "####### Ferries", "", " \n"]) expect(text("Ferries", markdown)).toBe(markdown);
    for (const title of ["", "  ", "**", undefined, 7]) expect(text(title, "# **\nText")).toBe("# **\nText");
    expect(text("Ferries", 7)).toBe(7);
  });

  it("negative: is only for a new page, not for text added to one", () => {
    for (const tool of ["append_to_page", "update_page", "create_row"]) expect(text("Ferries", "# Ferries\nText", tool)).toBe("# Ferries\nText");
  });

  it("edge cases: a heading alone leaves no text, one said twice goes twice, and marks in a name count", () => {
    for (const alone of ["# Ferries", "# Ferries\n", "# Ferries\n\n  \n"]) expect(text("Ferries", alone)!.toString().trim()).toBe("");
    expect(text("Ferries", "# Ferries\n\n## Ferries\nText")).toBe("Text");
    expect([text("C#", "# C#\nText"), text("C", "# C#\nText"), text("会议", "# 会议\nText"), text("Café", "# Cafe\u0301\nText")]).toEqual(["Text", "# C#\nText", "Text", "Text"]);
    expect(text("Ferries", "# Ferries\n    code")).toBe("    code");
  });

  it("edge cases: stays quick with very long text", () => {
    const from = performance.now();
    for (const long of [" ".repeat(200_000), "\n".repeat(200_000), `# ${" ".repeat(200_000)}x`, `# F${" #".repeat(100_000)}`, `# F${" ".repeat(200_000)}x`, "# F\n".repeat(50_000)]) text("F", long);
    // A title too long to be one isn't looked for.
    for (const long of [`x${"*".repeat(100_000)}b`, `x${" ".repeat(100_000)}b`, "a ".repeat(50_000)]) expect(text(long, `# ${long}\nText`)).toBe(`# ${long}\nText`);
    expect([text("a".repeat(1_000), `# ${"a".repeat(1_000)}\nText`), text("a".repeat(1_001), `# ${"a".repeat(1_001)}\nText`)!.toString().length]).toEqual(["Text", 1_008]);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

describe("edge cases: ids written as links", () => {
  it("are the id alone, whatever is around it, and nothing else is touched", () => {
    for (const id of ["p_1", " p_1 ", "fw-page:p_1", "[Plan](fw-page:p_1)", " fw-page:p_1\n"]) {
      expect(given("create_database", { parentId: id, title: " fw-page:p_1 " })).toEqual({ parentId: "p_1", title: " fw-page:p_1 " });
      expect(given("get_page", { pageId: id })).toEqual({ pageId: "p_1" });
    }
    expect(given("get_page", { pageId: "see fw-page:p_1" })).toEqual({ pageId: "see fw-page:p_1" });
    expect(given("get_page", { pageId: 5 })).toEqual({ pageId: 5 });
  });
});

/** Which rows are meant (decision 0181). */
describe("conditions on rows", () => {
  const one = { property: "Owner", operator: "=", value: "Dana" };
  const where = (value: unknown, tool = "get_rows") => given(tool, { databaseId: "p_1", where: value })["where"];

  it("positive: a list stays, and one alone or written as text becomes one", () => {
    for (const tool of ["get_rows", "summarize_rows"]) for (const said of [[one], one, JSON.stringify(one), JSON.stringify([one])]) expect(where(said, tool)).toEqual([one]);
  });

  it("positive: takes other words for an operator", () => {
    const said = (operator: unknown) => (where([{ ...one, operator }]) as Array<{ operator: unknown }>)[0]!.operator;
    expect(["==", " Equals ", "is", "IS_NOT", "not", "<>", "before", "after", "gte", "is_empty", "is not empty"].map(said)).toEqual(["=", "=", "=", "!=", "!=", "!=", "<", ">", ">=", "empty", "not empty"]);
    expect(["=", "!=", "contains", "Contains", "like", "constructor", 7, null].map(said)).toEqual(["=", "!=", "contains", "contains", "like", "constructor", 7, null]);
    expect(where([7, null, { property: "Owner" }])).toEqual([7, null, { property: "Owner" }]);
  });

  it("negative: what is no condition is left, to be refused rather than read as every row", () => {
    for (const said of ["Owner = Dana", "{", "7", 7, { owner: "Dana" }]) expect(where(said)).toEqual(said);
  });

  it("edge cases: a blank is one left out, an empty list stays, and other tools' are untouched", () => {
    for (const said of ["", "None", null, undefined]) expect(given("get_rows", { databaseId: "p_1", where: said })["where"]).toBeUndefined();
    expect(where([])).toEqual([]);
    expect(where(one, "search")).toEqual(one);
  });
});

/** What a proposal on staging started with: "\nThis page is final." (decision 0178). */
describe("a line break written out at the start of a text", () => {
  const read = (markdown: string, tool = "append_to_page") => given(tool, { title: "T", markdown })["markdown"];

  it.each([
    [String.raw`\nThis page is final.`, "\nThis page is final."],
    [String.raw`\n\nThis page is final.`, "\n\nThis page is final."],
    [String.raw`\r\nThis page is final.\r\n`, "\nThis page is final.\n"],
    [String.raw`\\nThis page is final.`, "\nThis page is final."],
    [String.raw`  \nÉtat final`, "  \nÉtat final"],
    [String.raw`\n# final`, "\n# final"],
    [String.raw`\n**final**`, "\n**final**"],
    [String.raw`\n- Final`, "\n- Final"],
    [String.raw`\n- [ ] ask Dana`, "\n- [ ] ask Dana"],
    [String.raw`\n1. Final`, "\n1. Final"],
    [String.raw`\n“Final,” said Dana.`, "\n“Final,” said Dana."],
    [String.raw`\n✅ done`, "\n✅ done"],
    [String.raw`\nThis is final.\nand closed`, "\nThis is final.\nand closed"],
    [String.raw`\nPrint \n between.`, "\nPrint \\n between."],
    [String.raw`\nSplit on \n, then trim (\n) and use \n.`, "\nSplit on \\n, then trim (\\n) and use \\n."],
    [String.raw`\nDashboard is ready.`, "\nDashboard is ready."],
    [String.raw`\nRightarrows point.`, "\nRightarrows point."],
    [String.raw`\nThen $A \nRightarrow B$ and $C \nVdash D$ hold.`, "\nThen $A \\nRightarrow B$ and $C \\nVdash D$ hold."],
    [String.raw`\nSummary\nWe start in May`, "\nSummary\nWe start in May"],
    [String.raw`\n**Final**\n`, "\n**Final**\n"],
    [String.raw`\nDana\r\n`, "\nDana\n"],
    [String.raw`\n[The plan](https://a.test) is final.`, "\n[The plan](https://a.test) is final."],
    [String.raw`\n*Final* text`, "\n*Final* text"],
    [String.raw`\n(Final)`, "\n(Final)"],
    [String.raw`\n¿Qué?`, "\n¿Qué?"],
  ])("positive: is a real one: %s", (written, meant) => {
    for (const tool of ["append_to_page", "update_page", "create_page"]) expect(read(written, tool)).toBe(meant);
  });

  it.each([
    ["what the text is about", String.raw`\n is a line break.`],
    ["what the text is about, with a capital", String.raw`\n Makes a new line.`],
    ["the sign for one, in a list of signs", String.raw`\n- a new line`],
    ["a formula", String.raw`\neq means not equal`],
    ["a formula with a capital", String.raw`\nRightarrow means that it doesn't follow`],
    ["another such formula", String.raw`\nVdash B`],
    ["a folder", String.raw`\nNew\Files has it`],
    ["a folder on a server", String.raw`\\nTom\Files has it`],
    ["a folder whose next name starts with n", String.raw`\nTom\notes has it`],
    ["a pattern", String.raw`\n[A-Z]+ matches`],
    ["a sentence without spaces", String.raw`\n是换行符。`],
    ["code", "`\\nThis` prints a line"],
    ["quotes", String.raw`"\nThis" prints a line`],
    ["text that has real ones", "\\nThis\n\nis final."],
  ])("negative: stays in %s", (_, markdown) => {
    for (const tool of ["append_to_page", "create_page"]) expect(read(markdown, tool)).toBe(markdown);
  });

  it("edge cases: nothing after it, a small letter, and the same text read twice", () => {
    for (const markdown of [String.raw`\n`, String.raw`\n\n`, String.raw`\nthis is final`]) expect(read(markdown)).toBe(markdown);
    expect(read(String.raw`\nA`)).toBe("\nA");
    const once = read(String.raw`\nPrint \n between.`) as string;
    expect(read(once)).toBe(once);
    // A new page's title said again goes, though a break came before it.
    expect(given("create_page", { title: "Plan", markdown: String.raw`\n# Plan\nWe start` })["markdown"]).toBe("We start");
  });

  it("edge case: stays quick with very long text", () => {
    const from = performance.now();
    for (const long of ["\\n".repeat(100_000), " ".repeat(200_000), `\\nA${"a".repeat(200_000)}`, `\\n${"#".repeat(200_000)}`, `\\nA${"a".repeat(200_000)}\\`]) read(long);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

/** In a cell a line break is `<br>`; the breaks after the rows say nothing of those within one (decision 0207). */
describe("line breaks written out in a table's cells", () => {
  const table = (...cells: string[]) => `| A | B |\n| --- | --- |\n| ${cells.join(" | ")} |`;
  const read = (markdown: string, tool = "update_page") => given(tool, { title: "T", markdown })["markdown"];

  it("positive: become breaks in the cell, as seen in a calendar on staging", () => {
    for (const tool of ["append_to_page", "update_page", "create_page"]) expect(read(table(String.raw`1\nNew Year's Day`, "2"), tool)).toBe(table("1<br>New Year's Day", "2"));
  });

  it.each([
    [String.raw`One\nTwo\n\nThree`, "One<br>Two<br><br>Three"],
    [String.raw`1\r\nParty`, "1<br>Party"],
    [String.raw`1\n**Party**`, "1<br>**Party**"],
    [String.raw`1\n🎉`, "1<br>🎉"],
    [String.raw`1\n元日`, "1<br>元日"],
    [String.raw`Bring\n- milk`, "Bring<br>- milk"],
    [String.raw`1\n\tParty`, "1<br>Party"],
    [String.raw`1\n[Party](https://a.test)`, "1<br>[Party](https://a.test)"],
    ["1\\n`Party`", "1<br>`Party`"],
    [String.raw`1\n~~Party~~`, "1<br>~~Party~~"],
    [String.raw`a \| b\nThen`, String.raw`a \| b<br>Then`],
  ])("positive: %s", (written, meant) => {
    expect(read(table(written, "x"))).toBe(table(meant, "x"));
  });

  it("positive: one before a small letter goes with the others of its table", () => {
    expect(read(table(String.raw`1\nParty`, String.raw`2\nno school`))).toBe(table("1<br>Party", "2<br>no school"));
  });

  it.each([
    ["in code", "`a\\nB`"],
    ["in quotes", String.raw`"a\nB"`],
    ["in a folder's name", String.raw`C:\new\Notes`],
    ["in a folder on a server", String.raw`\\server\new`],
    ["in a formula", String.raw`$a \neq b$`],
    ["alone, as what the cell is about", String.raw`\n`],
    ["at the start", String.raw`\nA new line`],
    ["at the end", String.raw`A new line\n`],
    ["named with a space on both sides", String.raw`The \n Character`],
    ["in a folder without a drive", String.raw`docs\new`],
    ["in folders with capitals or figures", String.raw`C:\nVidia\Logs`],
    ["in a drive's first folder", String.raw`C:\n64`],
    ["in folders inside others", String.raw`src\nUnit\Tests`],
    ["on a server, before a capital", String.raw`\\srv\nAS\share`],
    ["in a pattern", String.raw`\s*\n+`],
    ["in a pattern's brackets", String.raw`[\n\r]+`],
    ["in a pattern's count", String.raw`a\n{2}X`],
    ["between slashes", String.raw`split(/\n/)`],
    ["in a folder of the person's", String.raw`~\notes`],
    ["in a folder above", String.raw`..\new`],
    ["in a folder that a name stands for", String.raw`%APPDATA%\npm`],
    ["alone, in the other form", String.raw`\r\n`],
    ["in a format", String.raw`Total: %d\nName: %s`],
    ["in code between three marks", "```a\\nB```"],
    ["escaped", String.raw`a\\nB`],
  ])("negative: stays %s, beside a cell whose break is made real", (_, cell) => {
    expect(read(table(cell, String.raw`1\nParty`))).toBe(table(cell, "1<br>Party"));
  });

  it("negative: stays where no break in the table is surely one", () => {
    expect(read(table(String.raw`some words\nmore words`, "x"))).toBe(table(String.raw`some words\nmore words`, "x"));
  });

  it("negative: stays outside the table, in a table in a block of code, and in lines that only look like one", () => {
    const around = String.raw`Write a\nB here.`;
    expect(read(`${around}\n\n${table(String.raw`1\nParty`, "x")}\n\n${around}`)).toBe(`${around}\n\n${table("1<br>Party", "x")}\n\n${around}`);
    for (const fence of ["```", "~~~~"]) {
      const code = `${fence}md\n${table(String.raw`1\nParty`, "x")}\n${fence}`;
      expect(read(code)).toBe(code);
      // And the table after the code is read again.
      expect(read(`${code}\n\n${table(String.raw`1\nParty`, "x")}`)).toBe(`${code}\n\n${table("1<br>Party", "x")}`);
    }
    const inside = `    ${table(String.raw`1\nParty`, "x").replaceAll("\n", "\n    ")}`;
    for (const code of [inside, `- Item\n\n      \`\`\`\n  ${inside}\n      \`\`\``]) expect(read(code)).toBe(code);
    expect(read("| A\\nB | C | D |\n|---|---|\n| 1 | 2 |")).toBe("| A\\nB | C | D |\n|---|---|\n| 1 | 2 |");
    for (const plain of [`a | ${String.raw`1\nParty`}\n\nText`, `a | ${String.raw`1\nParty`}\n---\nText`]) expect(read(plain)).toBe(plain);
  });

  it("edge cases: each table is judged by itself, and a heading's cells and a last line without an end count too", () => {
    const folders = table(String.raw`docs\new`, "x");
    expect(read(`${folders}\n\n${table(String.raw`1\nParty`, "x")}`)).toBe(`${folders}\n\n${table("1<br>Party", "x")}`);
    expect(read(`A\\nB | C\n:-: | -\n1 | 2`)).toBe("A<br>B | C\n:-: | -\n1 | 2");
    expect(read(`| A\\nB |\n|---|`)).toBe("| A<br>B |\n|---|");
    expect(read("| A |\r\n|---|\r\n| 1\\nParty |\r\n")).toBe("| A |\r\n|---|\r\n| 1<br>Party |\r\n");
  });

  it("edge cases: a very large table, and a code block that never ends, are read at once", () => {
    const rows = Array.from({ length: 5_000 }, () => String.raw`| 1\nParty | docs\new |`).join("\n");
    const started = performance.now();
    expect(read(`| A | B |\n|---|---|\n${rows}`)).toBe(`| A | B |\n|---|---|\n${rows.replaceAll(String.raw`1\nParty`, "1<br>Party")}`);
    expect(read(`| ${"- ".repeat(50_000)}\n| ${"- ".repeat(50_000)}x\n\\n`)).toContain("\\n");
    for (const cell of [`a${"\\n".repeat(50_000)}B`, "a\\nB".repeat(25_000), "Party on.\\n".repeat(10_000), "`a".repeat(50_000) + "\\nB", "\\n ".repeat(40_000)]) read(table(cell, "x"));
    read(`| A | B |\n${" ".repeat(200_000)}|x\n\\n`);
    expect(performance.now() - started).toBeLessThan(2_000);
    const open = `\`\`\`\n${table(String.raw`1\nParty`, "x")}`;
    expect(read(open)).toBe(open);
  });
});
