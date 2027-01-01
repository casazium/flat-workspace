import { describe, expect, it } from "vitest";
import { wrongMonths } from "./calendar.ts";

/** A month drawn as a table against the real one (decision 0207). What chat does with it is in chat.test.ts. */
const TODAY = "2027-01-01";
const SUNDAY_FIRST = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** A month whose first day is put under the `start`th heading. */
const month = (start: number, days: number, { header = SUNDAY_FIRST, cell = String as (day: number) => string } = {}) => {
  const cells = [...Array.from({ length: start }, () => ""), ...Array.from({ length: days }, (_, i) => cell(i + 1))];
  while (cells.length % 7 !== 0) cells.push("");
  const rows = Array.from({ length: cells.length / 7 }, (_, i) => `| ${cells.slice(i * 7, i * 7 + 7).join(" | ")} |`);
  return [`| ${header.join(" | ")} |`, "|---|---|---|---|---|---|---|", ...rows].join("\n");
};
/** All that is said of a text's months; null when nothing is wrong. */
const problem = (title: string, markdown: string, today = TODAY) => wrongMonths(title, markdown, today).map((w) => w.says).join("\n\n") || null;
const list = (...rows: string[]) => ["| Date | Day | Holiday |", "|---|---|---|", ...rows].join("\n");
/** The layout a problem shows. */
const shown = (said: string | null) => said!.split("\n\n")[1]!;

describe("positive", () => {
  it("finds the calendar from staging, and shows the month as it is", () => {
    const said = problem("January 2027 Calendar", month(0, 31, { cell: (d) => (d === 1 ? "1<br>New Year's Day" : d === 23 ? "23<br>MLK Day" : `${d}`) }));
    expect(said).toContain("January 1, 2027 is a Friday, and the month has 31 days");
    expect(shown(said).split("\n").slice(2)).toEqual(["|  |  |  |  |  | 1 | 2 |", "| 3 | 4 | 5 | 6 | 7 | 8 | 9 |", "| 10 | 11 | 12 | 13 | 14 | 15 | 16 |", "| 17 | 18 | 19 | 20 | 21 | 22 | 23 |", "| 24 | 25 | 26 | 27 | 28 | 29 | 30 |", "| 31 |  |  |  |  |  |  |"]);
  });

  it("leaves a right one alone, and its own layout is right for every month of some years", () => {
    expect(problem("January 2027", month(5, 31))).toBeNull();
    const names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    for (const year of [1900, 2000, 2024, 2026, 2027]) {
      for (const [m, name] of names.entries()) {
        const [first, days] = [new Date(Date.UTC(year, m, 1)).getUTCDay(), new Date(Date.UTC(year, m + 1, 0)).getUTCDate()];
        expect(problem(`${name} ${year}`, month(first, days))).toBeNull();
        const said = problem(`${name} ${year}`, month((first + 1) % 7, days));
        expect(problem(`${name} ${year}`, shown(said))).toBeNull();
        expect(shown(said)).toBe(month(first, days).replaceAll("---", " --- ").replace(/^\|(?: --- \|)+$/m, `| ${Array(7).fill("---").join(" | ")} |`));
      }
    }
  });

  it.each([
    ["whole names", ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]],
    ["two letters", ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]],
    ["one letter", ["S", "M", "T", "W", "T", "F", "S"]],
    ["one letter or two", ["Su", "M", "T", "W", "Th", "F", "Sa"]],
    ["with emoji", ["☀️ Sun", "Mon", "Tue", "Weds", "Thur", "Fri", "Sat"]],
    ["other short names, in bold", ["**Sun.**", "**Mon.**", "**Tues.**", "**Wed.**", "**Thurs.**", "**Fri.**", "**Sat.**"]],
  ])("reads headings that are %s", (_, header) => {
    expect(problem("January 2027", month(0, 31, { header }))).not.toBeNull();
    expect(problem("January 2027", month(5, 31, { header }))).toBeNull();
  });

  it("reads weeks that begin on Monday, and answers in the same", () => {
    for (const header of [["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], ["M", "T", "W", "T", "F", "S", "S"]]) {
      expect(problem("January 2027", month(4, 31, { header }))).toBeNull();
      expect(shown(problem("January 2027", month(5, 31, { header }))).split("\n")[2]).toBe("|  |  |  |  | 1 | 2 | 3 |");
    }
  });

  it("goes by the heading above a table before the title, for each of several months", () => {
    const text = (february: number) => `## January 2027\n\n${month(5, 31)}\n\n**February 2027**\n\nNotes | here\n\n${month(february, 28)}`;
    expect(problem("Calendar 2027", text(1))).toBeNull();
    expect(problem("Calendar 2027", text(3))).toContain("February 1, 2027 is a Monday, and the month has 28 days");
  });

  it.each(["January 2027", "January 2027\n===", "*January 2027*", "***January 2027***", "**January 2027** calendar:", "january 2027"])("reads the month from the line %j above it", (line) => {
    expect(problem("Calendar", `${line}\n\n${month(0, 31)}`)).not.toBeNull();
    expect(problem("Calendar for June 2027", `${line}\n\n${month(5, 31)}`)).toBeNull();
  });

  it("tells of every wrong month at once, each by its name", () => {
    const text = `## January 2027\n${month(0, 31)}\n## February 2027\n${month(1, 28)}\n## March 2027\n${month(0, 31)}`;
    expect(wrongMonths("Calendar", text, TODAY).map((w) => w.month)).toEqual(["January 2027", "March 2027"]);
  });

  it("finds a list whose dates have the wrong weekdays, as a model wrote it, and shows the month", () => {
    const said = problem("January 2027 Calendar", list("| Jan 1 2027 | Sunday | New Year's Day |", "| Jan 16 2027 | Monday | Martin Luther King Jr. Day |", "| Jan 20 2027 | Wednesday | Right |"));
    expect(said).toContain("January 1, 2027 is a Friday, not a Sunday. January 16, 2027 is a Saturday, not a Monday. January 1, 2027 is a Friday, and the month has 31 days.");
    expect(said).not.toContain("January 20");
    expect(shown(said)).toBe(month(5, 31).replace(/^\|(?:---\|)+$/m, `| ${Array(7).fill("---").join(" | ")} |`).replace("| 31 |  |", "| 31 |  |"));
    expect(problem("Holidays", list("| February 30, 2027 | Tue | x |"))).toContain("There is no February 30, 2027.");
  });

  it.each(["January 18, 2027", "Jan 18 2027", "18 January 2027", "2027-01-18", "January 18th, 2027", "**Jan. 18**", "January 18"])("reads the date %s in a list", (date) => {
    expect(problem("Holidays 2027", list(`| ${date} | Monday | MLK Day |`))).toBeNull();
    expect(problem("Holidays 2027", list(`| ${date} | Tues | MLK Day |`))).toContain("January 18, 2027 is a Monday, not a Tuesday.");
  });

  it.each(["- Presidents Day – February DD, 2027 (WW)", "**WW, February DD, 2027**: closed", "WW DD February 2027", "Due Feb DDth, 2027 - WW", "Feb. DD 2027, WW"])("finds a wrong weekday beside a whole date: %s", (text) => {
    const on = (day: number, weekday: string) => problem("Holidays", text.replace("DD", `${day}`).replace("WW", weekday));
    for (const weekday of ["Monday", "Mon"]) {
      expect(on(15, weekday)).toBeNull();
      expect(on(20, weekday)).toContain("February 20, 2027 is a Saturday, not a Monday.");
    }
  });

  it("reads dates written with their month, an ending or marks", () => {
    for (const cell of [(d: number) => `Jan ${d}`, (d: number) => `${d} Jan`, (d: number) => `**${d}**`, (d: number) => `${d}${d === 1 ? "st" : "th"} off`, (d: number) => `(${d})`, (d: number) => `[${d}](https://a.test)`, (d: number) => `<b>${d}</b>`, (d: number) => `📅 ${d}`, (d: number) => `2027-01-${String(d).padStart(2, "0")}`]) {
      expect(problem("January 2027", month(0, 31, { cell }))).not.toBeNull();
      expect(problem("January 2027", month(5, 31, { cell }))).toBeNull();
    }
  });
});

describe("negative", () => {
  it("leaves alone what isn't one month's calendar", () => {
    const wrong = month(0, 31);
    for (const [title, markdown] of [
      ["Calendar", wrong],
      ["January and March 2027", wrong],
      ["We may meet in 2027", wrong],
      ["January 2027", ""],
      ["January 2027", "Just text | with a mark"],
      ["January 2027", "| Name | Age |\n|---|---|\n| 1 | 2 |"],
      ["January 2027", `\`\`\`\n${wrong}\n\`\`\``],
      ["January 2027 shifts", "| Mon | Tue | Wed | Thu | Fri |\n|---|---|---|---|---|\n| 8 am | 9:30 | 10% | 7 hours | 8-5 |\n| 8 | 8 | 8 | 6 | 4 |\n| 7 | 8 | 8 | 8 | 3 |\n| 8 | 7 | 9 | 8 | 4 |"],
      ["January 2027 week", "| Sun | Mon | Tue | Wed | Thu | Fri | Sat |\n|---|---|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 | 6 | 7 |"],
    ] as const) expect(problem(title, markdown)).toBeNull();
  });

  it("finds one day out of place, and one too many", () => {
    expect(problem("January 2027", month(5, 31).replace("| 12 | 13 |", "| 13 |  |"))).not.toBeNull();
    expect(problem("February 2027", month(1, 30))).not.toBeNull();
  });

  it("leaves alone right months with a date left out, words in its place, or other numbers in a row between", () => {
    const right = month(5, 31);
    for (const text of ["", "MLK Day", "MLK Day 18", "–", "Off"]) expect(problem("January 2027", right.replace("| 18 |", `| ${text} |`))).toBeNull();
    expect(problem("January 2027", right.replace("| 10 | 11", "|  | 3 people |  |  |  |  |  |\n| 10 | 11"))).toBeNull();
    expect(problem("January 2027", month(5, 31, { cell: (d) => ([0, 6].includes((d + 4) % 7) ? "Off" : `${d}`) }))).toBeNull();
  });

  it("leaves alone counts, trackers and rooms, whose numbers don't run through a month", () => {
    const days = "| Habit | Mon | Tue | Wed | Thu | Fri | Sat | Sun |\n|---|---|---|---|---|---|---|---|";
    for (const rows of [["Walk", "Read", "Cook"].map((h) => `| ${h} | 1 | 1 | 1 | 1 | 1 | 1 | 1 |`), ["Walk", "Read", "Cook"].map((h) => `| ${h} | 1 | 2 | 3 | 4 | 5 | 6 | 7 |`)]) expect(problem("January 2027", `${days}\n${rows.join("\n")}`)).toBeNull();
  });

  it.each(["Date | Observed", "Week of | Meeting day", "Starts | Every", "Order by | Delivered", "Date | Meets"])("leaves a list headed %s alone: its weekday isn't the date's", (heads) => {
    expect(problem("2027", `| ${heads} |\n|---|---|\n| Dec 25, 2027 | Friday |`)).toBeNull();
  });

  it("leaves alone right working days with what was done in a row between", () => {
    const work = ["| Mon | Tue | Wed | Thu | Fri |", "|---|---|---|---|---|", "|  |  |  |  | 1 |", ...[4, 11, 18, 25].map((d) => `| ${[d, d + 1, d + 2, d + 3, d + 4].join(" | ")} |`)];
    for (const cell of ["10 km run", "3 miles", "2 interviews"]) expect(problem("January 2027", [...work.slice(0, 4), `| ${cell} |  |  |  |  |`, ...work.slice(4)].join("\n"))).toBeNull();
  });

  it("doesn't take the title's month where a line names another", () => {
    for (const line of ["The calendar for February 2027 is below.", "<h2>February 2027</h2>"]) expect(problem("January 2027 review", `${line}\n\n${month(1, 28)}`)).toBeNull();
  });

  it("leaves alone dates in a sentence that have no weekday right beside them, or no year, or are in code", () => {
    for (const text of ["January 16, 2027 is not a Monday", "On January 16, 2027. Monday we rest", "January 16 (Monday)", "Jan 99, 2027 (Monday)", "January 16, 2027 (Mondays off)", "```\nJanuary 16, 2027 (Monday)\n```"]) expect(problem("2027", text)).toBeNull();
  });

  it("doesn't take a month from words that don't say which", () => {
    const first = `## January 2027\n\n${month(5, 31)}`;
    const february = month(1, 28);
    for (const between of ["## Next month", "## Februar 2027", "And so February goes on:"]) expect(problem("January 2027", `${first}\n\n${between}\n\n${february}`)).toBeNull();
    expect(problem("january", month(0, 31))).toBeNull();
  });
});

describe("edge cases", () => {
  it("takes a month without a year for this year's or the next's, and answers with the one to come", () => {
    // May 1 is a Saturday in 2027 and a Monday in 2028.
    for (const start of [6, 1]) expect(problem("May", month(start, 31))).toBeNull();
    expect(problem("May", month(3, 31))).toContain("May 1, 2027");
    expect(problem("May", month(3, 31), "2027-06-01")).toContain("May 1, 2028");
    expect(problem("January", month(0, 31), "2026-12-31")).toContain("January 1, 2027");
  });

  it("takes a month that is just past for last year's, too", () => {
    expect(problem("December", month(2, 31))).toBeNull();
    expect(problem("December", month(3, 31))).toBeNull();
    expect(problem("December", month(0, 31))).toContain("December 1, 2027");
  });

  it("takes the year from a heading further up", () => {
    expect(problem("Calendar", `# 2029\n## January\n${month(1, 31)}`)).toBeNull();
    expect(problem("Calendar", `# 2029\n## January\n${month(5, 31)}`)).toContain("January 1, 2029");
  });

  it("leaves a list alone where a row has two dates, no weekday, or no date that is one", () => {
    expect(problem("2027", list("| Jan 1, 2027 | Jan 2, 2027 | Monday |", "| Jan 1, 2027 | New Year's Day | x |", "| 2027-13-40 | Monday | x |", "| soon | Monday | x |", "| Jan 1, 2027 | Monday to Friday | x |", "| Jan 1, 2027 |"))).toBeNull();
  });

  it("allows the days beside a working month where no 1 is written", () => {
    const work = (...rows: number[][]) => ["| Mon | Tue | Wed | Thu | Fri |", "|---|---|---|---|---|", ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
    const from = (d: number) => [d, d + 1, d + 2, d + 3, d + 4];
    expect(problem("May 2027", work(from(26), from(3), from(10), from(17), from(24), [31, 1, 2, 3, 4]))).toBeNull();
    expect(problem("July 2027", work([28, 29, 30, 1, 2], from(5), from(12), from(19), from(26), from(2)))).toBeNull();
  });

  it("knows leap years", () => {
    expect(problem("February 2028", month(2, 29))).toBeNull();
    expect(problem("February 2100", month(1, 29))).not.toBeNull();
  });

  it("allows the days of the months beside it, with their names or without", () => {
    const rows = (first: string, last: string) => `| ${SUNDAY_FIRST.join(" | ")} |\n|---|---|---|---|---|---|---|\n| ${first} | 1 | 2 |\n${month(5, 31).split("\n").slice(3, 7).join("\n")}\n| 31 | ${last} |`;
    expect(problem("January 2027", rows("27 | 28 | 29 | 30 | 31", "1 | 2 | 3 | 4 | 5 | 6"))).toBeNull();
    expect(problem("January 2027", rows("Dec 27 | Dec 28 | Dec 29 | Dec 30 | Dec 31", "Feb 1 | Feb 2 | Feb 3 | Feb 4 | Feb 5 | Feb 6"))).toBeNull();
  });

  it("reads a calendar of working days, and one with a column for the week", () => {
    const work = (first: readonly string[]) => `| Mon | Tue | Wed | Thu | Fri |\n|---|---|---|---|---|\n| ${first.join(" | ")} |`;
    const weeks = (...starts: number[]) => starts.map((s) => `| ${Array.from({ length: 5 }, (_, i) => (s + i > 31 ? "" : s + i)).join(" | ")} |`).join("\n");
    expect(problem("January 2027", `${work(["", "", "", "", "1"])}\n${weeks(4, 11, 18, 25)}`)).toBeNull();
    const said = problem("January 2027", `${work(["1", "2", "3", "4", "5"])}\n${weeks(8, 15, 22, 29)}`);
    expect(shown(said).split("\n").slice(2)).toEqual(["|  |  |  |  | 1 |", "| 4 | 5 | 6 | 7 | 8 |", "| 11 | 12 | 13 | 14 | 15 |", "| 18 | 19 | 20 | 21 | 22 |", "| 25 | 26 | 27 | 28 | 29 |"]);
    expect(problem("January 2027", month(0, 31, { header: ["S", "M", "T", "W", "T", "F", "S"] }).split("\n").map((l, i) => `| ${i === 0 ? "Wk" : i === 1 ? "---" : i} ${l}`).join("\n"))).not.toBeNull();
    const numbered = (start: number) => month(start, 31).split("\n").map((l, i) => `| ${i === 0 ? "Week" : i === 1 ? "---" : i - 1} ${l}`).join("\n");
    expect(problem("January 2027", numbered(5))).toBeNull();
    expect(shown(problem("January 2027", numbered(0))).split("\n")[2]).toBe("|  |  |  |  |  |  | 1 | 2 |");
  });

  it("reads two calendars with nothing but a heading between them, and Windows line ends", () => {
    expect(problem("2027", `# January 2027\n${month(5, 31)}\n# February 2027\n${month(0, 28)}`)).toContain("February 1, 2027");
    expect(problem("January 2027", month(0, 31).replaceAll("\n", "\r\n"))).not.toBeNull();
    expect(problem("January 2027", month(5, 31).replaceAll("\n", "\r\n"))).toBeNull();
  });

  it("reads a very large page at once", () => {
    const started = performance.now();
    expect(problem("January 2027", `${month(5, 31)}\n\n`.repeat(500) + month(0, 31))).not.toBeNull();
    expect(problem("x ".repeat(5_000), `${"| ".repeat(20_000)}\n${"|-".repeat(20_000)}\n${"| 1 ".repeat(20_000)}`)).toBeNull();
    for (const line of [`${"-".repeat(200_000)}|x`, `${"|-".repeat(100_000)}x`, `${" ".repeat(200_000)}|x`, `| ${"Jan ".repeat(50_000)}|\n|---|`, `\n${"Monday, Jan 1, ".repeat(13_000)}`, `\n${"Mon ".repeat(50_000)}`]) expect(problem("January 2027", `| A | B |\n${line}\n| 1 | 2 |`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
