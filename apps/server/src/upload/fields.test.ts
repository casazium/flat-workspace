import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LINK_COLUMNS, PAGE_COLUMNS } from "./changes.ts";
import { TABLES } from "./parse.ts";

/**
 * docs/security.md says which columns of each table reach whom, and which a write may set (M7 PR 6d; ASVS V8.1.2). These
 * tests hold it to the sync rules and the upload endpoint, so a column synced, or written to a page, link, database or
 * comment table, that it doesn't list fails. The database and comment tables are compared as two groups.
 */

const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
const DOC = read("docs/security.md");
const CONFIG = read("powersync/sync-config.yaml");

/** The rows of the table between `<!-- name ... -->` and `<!-- /name -->`: its first column's name, and the second's names. */
function documented(doc: string, name: string): Map<string, string[]> {
  const start = doc.indexOf(`<!-- ${name}`);
  const end = doc.indexOf(`<!-- /${name} -->`);
  if (start < 0 || end < start) throw new Error(`docs/security.md has no ${name} table`);
  const rows = new Map<string, string[]>();
  for (const line of doc.slice(start, end).split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    const table = /^`(\w+)`$/.exec(cells[1] ?? "");
    if (table === null) continue;
    if (rows.has(table[1]!)) throw new Error(`${name} lists ${table[1]} twice`);
    rows.set(table[1]!, [...(cells[2] ?? "").matchAll(/`(\w+)`/g)].map((m) => m[1]!));
  }
  return rows;
}

/** Each synced table, by the name it reaches devices under, with every column any query sends it. */
function synced(config: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const line of config.split("\n")) {
    const query = /^\s*- SELECT (.+?) FROM app\.(\w+)(?: AS (\w+))?\b/.exec(line);
    if (query === null) continue;
    const set = tables.get(query[3] ?? query[2]!) ?? new Set<string>();
    for (const part of query[1]!.split(",").map((c) => c.trim())) set.add(/ AS (\w+)$/.exec(part)?.[1] ?? part.replace(/^\w+\./, ""));
    tables.set(query[3] ?? query[2]!, set);
  }
  return tables;
}

/** How many queries `synced` reads. */
function queries(config: string): number {
  return config.split("\n").filter((line) => /^\s*- SELECT (.+?) FROM app\.(\w+)/.test(line)).length;
}

/** The columns named in the `only(op.data, [...])` checks of an upload module: what its tables' writes may set. */
function onlyLists(source: string): string[] {
  return [...source.matchAll(/only\(op\.data, \[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"(\w+)"/g)].map((c) => c[1]!));
}

const sorted = (values: Iterable<string>) => [...values].sort();

describe("positive", () => {
  it("lists every synced table with exactly the columns the sync rules send it", () => {
    const fromConfig = synced(CONFIG);
    // Every query is read: one written another way (over several lines, say) would otherwise go unchecked.
    expect(queries(CONFIG)).toBe(CONFIG.match(/^\s*- SELECT\b/gm)!.length);
    expect(queries(CONFIG)).toBeGreaterThan(30);
    const fromDoc = documented(DOC, "synced-columns");
    expect(sorted(fromDoc.keys())).toEqual(sorted(fromConfig.keys()));
    for (const [table, columns] of fromConfig) expect(sorted(fromDoc.get(table)!), table).toEqual(sorted(columns));
  });

  it("lists every table a device may write, and the page's and link's columns exactly", () => {
    const fromDoc = documented(DOC, "written-columns");
    expect(sorted(fromDoc.keys())).toEqual(sorted(TABLES));
    expect(sorted(fromDoc.get("page")!)).toEqual(sorted(PAGE_COLUMNS));
    expect(sorted(fromDoc.get("guest_page")!)).toEqual(sorted(PAGE_COLUMNS));
    expect(sorted(fromDoc.get("page_link")!)).toEqual(sorted(LINK_COLUMNS));
  });

  it("lists every column the databases' and comments' writes accept, and none they don't", () => {
    const fromDoc = documented(DOC, "written-columns");
    const listed = (tables: readonly string[]) => new Set(tables.flatMap((t) => fromDoc.get(t) ?? []));
    const databases = new Set(onlyLists(read("apps/server/src/upload/databases.ts")));
    const comments = new Set(onlyLists(read("apps/server/src/upload/comments.ts")));
    expect(databases.size).toBeGreaterThan(5);
    expect(comments.size).toBeGreaterThan(3);
    expect(sorted(listed(["database_property", "formula_definition", "database_view", "row_values", "relation_edge", "property_conflicts"]))).toEqual(sorted(databases));
    expect(sorted(listed(["comment_thread", "comment"]))).toEqual(sorted(comments));
  });
});

describe("negative", () => {
  it("finds a column the sync rules send that the document doesn't list", () => {
    const more = CONFIG.replace("SELECT id, name, links_enabled, slack_team FROM app.workspace", "SELECT id, name, links_enabled, slack_team, secret FROM app.workspace");
    expect(more).not.toBe(CONFIG);
    expect(synced(more).get("workspace")!.has("secret")).toBe(true);
    expect(sorted(documented(DOC, "synced-columns").get("workspace")!)).not.toEqual(sorted(synced(more).get("workspace")!));
  });

  it("doesn't read a query split over several lines, so the count of queries tells", () => {
    const split = "      - SELECT id,\n          secret FROM app.workspace WHERE x\n      - SELECT id FROM app.t";
    expect(queries(split)).toBe(1);
    expect(split.match(/^\s*- SELECT\b/gm)).toHaveLength(2);
  });

  it("refuses a document without the table, or with a table listed twice", () => {
    expect(() => documented("# nothing here", "synced-columns")).toThrow("no synced-columns table");
    const twice = "<!-- t -->\n| `a` | `x` |\n| `a` | `y` |\n<!-- /t -->";
    expect(() => documented(twice, "t")).toThrow("lists a twice");
  });
});

describe("edge cases", () => {
  it("reads a column renamed with AS, a table renamed with AS, and a table's columns across several queries", () => {
    const config = [
      "      - SELECT user_id AS id, name FROM app.workspace_member AS profile WHERE x",
      "      - SELECT id, a FROM app.t WHERE x",
      "      - SELECT id, t.b FROM app.t WHERE y",
    ].join("\n");
    const tables = synced(config);
    expect(sorted(tables.get("profile")!)).toEqual(["id", "name"]);
    expect(sorted(tables.get("t")!)).toEqual(["a", "b", "id"]);
    expect(tables.has("workspace_member")).toBe(false);
  });

  it("takes the table's name from the first column and its columns from the second only", () => {
    const doc = "<!-- t: note -->\n| Table | Columns | Who |\n| --- | --- | --- |\n| `a` | `x`, `y` | `not_a_column` |\n<!-- /t -->";
    expect([...documented(doc, "t")]).toEqual([["a", ["x", "y"]]]);
  });
});
