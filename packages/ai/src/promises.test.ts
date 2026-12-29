import { describe, expect, it } from "vitest";
import { claimsChange } from "./claims.ts";
import { promisesChange } from "./promises.ts";

describe("positive", () => {
  it("tells an answer that only says what it is going to make (seen of gpt-oss:20b)", () => {
    for (const answer of [
      "I’ll create a page titled **Orders** and inside it a database titled **Sample Orders** containing the 100 sample orders you asked for.",
      "I propose to add a new database called **Bug Tracker** at the top level.  \nIt will contain the following rows:\n\n```\nTitle,Severity\nBug 1,High\n```",
      "I propose creating a new database called **Team Members** with the data you provided.\n\nI’ll submit the following call to create the database.",
      "I propose the following changes to set up the project space:\n\n1. Create the outer page **Kitchen remodel**.\n\nOnce you approve, the workspace will contain it.",
      "I am going to add a row for it.",
      "I will now update the title.",
      "I'm adding three rows to Tasks.",
      "Let me propose to rename the page.",
    ])
      expect(promisesChange(answer), answer).toBe(true);
  });

  it("tells a call written out for someone else to make", () => {
    expect(promisesChange("Use the `create_database` function with the JSON above.")).toBe(true);
    expect(promisesChange('```json\n{ "create_page": { "title": "Plan" } }\n```')).toBe(true);
  });
});

describe("negative", () => {
  it("leaves an answer that asks the person, or waits for their word", () => {
    for (const answer of [
      "Which columns should it have? I'll create the database then.",
      "I'll add a row for each. Should they be marked as done?",
      "I'll create the page if you like.",
      "Once you give me the names, I'll add the rows.",
      "I'll add the row as soon as you tell me the date.",
      "I can add a row for that.",
      "Would you like me to create a page?",
      "I'll create the page. OK?",
    ])
      expect(promisesChange(answer), answer).toBe(false);
  });

  it("leaves plain answers, texts asked for and what can't be done", () => {
    for (const answer of [
      "Omar has the most tasks: 10 of 30.",
      "I'll keep it short: the launch is on 14 May.",
      "I won't change the page.",
      "I will not be able to create the view.",
      "The page says \"I'll create the database\".",
      "Priya will add the rows on Friday.",
      "The plan proposes to add a page.",
    ])
      expect(promisesChange(answer), answer).toBe(false);
  });
});

describe("edge cases", () => {
  it("reads nothing into an answer without words", () => {
    for (const answer of ["", " \n ", "…", "```\ncode\n```", "123"]) expect(promisesChange(answer)).toBe(false);
  });

  it("curly quotes, narrow spaces and bold change nothing, and a claim is no promise", () => {
    expect(promisesChange("I\u2019ll\u202fcreate **the page**")).toBe(true);
    expect(claimsChange("I added the row.")).toBe(true);
    expect(promisesChange("I added the row.")).toBe(false);
  });

  it("a question inside a title or in code isn't one to the person", () => {
    expect(promisesChange('I\'ll create a page called "What do we do?" now, with the page text.')).toBe(true);
  });

  it("time grows with the length only, whatever is repeated", () => {
    for (const piece of ["I'll create ", "I propose ", "is ", "page ", "\n", "I'll also now ", "`", "[a](b) "]) {
      const at = (n: number) => {
        const text = piece.repeat(Math.floor(n / piece.length));
        return Math.min(...[0, 1, 2].map(() => { const t = performance.now(); promisesChange(text); return performance.now() - t; }));
      };
      const long = at(200_000);
      if (long > 100) expect(long, piece).toBeLessThan(25 * Math.max(at(25_000), 1));
    }
  });
});
