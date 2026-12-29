import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appHelp, HELP, HELP_TOOL, type HelpTopic } from "./help.ts";
import { PLAN_LIMITS } from "@workspace/schema/plans";
import { CHAT_TOOLS, OLDER_CHAT_TOOLS, READ_TOOLS, WRITE_NAMES } from "./specs.ts";
import { ToolError } from "./tools.ts";

const root = new URL("../../../../", import.meta.url).pathname;
/** The client's own code, without its tests: a label there is one a person can see. */
const shown = globSync(["apps/web/src/**/*.{ts,tsx}", "packages/editor/src/tiptap/*.ts"], { cwd: root })
  .filter((f) => !/\.test\.tsx?$/.test(f))
  .map((f) => readFileSync(`${root}${f}`, "utf8"))
  .join("\n")
  .replaceAll("&apos;", "'")
  .replaceAll("’", "'");
const labelsOf = (text: string) => [...text.matchAll(/“([^”]+)”/g)].map((m) => m[1]!);
/** Written as a whole string, or as what an element holds: not a word inside a longer sentence or a name in the code. */
const isShown = (label: string) => {
  const text = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`["'\`]${text}…?["'\`]|>\\s*${text}…?\\s*[<{]|^\\s*${text}…?(?: \\(\\{.*)?\\s*$`, "m").test(shown);
};
const topics = Object.entries(HELP) as Array<[HelpTopic, string]>;

describe("positive", () => {
  it.each(topics)("%s: every label it gives is one the app shows", (_topic, text) => {
    expect(labelsOf(text).filter((l) => !isShown(l))).toEqual([]);
  });

  it("gives the plans as they are", () => {
    for (const p of Object.values(PLAN_LIMITS)) expect(HELP.plans_and_prices).toContain(`${p.name}: ${p.monthlyCents === 0 ? "free" : `$${p.monthlyCents / 100} a month`}`);
    expect(HELP.plans_and_prices).toContain("up to 3 members, 2 GB of storage, 7 days of history, AI with your own key or AI service only");
    expect(HELP.plans_and_prices).toContain("fair use of 100, 250 GB");
    expect(HELP.plans_and_prices).toContain("any number of members, 1024 GB");
  });

  it("gives the facts on a topic, with how to use them", () => {
    expect(appHelp("import")).toEqual({ topic: "import", facts: HELP.import, note: expect.stringContaining("these facts only") });
  });

  it("is offered to chat, in old tabs too, as something that reads", () => {
    for (const tools of [CHAT_TOOLS, OLDER_CHAT_TOOLS]) expect(tools.filter((t) => t.name === "app_help")).toEqual([HELP_TOOL]);
    expect(WRITE_NAMES.has("app_help")).toBe(false);
  });
});

describe("negative", () => {
  it("a topic there isn't is refused with those there are", () => {
    for (const topic of ["billing", "", "toString", "__proto__", null, undefined, 3, ["import"]]) {
      expect(() => appHelp(topic)).toThrow(ToolError);
      expect(() => appHelp(topic)).toThrow(/choose one of pages, private_pages/);
    }
  });

  it("isn't offered to connected apps, whose people ask elsewhere", () => {
    expect(READ_TOOLS.some((t) => t.name === "app_help")).toBe(false);
  });

  it("says what people look for and won't find", () => {
    expect(HELP.views_sorting_and_totals).toContain("There is no calendar");
    expect(HELP.export).toContain("no PDF export");
    expect(HELP.reminders_and_notifications).toContain("There are no reminders");
    expect(HELP.ai_and_this_chat).toContain("can't search the web");
  });

  it("the check of labels finds one that isn't there, or that only a sentence or the code holds", () => {
    for (const label of ["Share to the web", "Settings & members", "Page icon", "sees and edits"]) expect(isShown(label)).toBe(false);
  });
});

describe("edge cases", () => {
  it("takes a topic as a model may write it", () => {
    for (const topic of [" Import ", "IMPORT"]) expect(appHelp(topic).topic).toBe("import");
    for (const topic of ["private pages", "Private-Pages"]) expect(appHelp(topic).topic).toBe("private_pages");
  });

  it("stays short enough to be read whole, and names every topic to choose from", () => {
    for (const [topic, text] of topics) {
      expect([topic, text.length < 1_500]).toEqual([topic, true]);
      expect(HELP_TOOL.description).toContain(topic);
    }
    expect((HELP_TOOL.schema as { properties: { topic: { enum: string[] } } }).properties.topic.enum).toEqual(topics.map(([t]) => t));
  });

  it("quotes labels in pairs, so that none escapes the check", () => {
    for (const [topic, text] of topics) expect([topic, text.split("“").length, text.includes('"')]).toEqual([topic, text.split("”").length, false]);
    expect(topics.flatMap(([, t]) => labelsOf(t)).length).toBeGreaterThan(50);
  });
});
