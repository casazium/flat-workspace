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
    ["Set up pages for the team: one for Goals, one on Risks", ["Goals", "Risks"]],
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
    "Create a page: Cats",
    "Add rows: Cats, Dogs",
    "I made it. Pages: Plan, Notes",
    "",
  ])("none in %j", (message) => {
    expect(pagesAsked(message)).toEqual([]);
  });

  it("a page whose title holds the name, or is within it, is for it", () => {
    expect(withoutPage(["Search", "replace"], ["Search and replace"])).toEqual([]);
    expect(withoutPage(["Our common uses"], ["Common uses"])).toEqual([]);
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
