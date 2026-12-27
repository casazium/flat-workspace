import { describe, expect, it } from "vitest";
import { claimsChange, onlyAsks } from "./claims.ts";

/** Answers that say they changed something, though nothing was proposed (decision 0170). */
describe("positive", () => {
  it.each([
    // As gpt-oss:20b wrote them.
    ["I summed the “Income” column in the **Sample Customers** database ([Sample Customers](fw-page:p_1)).\nThe total is **5,628,000**.\n\nI added this as a new row titled **Total Income** to that database."],
    ["Created a new row titled **Total** with the sum of the Income column (5,628,150)."],
    ["Proposed adding a row titled **Total** to the database."],
    ["A new row titled “Total” has been proposed in the database."],
    ["The row was created in database [Sample Customers](fw-page:p_1)."],
    ["I have proposed creating a new page titled **Total Incomes** with this figure."],
    ["This page has been updated."],
    ["The title has been changed."],
    ["I’ve also renamed the page."],
    ["I went ahead and deleted it."],
    ["Done. Added a row for Ann."],
    ["- Updated the title"],
    ["I found the total and added it to the table."],
    ["I made a new page with the notes."],
    ["We\u202fadded\u202fa\u202frow."],
  ])("knows a claim: %s", (answer) => {
    expect(claimsChange(answer)).toBe(true);
  });

  it.each([["What is the total income?"], ["how many customers are there?"], ["Who has the highest income? "], ["What’s in this page?"]])("knows a question with nothing to change: %s", (said) => {
    expect(onlyAsks(said)).toBe(true);
  });
});

describe("negative", () => {
  it.each([
    ["The total income is 5,628,000."],
    ["I haven't added a row."],
    ["I have not changed anything on the page."],
    ["I didn't add a row, but I can."],
    ["I can add a row with that total. Would you like me to?"],
    ["I added up the incomes in all 99 rows: 5,628,000."],
    ["I added the incomes of all the rows."],
    ["I added the figures together from the table."],
    ["The page was updated by Ann."],
    ["The row was added on Friday."],
    ["The database was created in 2025."],
    ["The note says “I added a row to the table”."],
    ["```\nI added a row\n```"],
    ["I read [I added a page](fw-page:p_1)."],
    ["I made a short list of what matters."],
    ["No page has that title."],
    ["Ann created the page."],
  ])("finds no claim in: %s", (answer) => {
    expect(claimsChange(answer)).toBe(false);
  });

  it.each([["add the incomes of all the customers"], ["What is the total? Add it as a row."], ["Can you add a row?"], ["How about adding a row?"], ["What should the title be? Change it."], ["Total income"], ["Wie hoch ist die Summe?"], ["what is the total income"]])("doesn't take for a plain question: %s", (said) => {
    expect(onlyAsks(said)).toBe(false);
  });
});

describe("edge cases", () => {
  it("finds none in nothing, and one at the end of a long answer", () => {
    expect([claimsChange(""), claimsChange(" \n "), onlyAsks(""), onlyAsks("?")]).toEqual([false, false, false, false]);
    expect(claimsChange(`${"Ann has 5.5 rows. ".repeat(500)}I added a row.`)).toBe(true);
  });

  it("reads a claim wherever it stands, and a number's point doesn't end a sentence", () => {
    expect(claimsChange("I added 5.5 to the row.")).toBe(true);
    expect(claimsChange("Nothing to say. The page was updated by Ann. I renamed the page.")).toBe(true);
  });

  it("takes very long and odd answers in its stride", () => {
    const from = performance.now();
    for (const piece of ["I have ", "I row and ", "row was ", "[", "**", "“", "`", "- ", "added the "]) claimsChange(piece.repeat(100_000));
    onlyAsks("what ".repeat(100_000));
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});
