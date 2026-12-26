// @vitest-environment node
import { folderDatabases, importFiles, openDrop, type Ignored, type ImportBundle } from "@workspace/import";
import { writeZip } from "@workspace/import/testing/zip";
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
    "==Marked== and %%a hidden note%% stay apart. %% perhaps hidden %%",
    "- [ ] Open task\n- [x] Done task",
    "$$\nx^2\n$$",
    "Here $a*b*c$ too.",
    '```dataview\nTABLE status FROM "Projects"\n```',
    "| A | B |\n|---|---|\n| 1 | 2 |",
    "One of two: [[Same]]. A file: [[terms.pdf]].",
  ].join("\n\n"),
  "Daily/Monday.md": "# The week\n\nBack to [[Start]].",
  "Projects/Launch plan.md": "---\nstatus: doing\ndue: 2026-02-01\n---\n\n## Dates\n\nMarch.",
  "Projects/Site.md": "---\nstatus: done\ndue: 2026-01-01\n---\n\nText.",
  "One/Same.md": "1",
  "Two/Same.md": "2",
  "files/plan.png": PNG,
  "files/unused.png": new Uint8Array([...PNG, 1]),
  "terms.pdf": "%PDF-1.4",
  "Board.canvas": '{"nodes":[],"edges":[]}',
  "Books.base": "views:\n  - type: table\n",
  ".trash/Deleted.md": "Thrown away.",
  ".obsidian/plugins/one/README.md": "How to use it.",
  ".obsidian/app.json": "{}",
};
let bundle: ImportBundle;
let ignored: Ignored[];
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
  // As a ZIP, the way the page says to bring it.
  const zip = writeZip(Object.entries(FOLDER).map(([name, data]) => ({ name, data })));
  const opened = await openDrop([{ path: "Vault.zip", file: new Blob([new Uint8Array(zip)]) }]);
  ignored = opened.ignored;
  bundle = await importFiles(await Promise.all(opened.files.map(async (f) => ({ path: f.path, bytes: await f.read(f.size) }))), { workers: 1 });
}, 30_000);

const code = (code: string) => bundle.report.items.filter((i) => i.code === code).map((i) => i.file);

describe("positive", () => {
  it("brings notes in their folders, and links between them, also by another name", () => {
    expect(said).toContain("**Notes** become pages, in the same folders. One that opens with a large heading takes that as its title.");
    expect(page("Projects/Site.md").parentId).toBe(page("Projects").id);
    expect(page("Daily/Monday.md").title).toBe("The week");
    expect(said).toContain('**Links in double brackets** between notes work, also by another name from "aliases". They show the page\'s own title.');
    expect(JSON.stringify(page("Daily/Monday.md").doc)).toContain(page("Home.md").id);
    expect(home()).toContain(page("Projects/Launch plan.md").id);
    expect(home()).not.toContain("the plan");
  });

  it("brings pictures shown in a note, tasks, tables, callouts and code as they are", () => {
    expect(said).toContain("**Pictures and files** shown in a note come with it");
    expect(nodes("Home.md", "image")).toHaveLength(1);
    expect(left()).not.toContain("files/plan.png");
    expect(said).toContain("**Tasks, tables, code and the usual callouts** stay what they are.");
    expect(nodes("Home.md", "todo").map((n) => n.attrs!["checked"])).toEqual([false, true]);
    expect(nodes("Home.md", "table")).toHaveLength(1);
    expect(nodes("Home.md", "callout")).toHaveLength(1);
  });

  it("keeps properties, and offers a folder of notes that share them as a database, a row for each", () => {
    expect(said).toContain("the import offers a database, with a row for each note.");
    expect(page("Home.md").properties["status"]!.value).toBe("active");
    const [projects, ...others] = folderDatabases(bundle);
    expect(others).toEqual([]);
    expect([projects!.name, projects!.rows.length, projects!.columns.map((c) => c.property.name)]).toEqual(["Projects", 2, ["status", "due"]]);
  });
});

describe("negative", () => {
  it("leaves behind what the page says it does: canvases, Bases and files no note shows, linked to or not", () => {
    expect(said).toContain("**Canvases and Bases** aren't something Decklepad can show yet.");
    expect(said).toContain("**A file no note shows** is left out, also when a note only links to it.");
    expect(left()).toEqual(["Board.canvas", "Books.base", "files/unused.png", "terms.pdf"]);
  });

  it("doesn't promise that every hidden note is left out: one that may be something else stays, and is reported", () => {
    expect(said).toContain("One we can't be sure of stays, where everyone can read it, and the report counts it.");
    expect(home()).not.toContain("a hidden note");
    expect(home()).toContain("perhaps hidden");
    expect(code("hidden-note-kept")).toEqual(["Home.md"]);
  });

  it("leaves out hidden folders: settings, plugins and the notes in the trash", () => {
    expect(said).toContain("Our import leaves out hidden folders, so your settings, your plugins and the notes in the vault's trash don't come along.");
    expect(ignored.map((i) => [i.path.replace(/\/$/, ""), i.why]).sort()).toEqual([[".obsidian", "hidden folder"], [".trash", "hidden folder"]]);
    expect(bundle.pages.length).toBeGreaterThan(4);
    expect(bundle.pages.filter((p) => p.path.startsWith(".") || JSON.stringify(p.doc).includes("Thrown away"))).toEqual([]);
  });

  it("keeps math as it was written", () => {
    expect(home()).toContain("Here $a*b*c$ too.");
  });

  it("claims no tie to Obsidian, and gives none of its prices, which would go out of date", () => {
    expect(said).toContain("Decklepad isn't connected with it or endorsed by it.");
    expect(said).not.toMatch(/\$\s?\d/);
  });

  it("says nothing against Obsidian: no table beside it, and no limit, cost or lack of it", () => {
    expect(said).not.toMatch(/^\|/m);
    const against = /\b(but|only|lacks?|limit(ed|s)?|can't|cannot|doesn't|isn't|without|unlike|instead of|paid|per person|up to)\b/i;
    // All that is said of Obsidian comes before "What Decklepad is for". From there on it's named only in asking for access and as a trademark.
    const [of, ours] = said.split("## What Decklepad is for") as [string, string];
    expect(of.match(/Obsidian/g)!.length).toBeGreaterThan(3);
    expect(of.replace("Moving one project doesn't mean leaving.", "")).not.toMatch(against);
    expect(ours.split("\n").filter((line) => line.includes("Obsidian")).map((line) => line.slice(0, 12))).toEqual(["Decklepad is", "*Obsidian is"]);
  });

  it("says what we don't have: end-to-end encryption and plugins", () => {
    expect(said).toContain("isn't end-to-end encrypted, since the server reads pages");
    expect(said).toContain("And it has no plugins.");
  });
});

describe("edge cases", () => {
  it.each([
    ["**A note shown inside another** becomes a link to it.", "page-embedded"],
    ["**A link to a heading** in another note goes to the top of its page.", "link-fragment"],
    ["**A link that fits two notes** with the same name stays as text", "bracket-link-several"],
    ["**Highlights** become bold", "highlight-as-bold"],
    ["**math** stays as you wrote it, as text and not drawn.", "math-kept"],
  ])("changes what the page says changes, and reports it: %s", (words, why) => {
    expect(said).toContain(words);
    expect(code(why)).toContain("Home.md");
  });

  it("keeps tags and a plugin's query as what was written", () => {
    expect(said).toContain("**Tags** stay as words.");
    expect(home()).toContain("#tag");
    expect(said).toContain("arrives as the code that made it.");
    expect(nodes("Home.md", "code").some((n) => JSON.stringify(n).includes("TABLE status"))).toBe(true);
    expect(nodes("Home.md", "text").find((n) => (n as { text?: string }).text === "Marked")).toMatchObject({ marks: [{ type: "bold" }] });
  });
});
