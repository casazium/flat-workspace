import { describe, expect, it } from "vitest";
import { beyondChat, claimsChange, onlyAsks } from "./claims.ts";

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
    ["I added the total of all the incomes as a new row."],
    ["I added up the incomes and added a row with the total."],
    ["**Added a new row** to the database."],
    ["✅ **Row added**"],
    ["**Total Income** has been added to the database."],
    ["The total has been added as a new row."],
    ["Added row for Ann."],
    ["Added Total Income row to the database."],
    ["New row added to Customers."],
    ["Updated title to Launch."],
    ["The title has been changed to Q1 2026."],
    ["The page has been renamed to March report."],
    ["A new row has been added after the last row."],
    ["The row was added by me."],
    ["I found the total and added it to the table."],
    ["I made a new page with the notes."],
    ["I\u202fadded\u202fa\u202frow."],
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
    ["The total is 5. No row was added."],
    ["No changes were made and nothing was added to the page."],
    ["None of the rows were changed."],
    ["The row was not added."],
    ["I added nothing to the page."],
    ["- Added a new pricing table\n- Updated the onboarding page"],
    ["We updated the pricing page last week."],
    ["In March we changed the title of the page to Plan."],
    ["I found that the page was changed in March."],
    ["The table was created to track customers."],
    ["I found 3 rows that were added."],
    ["If I added a row, the total would change."],
    ["The last row added was Ann's."],
    ["Ann created the page."],
  ])("finds no claim in: %s", (answer) => {
    expect(claimsChange(answer)).toBe(false);
  });

  it.each([["add the incomes of all the customers"], ["What is the total? Add it as a row."], ["Can you add a row?"], ["How about adding a row?"], ["What should the title be? Change it."], ["Total income"], ["Wie hoch ist die Summe?"], ["what is the total income"], ["How about a new page with these notes?"], ["What about a new row for Ann?"], ["Why not a page for each customer?"], ["Which rows are duplicates? Merge them?"], ["What is the total income? In a new row?"], ["What is the total?\nIn a row?"]])("doesn't take for a plain question: %s", (said) => {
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
    // Many lines, each as long as is read.
    for (const piece of ["I have x and ", "row was ", "I added a ", "it that was "]) claimsChange(`${piece.repeat(200).slice(0, 495)}\n`.repeat(100));
    onlyAsks("what ".repeat(100_000));
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

/** Changes chat has no tool for (decision 0173): the offer to ask again would come to nothing. */
describe("positive: what chat can't do", () => {
  it.each([
    ["right justify the numbers in the monthly spend column"], ["Can you right-align the Income column?"], ["center the headings"], ["color the overdue cells red"], ["make the numbers right aligned"],
    ["add a column to this database"], ["Add a calculated column called Yearly"], ["please hide the City column"], ["create a board view"], ["rename the notes column"], ["add a filter"], ["now sort the table by income"], ["widen the name column"], ["then delete that property."],
  ])("knows: %s", (said) => {
    expect(beyondChat(said)).toBe(true);
  });
});

describe("negative: what chat can't do", () => {
  it.each([
    ["create a table with columns for name and city"], ["make a database with three columns: name, age and city"], ["add a paragraph about columns"], ["add a page about database views"], ["create a list of properties"], ["add a row for Ann"], ["add a line saying the column is new"],
    ["change the status column to Done for Ann"], ["add Ann to the notes column"], ["add a total row"], ["how do I add a column?"], ["what is in the right column?"], ["which column is on the right?"], ["add a view of the sea to the story"], ["remove the columns of text"], ["rename this page to Views"], ["bold the first line"], ["wrap up the notes"], [""], ["column"],
    ["Create a database, columns: name and price"], ["Add a table: columns name, price"], ["Create a 3 column table of cities"], ["Create a property database"], ["Make a property listings table for our flats"],
    ["Add property tax of 500 to the budget"], ["Delete the filter coffee row"], ["Add formula milk to the shopping list"], ["Make the Status column Done for every row"], ["Align the wording of this section with the policy"], ["resize the plan to two people"], ["add a line: view"],
  ])("leaves alone: %s", (said) => {
    expect(beyondChat(said)).toBe(false);
  });
});

describe("edge cases: what chat can't do", () => {
  it("reads curly quotes and spaces around, not a long message, and odd ones quickly", () => {
    expect(beyondChat("  Add a column\n")).toBe(true);
    expect(beyondChat("can you hide the client\u2019s column")).toBe(true);
    expect(beyondChat(`add a column${" x".repeat(200)}`)).toBe(false);
    const from = performance.now();
    for (const piece of ["please ", "add ", "add a ", "new ", "text to the "]) for (let i = 0; i < 200; i++) beyondChat(piece.repeat(300 / piece.length));
    beyondChat("add a ".repeat(100_000));
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

describe("positive: a claim of what a row holds, or in a list (decision 0189)", () => {
  it.each([
    ["- Created a new page titled **Recipes**."], ["* Added a page called Pancakes inside it"], ["2) Created the CRM database named Contacts"],
    ["I updated the priority of every task owned by Omar to **High**."], ["I\u2019ve set the status of Order desks to Done."], ["I have now marked your task as Done."], ["I changed all the due dates to Friday."],
    ["- \u2705 Created a page titled Recipes"], ["I\u2019ve marked Order desks as done."], ["I set the status of the tasks assigned to Priya to Done."],
  ])("finds one in: %s", (answer) => {
    expect(claimsChange(answer)).toBe(true);
  });
});

describe("negative: a claim of what a row holds, or in a list (decision 0189)", () => {
  it.each([
    ["- Added a page speed report"], ["- Created a plan called Orion"], ["- Create a page called Recipes"], ["Recipes - created a page titled Recipes in 2024"],
    ["The tasks that were updated are Order desks and Send invoices."], ["No tasks have been changed."], ["Overdue tasks are not marked Done."], ["Order desks is overdue; its status is set to To do."], ["The task was updated by Ann."], ["The priority was set to High last week."],
    ["I set the table for dinner."], ["I set the priority aside."], ["I changed my plans to suit the task."], ["Tasks are marked with a priority."], ["The task list is updated every week."], ["I update the status every 2 days."],
    // What a row says, read out: taken for a claim, a right answer would be taken back.
    ["The status of Order desks is now set to In progress."], ["Three tasks are now marked as Done."], ["Every task has been marked Done except Send invoices."], ["The due date was set to 12 May, so it is overdue."], ["The owner was changed from Omar to Priya."],
    ["The table was updated every two weeks."], ["A page was created for every project."], ["The page owned by Omar was updated."], ["The database was updated every weekday."],
    ["I\u2019ve updated the list to show the status next to the owner."], ["I\u2019ve changed the wording so that every task starts with a verb, as you asked."],
  ])("finds none in: %s", (answer) => {
    expect(claimsChange(answer)).toBe(false);
  });
});

describe("edge cases: a claim of what a row holds, or in a list (decision 0189)", () => {
  it("knows every row from every week", () => {
    expect(claimsChange("I updated the status of every task to Done.")).toBe(true);
    expect(claimsChange("I updated the status of a task to Done every few days.")).toBe(false);
  });

  it("reads long lines of near misses quickly", () => {
    const from = performance.now();
    for (const piece of ["- Created a ", "I set the ", "task ", "tasks have been ", "I set the task to ", "every 1 "]) claimsChange(piece.repeat(20_000 / piece.length));
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

/** How an answer with a card is told to begin: with no card, it is a claim whatever it is of (decision 0191). */
describe("“I've proposed” with no card", () => {
  it.each([["I've proposed setting the priority to High. Press Apply to make the change."], ["I’ve proposed three things."], ["I have also proposed setting it to Low."], ["I've just proposed a chart of the figures."]])("positive: knows it: %s", (answer) => {
    expect(claimsChange(answer)).toBe(true);
  });

  it.each([["I haven't proposed anything."], ["I've not proposed a change."], ["I've proposed nothing."], ["Ann has proposed a new date."], ["What I propose is a shorter title."], ["The plan was proposed by Ann."]])("negative: finds none in: %s", (answer) => {
    expect(claimsChange(answer)).toBe(false);
  });

  it.each([["If I've proposed it twice, discard one."], ["The note says “I've proposed a new date”."], ["I've proposed it to Ann last week."]])("edge case: nor where it's only quoted, supposed or long past: %s", (answer) => {
    expect(claimsChange(answer)).toBe(false);
  });

  it("edge case: ideas told of so are taken for a claim, which costs one more try", () => {
    expect(claimsChange("I have proposed three options below. Which do you like?")).toBe(true);
    expect(claimsChange("Here are three options. Which do you like?")).toBe(false);
  });
});
