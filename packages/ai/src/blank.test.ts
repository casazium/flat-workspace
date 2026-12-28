import { describe, expect, it } from "vitest";
import { saysNothing } from "./blank.ts";
import type { ToolSpec } from "./types.ts";

const tool = (name: string, ...inputs: string[]): ToolSpec => ({ name, description: name, schema: { type: "object", properties: Object.fromEntries(inputs.map((i) => [i, { type: "string" }])) } });
const TOOLS = [tool("search", "query"), tool("get_page", "pageId", "cursor"), { name: "bare", description: "no inputs", schema: {} }];
const says = (words: string, asks = "What is our refund policy?") => !saysNothing(words, TOOLS, asks);

describe("positive", () => {
  it("says nothing: no words, or only the input of a tool that is offered", () => {
    for (const words of ["", '{"query":"Refund"}', '{ "pageId": "p_1", "cursor": "" }', '\n{"query":"Refund"}\n']) expect(says(words), words).toBe(false);
  });
});

describe("negative", () => {
  it("says something: words, words beside an input, or an object no tool takes", () => {
    for (const words of ["No.", 'I looked for {"query":"Refund"}', '{"query":"Refund"} gave nothing', '{"price":5}', '{"query":"x","price":5}', '{"query":"a","pageId":"p"}', '["query"]', '"query"', "5"]) expect(says(words), words).toBe(true);
  });
  it("says something where the person speaks of JSON", () => {
    for (const asks of ["Give me an example of the JSON", "as json", "fill in {name}"]) expect(says('{"query":"Refund"}', asks), asks).toBe(true);
    expect(says("", "as json")).toBe(false);
  });
});

describe("edge cases", () => {
  it("spaces of any kind are no words, and an empty object is no answer", () => {
    for (const words of [" \n\t", "\u202f\u00a0", "{}", " { } "]) expect(says(words), JSON.stringify(words)).toBe(false);
  });
  it("what isn't quite JSON, is very long, or names what every object has, is left as it is", () => {
    for (const words of ["{query: Refund}", `{"query":"${"x".repeat(100_000)}"}`, '{"toString":"x"}', '{"query":"a"} {"query":"b"}']) expect(says(words), words.slice(0, 40)).toBe(true);
  });
  it("without tools, only no words are nothing", () => {
    expect(saysNothing('{"query":"x"}', [], "hi")).toBe(false);
    expect(saysNothing("", [], "")).toBe(true);
  });
});
