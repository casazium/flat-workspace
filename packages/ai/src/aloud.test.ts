import { describe, expect, it } from "vitest";
import { thinksAloud } from "./aloud.ts";

/** A model's thoughts told from an answer (decision 0188): thinking's first words, and what only a model writes. */
const TOOLS = ["search", "get_rows", "summarize_rows", "create_page", "create_database"].map((name) => ({ name }));
const thinks = (words: string, asks = "Which customer spends the most?") => thinksAloud(words, TOOLS, asks);

describe("positive", () => {
  it("knows the thoughts that models wrote", () => {
    for (const words of [
      "We need to find which customer spends the most. We have column \"Monthly spend\". Use summarize_rows? Let's call.",
      "We need to produce a table of 5 cheeses. The instructions say: call create_database with CSV.",
      "Need to give a parentId. Perhaps the top.",
      "Okay, so we should look first with get_rows.",
      "The user wants the top one. Need to call get_rows.",
    ])
      expect(thinks(words), words).toBe(true);
  });

  it("knows them by the person's own words, quoted, whatever they asked about", () => {
    expect(thinks("The user asks: \"How do I import my notes?\" Likely a feature.", "How do I import my notes?")).toBe(true);
    expect(thinks("The user: \"What did I write in my one on one notes?\" So need to locate a page.", "What did I write in my one on one notes?")).toBe(true);
    expect(thinks("We have to respond to user: \u201cSet up a wiki for a  new team: a home\u201d", "Set up a wiki for a new team: a home page and more")).toBe(true);
    expect(thinks("The user asks: \"What\u2019s in the API notes?\" Let me see.", "What's in the API notes?")).toBe(true);
  });

  it("reads past marks, blank lines, curly quotes and small words at the start", () => {
    for (const start of ["\n\n**We need to** ", "Hmm, let\u2019s ", "So, now: we have to ", "\n* We need to "]) expect(thinks(`${start}use get_rows.`), start).toBe(true);
  });
});

describe("negative", () => {
  it("leaves answers that start as thinking does", () => {
    for (const [words, asks] of [
      ["We need to find a venue by Friday, so please send ideas.", "Draft a note to the team"],
      ["Let's meet on Monday at 10.", "Write an invitation"],
      ["The user guide is on the Support page.", "Where is the guide?"],
      ["The user says exports fail on Safari and wants a refund. We should reply by Friday.", "Summarize the support ticket"],
      ["The user wrote: \"Exports have failed since Tuesday\".", "Summarize the support ticket"],
      ["The user wants to reset a password without help.", "Write a user story for our login page"],
      ["The user story: “Reset the password by email” has three steps.", "Write a user story called \"Reset the password by email\""],
      ["We need to send the form by Friday. The instructions say to attach a receipt.", "What's on the Expenses page?"],
    ] as const)
      expect(thinks(words, asks), words).toBe(false);
  });

  it("leaves answers that only name an id or a tool", () => {
    for (const words of ["I have proposed the row for Ann in Customers (page ID: p_1).", "We can't find order 7; the database id column stops at 6.", "I have 3 results. The page ID is p_1.", "Blue Garage spends the most (from get_rows).", "I used summarize_rows on Customers."]) expect(thinks(words), words).toBe(false);
  });

  it("leaves an answer about tools to a person who asked about them", () => {
    for (const asks of ["What can my AI app do over MCP?", "Which tools are there?", "What does create_page mean?", "What is a parentId?"]) expect(thinks("We have create_page, which takes a parentId.", asks), asks).toBe(false);
  });

  it("takes a tool's name only whole, and only of a tool it was offered", () => {
    for (const words of ["We need to widget_rows.", "We need to fix my_get_rows_now."]) expect(thinks(words), words).toBe(false);
  });
});

describe("edge cases", () => {
  it("says no of nothing, blanks, other languages and no tools", () => {
    for (const words of ["", "  \n", "🎉", "Wir müssen get_rows benutzen."]) expect(thinks(words)).toBe(false);
    expect(thinksAloud("We need to use get_rows.", [], "")).toBe(false);
  });

  it("stays quick with a very long answer, and reads only its beginning", () => {
    const at = performance.now();
    expect(thinks(`We need ${"a_b ".repeat(100_000)}`)).toBe(false);
    expect(thinks(`${"so ".repeat(50_000)}we need`)).toBe(false);
    expect(thinks(`The user ${"user ".repeat(50_000)}`)).toBe(false);
    expect(performance.now() - at).toBeLessThan(1_000);
    expect(thinks(`We need ${"x ".repeat(20_000)}get_rows`)).toBe(false);
  });
});
