import { describe, expect, it } from "vitest";
import { missingTurn, pagesAsked, withoutPage } from "./pages.ts";

const LLMS = "Create a page titled LLMs with a short introduction to large language models. Inside it, add three child pages: How LLMs work, Popular models, and Common uses. Write two or three paragraphs on each page.";

describe("positive", () => {
  it.each([
    [LLMS, ["How LLMs work", "Popular models", "Common uses"]],
    ["Make a trip page with three pages inside it: Flights, Hotels and Food", ["Flights", "Hotels", "Food"]],
    ["create the following pages: “Q1”, \"Q2\"; **Q3**", ["Q1", "Q2", "Q3"]],
    ["Add subpages called: Node.js, C#.", ["Node.js", "C#"]],
    ["Write pages:\n- Cats: what they eat\n- Dogs – how they play\n* Birds\n\nThanks", ["Cats", "Dogs", "Birds"]],
    ["Please add two new pages:\n\n1. Alpha\n2) Beta (short)\nThen stop", ["Alpha", "Beta"]],
    ["Add three pages: Cats, Dogs and Birds, and write two paragraphs on each", ["Cats", "Dogs", "Birds"]],
    ["Add three pages: Cats, Dogs and Birds, each with two paragraphs", ["Cats", "Dogs", "Birds"]],
    ["Make a page called Team handbook with four pages inside it: Onboarding, Holidays, Expenses and Remote work. Give each a few lines.", ["Onboarding", "Holidays", "Expenses", "Remote work"]],
    ["Add three pages: Cats, Dogs and Birds, two paragraphs on each", ["Cats", "Dogs", "Birds"]],
    ["Add three pages: Cats, Dogs and Birds, about 200 words each", ["Cats", "Dogs", "Birds"]],
    ["Add three pages: Cats, Dogs and Birds, in that order", ["Cats", "Dogs", "Birds"]],
    ["Add three pages: Cats, Dogs and Birds, using short sentences", ["Cats", "Dogs", "Birds"]],
    ["Add these pages: C, C++, C#", ["C", "C++", "C#"]],
    ["I need three pages: Goals (this year, next year), Risks", ["Goals", "Risks"]],
    ["Create my pages:\r\n\r\n- Cats\r\n\r\n- Dogs\r\n", ["Cats", "Dogs"]],
    ["Add pages:\n- Cats\n  - food\n  - play\n- Dogs: a, b", ["Cats", "Dogs"]],
  ])("the pages named in %j", (message, names) => {
    expect(pagesAsked(message)).toEqual(names);
  });

  it("those no title is for, whatever its spaces, marks and case", () => {
    expect(withoutPage(["How LLMs work", "Popular models", "Common uses"], ["LLMs guide", "how LLMs\u00a0work?", "COMMON USES"])).toEqual(["Popular models"]);
    expect(withoutPage(["A", "B"], [])).toEqual(["A", "B"]);
  });

  it("the model is told each by name", () => {
    expect(missingTurn(["Popular models", 'The "best"'])).toEqual({ role: "user", text: expect.stringContaining('"Popular models", "The \\"best\\""') });
  });
});

describe("negative", () => {
  it.each([
    "Summarize these pages: Plan, Notes",
    "Write a summary of the pages: Plan, Notes",
    "Create a table from my pages: Plan, Notes",
    "Add links to the following pages: Plan, Notes",
    "Which pages: Plan or Notes?",
    "Create three pages about cats.",
    "Create three pages about cats with these sections: Intro, Food",
    "Write two pages on the French Revolution: causes, events",
    "Create pages for the meeting at 10:30, and link them",
    "Create pages from https://example.com/a",
    "Write a summary of the trip in two pages: the flights, the hotel and the food",
    "Write an essay about cats with three pages: introduction, body and conclusion",
    "Create a page that lists the pages: Plan and Notes",
    "Do not create new pages: just answer",
    "Don’t add pages: Cats, Dogs",
    "Generate a summary for the pages: Plan, Notes",
    "Put a link on both pages: Plan, Notes",
    "Add pages to the Seeded database: Cats, Dogs",
    "Set up pages for the team: one for Goals, one on Risks",
    "Create a page: Cats",
    "Add rows: Cats, Dogs",
    "I made it. Pages: Plan, Notes",
    "",
  ])("none in %j", (message) => {
    expect(pagesAsked(message)).toEqual([]);
  });

  it("a page with nearly the name is for it, and one page may be for two of them", () => {
    expect(withoutPage(["Our common uses", "Café", "Salt & pepper"], ["Common uses: an overview", "Cafe", "Salt and Pepper"])).toEqual([]);
    expect(withoutPage(["Search", "replace"], ["Search and replace"])).toEqual([]);
  });

  it("but one that only has the name within a longer title isn't", () => {
    expect(withoutPage(["Go", "Cats", "C", "C++"], ["Goals", "All about cats and other animals", "C#"])).toEqual(["Go", "Cats", "C", "C++"]);
  });
});

describe("edge cases", () => {
  it("names in any script, said twice, blank or too long", () => {
    expect(pagesAsked("Add pages: 猫, Été, cats, Cats , , " + "x".repeat(81))).toEqual(["猫", "Été", "Cats"]);
  });
  it("at most twenty, and only of the message's start", () => {
    expect(pagesAsked(`Add pages: ${Array.from({ length: 30 }, (_, i) => `P${i}`).join(", ")}`)).toHaveLength(20);
    expect(pagesAsked(`${"word ".repeat(1_000)} add pages: Cats`)).toEqual([]);
  });
  it("a list with nothing under it, or only marks, names none", () => {
    for (const message of ["Add pages:", "Add pages:\n", "Add pages: , ; .", "Add pages:\n- \n- **"]) expect(pagesAsked(message), message).toEqual([]);
    expect(withoutPage(["!!!"], ["Cats"])).toEqual([]);
    expect(withoutPage(["Cats"], ["", "!!!"])).toEqual(["Cats"]);
  });
  it("a hostile message is read quickly", () => {
    const from = performance.now();
    for (const piece of ["pages ", "add pages:", "(", "of the ", "- \n", "add pages: ("]) pagesAsked(piece.repeat(20_000 / piece.length));
    expect(performance.now() - from).toBeLessThan(500);
  });
});

describe("pages for a list of subjects, without a colon", () => {
  it("positive: each is a page", () => {
    expect(pagesAsked("Set up a wiki for a new software team: a home page and pages for architecture, coding standards and on-call.")).toEqual(["architecture", "coding standards", "on-call"]);
    expect(pagesAsked("Create pages about cats and dogs")).toEqual(["cats", "dogs"]);
    expect(pagesAsked("add subpages for Sales, Support, and Legal. Then link them.")).toEqual(["Sales", "Support", "Legal"]);
  });
  it("positive: what is said of them after the list, or stands for more, isn't one", () => {
    for (const end of [", and link them from the home page", ", each with two paragraphs", " with a short intro", ", etc."])
      expect(pagesAsked(`Create two new pages for cats, dogs and birds${end}`), end).toEqual(["cats", "dogs", "birds"]);
  });
  it("negative: one subject, a sentence, or pages that aren't to be made", () => {
    for (const message of [
      "Create pages for cats",
      "Create pages for cats, etc.",
      "Create pages for each customer, supplier and partner",
      "Write pages for our new website that people find clear, and short ones",
      "Summarize the pages about cats and dogs",
      "Create an index page linking pages about cats and dogs",
      "Create a page that summarizes the pages about cats and dogs",
      "Don't make pages for cats and dogs",
      "Make a list of pages for cats and dogs",
      "How do I add a page for a client?",
    ])
      expect(pagesAsked(message), message).toEqual([]);
  });
  it("edge cases: names said both ways count once, and a hostile message is read quickly", () => {
    expect(pagesAsked("Add pages: Cats, Dogs. Add pages for cats and dogs")).toHaveLength(2);
    expect(pagesAsked("Add pages for , and ,")).toEqual([]);
    const from = performance.now();
    for (const piece of ["pages for ", "add pages for a, ", "add pages for a and ", "add "]) pagesAsked(piece.repeat(20_000 / piece.length));
    expect(performance.now() - from).toBeLessThan(500);
  });
});
