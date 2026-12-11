import { blockTypes, propertyTypes, type BlockType, type PropertyType } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { folderDatabases } from "./folders.ts";
import { loadFixtures } from "./fidelity/score.ts";
import { importFiles } from "./node.ts";
import type { ImportBundle, ProseMirrorJson } from "./types.ts";

/**
 * Every MVP block and property type has a golden file in each format that can express it, and a reason where it
 * can't (M4 plan, "Fidelity work"). A new block or property type fails here until it has one or the other.
 */

type Covered = string | { not: string };
type Format = "markdown" | "html" | "csv";

const BLOCKS: Record<BlockType | "mention", Record<"markdown" | "html", Covered>> = {
  paragraph: { markdown: "markdown/blocks", html: "html/blocks" },
  heading: { markdown: "markdown/blocks", html: "html/blocks" },
  bulletList: { markdown: "markdown/lists", html: "html/lists" },
  orderedList: { markdown: "markdown/lists", html: "html/lists" },
  todo: { markdown: "markdown/lists", html: "html/lists" },
  toggle: { markdown: "markdown/raw-html", html: "html/blocks" },
  quote: { markdown: "markdown/blocks", html: "html/blocks" },
  code: { markdown: "markdown/blocks", html: "html/blocks" },
  callout: { markdown: "markdown/callouts", html: "html/blocks" },
  divider: { markdown: "markdown/blocks", html: "html/blocks" },
  image: { markdown: "markdown/links", html: "html/media" },
  file: { markdown: "markdown/links", html: "html/media" },
  table: { markdown: "markdown/tables", html: "html/tables" },
  pageLink: { markdown: "markdown/links", html: "html/media" },
  mention: { markdown: "markdown/links", html: "html/media" },
  linkCard: {
    markdown: { not: "a link card is how the editor shows a pasted link; Markdown has only links, which stay links" },
    html: { not: "a link card is how the editor shows a pasted link; HTML has only links, which stay links" },
  },
};

const NO_DATABASES = { not: "HTML tables become tables on a page, not databases" };
const PROPERTIES: Record<PropertyType, Record<Format, Covered>> = {
  text: { csv: "csv/basic", markdown: "markdown/folder-database", html: NO_DATABASES },
  number: { csv: "csv/basic", markdown: "markdown/folder-database", html: NO_DATABASES },
  select: { csv: "csv/select", markdown: "markdown/folder-database", html: NO_DATABASES },
  multiSelect: { csv: { not: "a CSV cell has no list syntax: commas in it can't be told from commas in text" }, markdown: "markdown/folder-database", html: NO_DATABASES },
  date: { csv: "csv/iso-date", markdown: "markdown/folder-database", html: NO_DATABASES },
  checkbox: { csv: "csv/checkbox", markdown: "markdown/folder-database", html: NO_DATABASES },
  url: { csv: "csv/url", markdown: "markdown/folder-database", html: NO_DATABASES },
  person: { csv: { not: "a person is a member of the workspace; a name in a file isn't one" }, markdown: { not: "a person is a member of the workspace; a name in a file isn't one" }, html: NO_DATABASES },
  relation: { csv: { not: "a relation needs ids of rows in another database, which an export doesn't carry" }, markdown: { not: "front matter links name pages, not rows of a related database" }, html: NO_DATABASES },
  formula: { csv: { not: "a CSV holds a formula's results, read as their own type (csv/formula-text keeps formula text as text)" }, markdown: { not: "front matter holds values, not formulas" }, html: NO_DATABASES },
  rollup: { csv: { not: "a rollup is computed from a relation, which can't be imported" }, markdown: { not: "a rollup is computed from a relation, which can't be imported" }, html: NO_DATABASES },
};

const fixtures = loadFixtures();
const bundles = new Map<string, Promise<ImportBundle>>();
const bundle = (id: string): Promise<ImportBundle> => {
  const fixture = fixtures.find((f) => f.id === id);
  if (!fixture) throw new Error(`no golden file ${id}`);
  if (!bundles.has(id)) bundles.set(id, importFiles(fixture.input, { workers: 1 }));
  return bundles.get(id)!;
};

function nodeTypes(doc: ProseMirrorJson): Set<string> {
  const out = new Set<string>();
  const stack = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.add(node.type);
    stack.push(...(node.content ?? []));
  }
  return out;
}

const hasBlock = (b: ImportBundle, type: string): boolean => b.pages.some((p) => nodeTypes(p.doc).has(type));
const hasProperty = (b: ImportBundle, type: string): boolean =>
  [...b.databases, ...folderDatabases(b)].some((d) => d.columns.some((c) => c.property.type === type));

const shown = (table: Record<string, Record<string, Covered>>) =>
  Object.entries(table).flatMap(([type, formats]) => Object.entries(formats).flatMap(([format, c]) => (typeof c === "string" ? [[type, format, c] as const] : [])));

describe("golden files cover every block and property type", () => {
  describe("positive", () => {
    it.each(shown(BLOCKS))("%s in %s: %s has one", async (type, _format, id) => {
      expect(hasBlock(await bundle(id), type)).toBe(true);
    });

    it.each(shown(PROPERTIES))("%s in %s: %s has one", async (type, _format, id) => {
      expect(hasProperty(await bundle(id), type)).toBe(true);
    });

    it("each golden file named is in the format it stands for", () => {
      for (const [, format, id] of [...shown(BLOCKS), ...shown(PROPERTIES)]) expect(id.startsWith(`${format}/`), id).toBe(true);
    });
  });

  describe("negative", () => {
    it("lists every block type, and every property type, in every format", () => {
      expect(Object.keys(BLOCKS).sort()).toEqual([...blockTypes, "mention"].sort());
      expect(Object.keys(PROPERTIES).sort()).toEqual([...propertyTypes].sort());
      for (const formats of Object.values(BLOCKS)) expect(Object.keys(formats).sort()).toEqual(["html", "markdown"]);
      for (const formats of Object.values(PROPERTIES)) expect(Object.keys(formats).sort()).toEqual(["csv", "html", "markdown"]);
    });

    it("finds no block or property a golden file doesn't have", async () => {
      expect(hasBlock(await bundle("markdown/inline"), "table")).toBe(false);
      expect(hasProperty(await bundle("csv/basic"), "select")).toBe(false);
      expect(hasProperty(await bundle("markdown/blocks"), "text")).toBe(false);
    });

    it("refuses a golden file that doesn't exist", () => {
      expect(() => bundle("markdown/none")).toThrow(/no golden file markdown\/none/);
    });
  });

  describe("edge cases", () => {
    it("every format that can't express a type says why", () => {
      const reasons = [...Object.values(BLOCKS), ...Object.values(PROPERTIES)].flatMap((formats) => Object.values(formats)).filter((c): c is { not: string } => typeof c !== "string");
      expect(reasons.length).toBeGreaterThan(0);
      for (const r of reasons) expect(r.not.trim().length).toBeGreaterThan(20);
    });

    it("finds a block nested deep inside another, and a property in a folder offered as a database", async () => {
      expect(hasBlock(await bundle("markdown/raw-html"), "tableCell")).toBe(true);
      expect(hasProperty(await bundle("markdown/folder-database"), "multiSelect")).toBe(true);
    });
  });
});
