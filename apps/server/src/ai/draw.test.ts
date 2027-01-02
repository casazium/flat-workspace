import { describe, expect, it } from "vitest";
import { wrongMonths } from "./calendar.ts";
import { drawCalendar, MAX_NOTE, MAX_NOTES, otherDays, type PageBlock } from "./draw.ts";

/** A calendar drawn by the app (decision 0208). What chat does with one is in chat.test.ts. */
const TODAY = "2027-01-01";
const block = (markdown: string, i = 0): PageBlock => ({ id: `b_${i}`, hash: "0".repeat(16), type: markdown.startsWith("|") ? "table" : "paragraph", markdown });
const page = (title: string, ...texts: string[]) => ({ title, blocks: texts.map(block) });
const draw = (input: Record<string, unknown>, on: ReturnType<typeof page> | null = null, today = TODAY) => drawCalendar({ month: "2027-01", ...input }, on, today);
const WRONG = ["| Sun | Mon | Tue | Wed | Thu | Fri | Sat |", "| --- | --- | --- | --- | --- | --- | --- |", "| 1<br>New Year's Day | 2<br>Observed New Year's Day | 3 | 4 | 5 | 6 | 7 |", "| 8 | 9 | 10 | 11 | 12<br>**Dentist**<br>[Plan](fw-page:p_1) | 13 | 14 |", "| 15 | 16 | 17 | 18 | 19 | 20 | 21 |", "| 22 | 23 (MLK Day) | 24 | 25 | 26 | 27 | 28 |", "| 29 | 30 | 31 |  |  |  |  |"].join("\n");

describe("positive", () => {
  it("draws the month with every date in its place, and names the page by it", () => {
    const { title, markdown, instead } = draw({});
    expect(title).toBe("January 2027");
    expect(instead).toBeNull();
    expect(markdown).toBe(["| Sun | Mon | Tue | Wed | Thu | Fri | Sat |", "| --- | --- | --- | --- | --- | --- | --- |", "|  |  |  |  |  | 1 | 2 |", "| 3 | 4 | 5 | 6 | 7 | 8 | 9 |", "| 10 | 11 | 12 | 13 | 14 | 15 | 16 |", "| 17 | 18 | 19 | 20 | 21 | 22 | 23 |", "| 24 | 25 | 26 | 27 | 28 | 29 | 30 |", "| 31 |  |  |  |  |  |  |"].join("\n"));
  });

  it("is right for every month of many years, from Sunday or Monday", () => {
    for (let year = 1999; year <= 2031; year++) {
      for (const weekStart of ["Sunday", "Monday"]) {
        const { markdown } = draw({ month: `${year}-01`, months: 12, weekStart });
        expect(markdown.match(/^## /gm)).toHaveLength(12);
        expect(wrongMonths("", markdown, TODAY)).toEqual([]);
        for (let m = 0; m < 12; m++) expect(markdown.split(/^## .*$/m)[m + 1]!.match(/\| \d+/g)).toHaveLength(new Date(Date.UTC(year, m + 1, 0)).getUTCDate());
      }
    }
  });

  it("puts the holidays and notes on their days, and tells of each with its weekday", () => {
    const { markdown, holds } = draw({ holidays: "US", notes: [{ date: "2027-01-18", text: "Office closed" }, { date: "third Monday", text: "No stand-up" }, { date: "every Friday", text: "Lunch" }, { date: "last Friday", text: "Demo" }, { date: 12, text: "Dentist" }, { date: "Jan 13", text: "Call" }] });
    for (const cell of ["| 1<br>New Year's Day<br>Lunch |", "| 18<br>Martin Luther King Jr. Day<br>Office closed<br>No stand-up |", "| 29<br>Lunch<br>Demo |", "| 12<br>Dentist |", "| 13<br>Call |"]) expect(markdown).toContain(cell);
    expect(markdown.match(/Lunch/g)).toHaveLength(5);
    expect(holds).toContain("Monday 2027-01-18 Martin Luther King Jr. Day");
    expect(holds).toContain("Friday 2027-01-08 Lunch");
  });

  it("draws the page's own calendar again in its place: notes stay with their marks, and holidays move to their days", () => {
    const { markdown, instead } = draw({ holidays: "US", notes: [{ date: "2027-01-20", text: "Review" }] }, page("January 2027 Calendar", "Our month", WRONG, "More"));
    expect(instead?.id).toBe("b_1");
    expect(markdown).not.toContain("## ");
    for (const cell of ["| 1<br>New Year's Day |", "| 12<br>**Dentist**<br>[Plan](fw-page:p_1) |", "| 18<br>Martin Luther King Jr. Day |", "| 20<br>Review |", "| 2 |", "| 23 |"]) expect(markdown).toContain(cell);
    // Without the holidays, all of it stays where it was.
    const plain = draw({}, page("January 2027 Calendar", WRONG)).markdown;
    expect(plain).toContain("| 23<br>MLK Day |");
  });

  it("draws in another language, and keeps the headings of a calendar that is there", () => {
    const { title, markdown } = draw({ language: "es", weekStart: "Monday", month: "2027-03" });
    expect(title).toBe("Marzo de 2027");
    expect(markdown.split("\n")[0]).toBe("| lun | mar | mié | jue | vie | sáb | dom |");
    expect(markdown.split("\n")[2]).toBe("| 1 | 2 | 3 | 4 | 5 | 6 | 7 |");
    const there = (input: Record<string, unknown>) => draw(input, page("January 2027", WRONG.replace("| Sun |", "| **Sunday** |").replace("| --- | --- |", "| :-: | ---: |"))).markdown.split("\n").slice(0, 2);
    expect(there({})).toEqual(["| **Sunday** | Mon | Tue | Wed | Thu | Fri | Sat |", "| :-: | ---: | --- | --- | --- | --- | --- |"]);
    expect(there({ weekStart: "Monday" })).toEqual(["| Mon | Tue | Wed | Thu | Fri | Sat | **Sunday** |", "| ---: | --- | --- | --- | --- | --- | :-: |"]);
  });
});

describe("negative", () => {
  it.each([
    [{ month: undefined }, "month:"],
    [{ month: "2027-13" }, "month:"],
    [{ month: "soon" }, "month:"],
    [{ month: "1899-12" }, "a year from 1900"],
    [{ month: "2100-12", months: 2 }, "none after 2100"],
    [{ months: 0 }, "from 1 to 12"],
    [{ months: 13 }, "from 1 to 12"],
    [{ months: 1.5 }, "from 1 to 12"],
    [{ holidays: "DE" }, 'only "US" is known'],
    [{ holidays: "US", month: "1985-01" }, "known from 1986"],
    [{ language: "no such language" }, "language:"],
    [{ notes: "Dentist on the 12th" }, "notes: a list"],
    [{ notes: 3 }, "notes: a list"],
    [{ notes: [{ date: "2027-01-12" }] }, "number 1 needs a date and a text"],
    [{ notes: [{ date: "2027-01-12", text: "a" }, { text: "b" }] }, "number 2 needs a date and a text"],
    [{ notes: ["Dentist"] }, "number 1 needs"],
    [{ notes: [{ date: "2027-02-30", text: "x" }] }, "isn't a date"],
    [{ notes: [{ date: "third Blursday", text: "x" }] }, "isn't a date"],
    [{ notes: [{ date: "32", text: "x" }] }, "isn't a date"],
    [{ notes: [{ date: "2027-02-12", text: "x" }] }, `"2027-02-12" isn't in January 2027`],
    [{ notes: [{ date: "Feb 12", text: "x" }] }, "isn't in January 2027"],
    [{ notes: [{ date: "2028-04-12", text: "x" }], months: 3 }, "isn't in the months from January 2027"],
    [{ notes: [{ date: "first Monday of February", text: "x" }] }, "isn't in January 2027"],
    [{ notes: [{ date: "first Monday in January 2028", text: "x" }] }, "isn't in January 2027"],
    [{ notes: [{ date: "last Friday of the quarter", text: "x" }] }, "isn't a date"],
    [{ month: "2027-02", notes: [{ date: "fifth Monday", text: "x" }] }, "isn't in February 2027"],
    [{ notes: [{ date: "1", text: "x".repeat(MAX_NOTE + 1) }] }, "longer than"],
    [{ notes: Array(MAX_NOTES + 1).fill({ date: "1", text: "x" }) }, "at most"],
  ])("refuses %j, saying what to mend", (input, says) => {
    expect(() => draw(input)).toThrow(says);
  });

  it("doesn't draw again a calendar with words outside its days, which would be lost", () => {
    for (const on of [WRONG.replace("| 30 |", "| Party |"), WRONG.replace("31 |  |", "31 | 1<br>Next month |"), WRONG.split("\n").map((l, i) => `| ${["Wk", "---", "53", "1", "2", "3", "4"][i]} ${l}`).join("\n")]) expect(() => draw({}, page("January 2027", on))).toThrow("can't be drawn again");
  });

  it("leaves a page's other tables and months alone, and goes after them", () => {
    for (const on of [page("January 2026", WRONG), page("February 2027", WRONG), page("Notes", WRONG), page("January 2027", "| Name | Age |\n| --- | --- |\n| Ann | 3 |"), page("January 2027", "| Mon | Tue | Wed | Thu | Fri |\n| --- | --- | --- | --- | --- |\n| Gym | 5 km run | | Rest | 9:30 swim |")]) {
      const { instead, markdown } = draw({}, on);
      expect(instead).toBeNull();
      expect(markdown.startsWith("## January 2027\n\n|")).toBe(true);
    }
  });
});

/** What someone wrote is never lost, moved or changed without a word (decision 0208). */
describe("a calendar drawn again", () => {
  const right = draw({}).markdown;
  const on = (cell: string, title = "January 2027") => page(title, right.replace("| 12 |", `| ${cell} |`));
  const again = (cell: string, input: Record<string, unknown> = {}) => draw(input, on(cell)).markdown.split("\n").find((l) => l.startsWith("| 10 "))!.split(/(?<!\\)\| /)[3]!.trim();

  it.each(["12<br>C++<br>C#", "12<br>(Ann) lunch (Bob)", "12<br>a<br><br>b", "12<br>Meeting<br>Meeting", "**12**<br>x", "~~12~~", "12<br>June visits", "12<br>Mar Vista trip", "12<br>20 eggs", "12<br>**Dentist**<br>[Plan](fw-page:p_1) `a \\| b`", "12<br>\\*x\\* \\[y", "12<br>🎂"])("positive: %s stays as it is", (cell) => {
    expect(again(cell)).toBe(cell);
  });

  it.each([["12 Dentist", "12<br>Dentist"], ["12 Jan's birthday", "12<br>Jan's birthday"], ["Jan 12 Call", "12<br>Call"], ["12 (Dentist)", "12<br>Dentist"], ["12 (Ann) and (Bob)", "12<br>(Ann) and (Bob)"], ["**12** Dentist<br>Call", "**12**<br>Dentist<br>Call"], ["12: Dentist", "12<br>Dentist"]])("positive: the words of %j go under the number, whole", (cell, drawn) => {
    expect(again(cell)).toBe(drawn);
  });

  it("positive: a day in May has its May Day", () => {
    const may = draw({ month: "2027-05" }).markdown.replace("| 1 |", "| 1 May Day |");
    expect(draw({ month: "2027-05" }, page("May 2027", may)).markdown).toContain("| 1<br>May Day |");
  });

  it.each(["**12 Dentist**", "[12 Dentist](https://x.test/a)", "🎂 12", "12Dentist", "<u>12</u> x", "40 people", "Party"])("negative: %s can't be told to be a date and a note, so it is refused", (cell) => {
    expect(() => draw({}, on(cell))).toThrow("can't be drawn again");
  });

  it("negative: a number out of its turn is no date, and a column of its own isn't left out", () => {
    for (const table of [right.replace("| 31 |  |", "| 31 | 20 eggs to buy |"), right.replace("|  |  |  |  |  | 1 |", "| 9 people |  |  |  |  | 1 |"), right.replace("| 12 |", "| 11 |")]) expect(() => draw({}, page("January 2027", table))).toThrow("can't be drawn again");
    const five = ["| Mon | Tue | Wed | Thu | Fri | Ann's shifts |", "| --- | --- | --- | --- | --- | --- |", "|  |  |  |  | 1 |  |", ...[4, 11, 18, 25].map((d) => `| ${[d, d + 1, d + 2, d + 3, d + 4].join(" | ")} |  |`)].join("\n");
    expect(() => draw({}, page("January 2027", five))).toThrow("Ann's shifts");
  });

  it("edge case: a holiday goes only where the app puts the same one in that month", () => {
    const kept = (month: string, title: string, day: number, name: string) => draw({ month, holidays: "US" }, page(title, draw({ month }).markdown.replace(`| ${day} |`, `| ${day}<br>${name} |`))).markdown;
    expect(kept("2027-09", "September 2027", 16, "Independence Day")).toContain("| 16<br>Independence Day |");
    expect(kept("2027-10", "October 2027", 11, "Thanksgiving")).toContain("| 11<br>Columbus Day<br>Thanksgiving |");
    expect(kept("2019-06", "June 2019", 19, "Juneteenth")).toContain("| 19<br>Juneteenth |");
    expect(kept("2027-11", "November 2027", 24, "Thanksgiving Day")).toContain("| 24 | 25<br>Thanksgiving |");
    expect(draw({ month: "2027-10", holidays: "US", notes: [{ date: "11", text: "Thanksgiving" }] }).markdown).toContain("| 11<br>Columbus Day<br>Thanksgiving |");
  });

  it("edge case: the app's own in another language is found, also when the language isn't said", () => {
    for (const language of ["es", "fr", "de", "pl", "ru", "ja"]) {
      const first = draw({ language, months: 2 }).markdown.split("\n\n");
      for (const input of [{ language }, {}]) {
        const { instead, markdown } = draw({ month: "2027-02", notes: [{ date: "12", text: "x" }], ...input }, page("Plan", ...first));
        expect(instead?.id, language).toBe("b_3");
        expect(markdown.split("\n")[0]).toBe(first[3]!.split("\n")[0]);
      }
    }
  });

  it("edge case: words above it that name another month don't hide it, where its dates show which it is", () => {
    for (const above of [["See also February."], ["Back in December 2026 we planned this."], ["## January 2027", "The May trip is on it."]]) {
      expect(draw({}, page("January 2027", ...above, right)).instead?.id).toBe(`b_${above.length}`);
      expect(draw({ month: "2027-05" }, page("January 2027", ...above, right)).instead).toBeNull();
      expect(draw({}, page("January 2027", ...above, WRONG)).instead).toBeNull();
    }
    const beside = right.replace("|  |  |  |  |  | 1 |", "| 27 | 28 | 29 | 30 | 31 | 1 |").replace("| 31 |  |  |", "| 31 | 1 | 2 |");
    expect(draw({}, page("January", beside)).markdown).toBe(right);
  });

  it("edge case: every month in close languages is found, and many tables take no time", () => {
    for (const language of ["nb", "sv", "da", "ca", "ar", "zh-TW", "hr"]) for (let m = 1; m <= 12; m++) {
      const month = `2027-${String(m).padStart(2, "0")}`;
      expect(draw({ month }, page("Plan", ...draw({ month, language, title: "x" }).markdown.split("\n\n"))).instead, `${language} ${month}`).not.toBeNull();
    }
    // The fastest of five: a busy machine can hold up one try, and work that grew too much is slow in all of them.
    let fastest = Infinity;
    for (let tries = 0; tries < 5 && fastest >= 700; tries++) {
      const started = performance.now();
      draw({}, page("Plan", ...Array(300).fill("| Name | Age |\n| --- | --- |\n| Ann | 3 |")));
      draw({}, on(`12<br>${".".repeat(50_000)}x`));
      fastest = Math.min(fastest, performance.now() - started);
    }
    expect(fastest).toBeLessThan(700);
  });

  it("edge case: several months aren't added beside one that is there, and another year's stays", () => {
    expect(() => draw({ months: 3 }, page("January 2027", right))).toThrow("a calendar of January 2027 already");
    const before = draw({ month: "2026-01" }).markdown;
    expect(draw({}, page("January", before)).instead).toBeNull();
    expect(draw({ month: "2026-01" }, page("January", before)).instead).not.toBeNull();
    // Wrong in every year, it is put right.
    expect(draw({}, page("January", WRONG)).instead).not.toBeNull();
  });

  it("edge case: a rule may name the month, or several", () => {
    const { markdown } = draw({ months: 3, notes: [{ date: "first Monday of february", text: "A" }, { date: "Last Friday in January and March 2027", text: "B" }, { date: "every Sunday of the month", text: "C" }] });
    expect([markdown.match(/<br>A/g)?.length, markdown.match(/<br>B/g)?.length, markdown.match(/<br>C/g)?.length]).toEqual([1, 2, 13]);
  });

  it("edge case: long input takes no time", () => {
    const started = performance.now();
    const long = `${" ".repeat(200_000)}x`;
    draw({ title: long });
    expect(() => draw({ notes: [{ date: long, text: "x" }] })).toThrow("isn't a date");
    expect(() => draw({}, on(`12${" ".repeat(50_000)}${"*".repeat(50_000)}`))).not.toThrow();
    for (const c of ["[", "*", "`", "\\", "|"]) draw({ notes: Array(MAX_NOTES).fill({ date: "1", text: c.repeat(MAX_NOTE) }) });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("edge cases", () => {
  it("reads a month in words, and without a year as the one to come", () => {
    for (const month of ["January 2027", "Jan 2027", "2027-1", "2027-01-15", "January"]) expect(draw({ month }).title).toBe("January 2027");
    expect(draw({ month: "May" }, null, "2027-06-01").title).toBe("May 2028");
  });

  it("takes blank fields for ones left out, and notes as small models write them", () => {
    const blank = draw({ months: "", title: " ", holidays: "none", language: "", weekStart: "", notes: "" });
    expect(blank).toEqual(draw({}));
    const meant = draw({ notes: [{ date: "2027-01-12", text: "Dentist" }] }).markdown;
    for (const notes of ['[{"date":"2027-01-12","text":"Dentist"}]', { date: "2027-01-12", text: "Dentist" }, { "2027-01-12": "Dentist" }, [{ rule: "2027-01-12", text: "Dentist" }], [{ date: "", rule: "second Tuesday", text: "Dentist" }]]) expect(draw({ notes }).markdown).toBe(meant);
    expect(draw({ notes: null }).markdown).toBe(draw({}).markdown);
  });

  it("keeps a note inside its cell, whatever is in it", () => {
    const { markdown } = draw({ notes: [{ date: "1", text: "a | b\nc\\nd" }, { date: "2", text: "ends in \\" }, { date: "3", text: "a \\| b" }] });
    expect(markdown).toContain("| 1<br>a \\| b<br>c<br>d | 2<br>ends in \\\\ |");
    expect(markdown).toContain("| 3<br>a \\| b |");
  });

  it("keeps a web address as it is, and words that are marked, and no other sign", () => {
    const cell = (text: string) => draw({ notes: [{ date: "1", text }] }).markdown.split("\n")[2]!.split("<br>")[1]!.split(/(?<!\\) \| /)[0]!;
    for (const text of ["Call https://x.test/a_b?c=1&d=2", "[Form](https://x.test/a_b?c=1)", "**a b** ~~off~~ _it_ *on* `x_y`", "a = b", "a\\*b"]) expect(cell(text)).toBe(text);
    for (const [text, drawn] of [["Room 5*3*2", "Room 5\\*3\\*2"], ["snake_case_name", "snake\\_case\\_name"], ["a == b", "a \\=\\= b"], ["https://x.test/a|b", "https://x.test/a\\|b"], ["** a", "\\*\\* a"]]) expect(cell(text!)).toBe(drawn);
  });

  it("puts a note once on a day, and a holiday given as a note only where it belongs", () => {
    const { markdown } = draw({ holidays: "us", notes: [{ date: "2027-01-16", text: "MLK Day" }, { date: "1", text: "Party!" }, { date: "1", text: "party" }, { date: "1", text: "🎉" }, { date: "1", text: "🎈" }] });
    expect(markdown).toContain("| 16 |");
    expect(markdown).toContain("| 1<br>New Year's Day<br>Party!<br>🎉<br>🎈 |");
  });

  it("drawn twice is the same", () => {
    const input = { holidays: "US", notes: [{ date: "12", text: "Dentist (Dr. Ann)" }, { date: "13", text: "3 people" }] };
    const first = draw(input).markdown;
    expect(draw(input, page("January 2027", first)).markdown).toBe(first);
    expect(draw({}, page("January 2027", first)).markdown).toBe(first);
  });

  it("finds the month among several on a page, by the heading above it, and reads other ways to write a date", () => {
    const year = draw({ months: 3 }).markdown.split("\n\n");
    expect(draw({ month: "2027-03" }, page("2027", ...year)).instead?.id).toBe("b_5");
    // With the days of the months beside it, which are left out.
    const other = ["| Mon | Tue | Wed | Thu | Fri | Sat | Sun |", "| --- | --- | --- | --- | --- | --- | --- |", "| Dec 28 | 29 | 30 | 31 | **1** | 2 | 3 |", "| 2027-01-04<br>A | Jan 5<br>B | 6 Jan<br>C | 7th D | 8. E | 9 | 10 |", ...[11, 18].map((d) => `| ${Array.from({ length: 7 }, (_, i) => d + i).join(" | ")} |`), "| 25 | 26 | 27 | 28 | 29 | 30 | 31 |", "| 1 | 2 | 3 |  |  |  |  |"].join("\n");
    const { markdown, instead } = draw({}, page("January 2027", other.replace("8. E", "8\\. E")));
    expect(instead).not.toBeNull();
    expect(markdown.split("\n")[3]).toBe("| 4<br>A | 5<br>B | 6<br>C | 7<br>D | 8<br>E | 9 | 10 |");
  });

  it("goes over into the next year, and gives working days a whole week", () => {
    const { title, markdown } = draw({ month: "2027-12", months: 2, holidays: "US" });
    expect(title).toBe("December 2027 – January 2028");
    expect(markdown).toContain("| 31<br>New Year's Day (observed) |");
    expect(markdown).toContain("## January 2028");
    const work = ["| Mon | Tue | Wed | Thu | Fri |", "| --- | --- | --- | --- | --- |", "|  |  |  |  | 1<br>Off |", ...[4, 11, 18, 25].map((d) => `| ${[d, d + 1, d + 2, d + 3, d + 4].join(" | ")} |`)].join("\n");
    expect(draw({}, page("January 2027", work)).markdown).toContain("| 1<br>Off | 2 |");
  });

  it("tells of at most 40 things, and draws a year full of notes at once", () => {
    const started = performance.now();
    const { holds } = draw({ months: 12, notes: Array.from({ length: MAX_NOTES }, (_, i) => ({ date: "every day".replace("day", "Monday"), text: `${i} ${"\\n|".repeat(60)}` })) });
    expect(holds).toContain("; and more");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

/** Told of the first Monday, a small model works out its date, and gives a Sunday's. */
describe("notes on other weekdays than the person named", () => {
  const FRIDAYS = "put lunch on every Friday";

  it("positive: says which day was said and which was given, and how to give the rule", () => {
    const says = otherDays([{ date: "2027-01-06", text: "Lunch" }, { date: "2027-01-13", text: "Lunch" }], FRIDAYS);
    expect(says).toContain("the person said Friday, and 2027-01-06 is a Wednesday");
    expect(says).toContain('"every Friday"');
    for (const said of ["the FIRST MONDAY", "on mondays"]) expect(otherDays([{ date: "2027-02-07", text: "x" }], said)).toContain("the person said Monday");
  });

  it("negative: nothing where a note is on such a day, is given by a rule, or no weekday was said", () => {
    for (const [notes, said] of [[[{ date: "2027-01-08", text: "x" }], FRIDAYS], [[{ date: "every Friday", text: "x" }], FRIDAYS], [[{ date: "2027-01-06", text: "x" }, { date: "2027-01-08", text: "y" }], FRIDAYS], [[{ date: "2027-01-06", text: "x" }], "put lunch on the 6th"], [[{ date: "2027-01-06", text: "x" }], "what a sunny fringe"]] as const) expect(otherDays(notes, said)).toBeNull();
  });

  it("edge cases: no notes, a date there isn't, and two days said", () => {
    for (const notes of [undefined, "", [], [{ date: "2027-13-45", text: "x" }]]) expect(otherDays(notes, FRIDAYS)).toBeNull();
    expect(otherDays([{ date: "2027-01-06", text: "x" }], "Mondays and Fridays")).toContain("Monday and Friday");
    expect(() => otherDays("lunch", FRIDAYS)).toThrow("notes:");
  });
});
