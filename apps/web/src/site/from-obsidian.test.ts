// @vitest-environment node
import { folderDatabases, importFiles, type ImportBundle } from "@workspace/import";
import { beforeAll, describe, expect, it } from "vitest";
import { text } from "./text.ts";

/**
 * What the page on moving from Obsidian says comes along, changes and stays behind, held against the importer itself: a
 * small folder of ours, written the ways such notes are.
 */
const said = text("./text/from-obsidian.md");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FOLDER: Record<string, string | Uint8Array> = {
  "Home.md": [
    "---\naliases: [Start]\nstatus: active\n---",
    "See [[Launch plan]], [[Launch plan|the plan]] and [[Launch plan#Dates]]. A #tag here.",
    "![[plan.png|300]]",
    "![[Site]]",
    "> [!warning] Careful\n> Read this first.",
    "==Marked== and %%a hidden note%% stay apart.",
    "- [ ] Open task\n- [x] Done task",
    "$$\nx^2\n$$",
    '```dataview\nTABLE status FROM "Projects"\n```',
    "| A | B |\n|---|---|\n| 1 | 2 |",
  ].join("\n\n"),
  "Daily/Monday.md": "Back to [[Start]].",
  "Projects/Launch plan.md": "---\nstatus: doing\ndue: 2026-02-01\n---\n\n## Dates\n\nMarch.",
  "Projects/Site.md": "---\nstatus: done\ndue: 2026-01-01\n---\n\nText.",
  "files/plan.png": PNG,
  "files/unused.png": new Uint8Array([...PNG, 1]),
  "Board.canvas": '{"nodes":[],"edges":[]}',
  "Books.base": "views:\n  - type: table\n",
  ".obsidian/app.json": "{}",
};
let bundle: ImportBundle;
const page = (path: string) => bundle.pages.find((p) => p.path === path)!;
const home = () => JSON.stringify(page("Home.md").doc);
/** Every node of the page of `type`, in order. */
function nodes(path: string, type: string): Array<{ attrs?: Record<string, unknown>; content?: unknown[] }> {
  const out: Array<{ type: string; attrs?: Record<string, unknown>; content?: never[] }> = [];
  const walk = (node: { type: string; content?: never[] }) => {
    if (node.type === type) out.push(node);
    for (const child of node.content ?? []) walk(child);
  };
  walk(page(path).doc as never);
  return out;
}
const left = () => bundle.report.items.filter((i) => i.outcome === "skipped" && i.construct === "attachment").map((i) => i.file).sort();
beforeAll(async () => {
  bundle = await importFiles(Object.entries(FOLDER).map(([path, bytes]) => ({ path, bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes) })), { workers: 1 });
}, 30_000);

describe("positive", () => {
  it("brings notes in their folders, and links between them, also by another name", () => {
    expect(said).toContain("**Notes** become pages, in the same folders.");
    expect(page("Projects/Site.md").parentId).toBe(bundle.pages.find((p) => p.path === "Projects")!.id);
    expect(bundle.report.links).toEqual({ working: 5, broken: 0 });
    expect(JSON.stringify(page("Daily/Monday.md").doc)).toContain(page("Home.md").id);
  });

  it("brings pictures shown in a note, tasks, tables, callouts and code as they are", () => {
    expect(nodes("Home.md", "image")).toHaveLength(1);
    expect(left()).not.toContain("files/plan.png");
    expect(home()).toMatch(/Open task/);
    expect(nodes("Home.md", "table")).toHaveLength(1);
    expect(nodes("Home.md", "callout")).toHaveLength(1);
    expect(nodes("Home.md", "code").some((n) => JSON.stringify(n).includes("TABLE status"))).toBe(true);
  });

  it("keeps properties, and offers a folder of notes that share them as a database, a row for each", () => {
    expect(page("Home.md").properties["status"]!.value).toBe("active");
    const [projects, ...others] = folderDatabases(bundle);
    expect(others).toEqual([]);
    expect([projects!.name, projects!.rows.length, projects!.columns.map((c) => c.property.name)]).toEqual(["Projects", 2, ["status", "due"]]);
  });
});

describe("negative", () => {
  it("leaves behind what the page says it does: canvases, Bases, settings and a picture no note shows", () => {
    expect(said).toContain("**Canvases, Bases and your settings** don't come. Nor does a picture that no note shows.");
    expect(left()).toEqual([".obsidian/app.json", "Board.canvas", "Books.base", "files/unused.png"]);
  });

  it("shows no hidden note", () => {
    expect(home()).not.toContain("a hidden note");
  });

  it("claims no tie to Obsidian, and gives none of its prices, which would go out of date", () => {
    expect(said).toContain("Decklepad isn't connected with it or endorsed by it.");
    expect(said).not.toMatch(/\$\s?\d/);
  });

  it("doesn't hide where Obsidian does better", () => {
    expect(said).toContain("Not end-to-end: our server can read your pages");
    expect(said).toContain("**Stay with Obsidian** if");
  });
});

describe("edge cases", () => {
  it("changes what the page says changes: a note in another, a heading's link, highlights, math and tags", () => {
    expect(home()).toContain(page("Projects/Site.md").id);
    expect(nodes("Home.md", "text").find((n) => (n as { text?: string }).text === "Marked")).toMatchObject({ marks: [{ type: "bold" }] });
    expect(home()).toContain("x^2");
    expect(home()).toContain("#tag");
    const why = bundle.report.items.filter((i) => i.file === "Home.md" && i.outcome === "approximate").map((i) => i.code);
    for (const code of ["page-embedded", "link-fragment", "highlight-as-bold", "math-kept"]) expect(why, code).toContain(code);
  });
});
