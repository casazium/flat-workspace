import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appSchema, AppSchema, LOCAL_TABLES, SYNCED_TABLES, TABLES, WRITE_ONLY, type SchemaLib } from "./schema.ts";
import { Schema as NodeSchema, Table as NodeTable } from "@powersync/node";

/**
 * The local tables must be exactly what powersync/sync-config.yaml sends: a column synced but not declared would be
 * dropped on the device, and one declared but never synced would always read as null.
 */
const config = readFileSync(new URL("../../../../powersync/sync-config.yaml", import.meta.url), "utf8");

/** Each query's local table and the columns it sends, from `SELECT a, t.b AS c FROM app.t [AS alias] ...` lines. */
function synced(text: string): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const [name, columns] of queries(text)) {
    const set = tables.get(name) ?? new Set<string>();
    for (const c of columns) set.add(c);
    tables.set(name, set);
  }
  return tables;
}

/** Each query on its own: its local table and the columns it sends, sorted. */
function queries(text: string): Array<[string, string[]]> {
  const found: Array<[string, string[]]> = [];
  for (const line of text.split("\n")) {
    const query = /^\s*- SELECT (.+?) FROM app\.(\w+)(?: AS (\w+))?\b/.exec(line);
    if (query === null) continue;
    const name = query[3] ?? query[2]!;
    const columns = query[1]!.split(",").map((c) => {
      const part = c.trim();
      const alias = / AS (\w+)$/.exec(part);
      return alias === null ? part.replace(/^\w+\./, "") : alias[1]!;
    });
    found.push([name, columns.sort()]);
  }
  return found;
}

describe("positive", () => {
  it("declares every synced table with exactly the columns the streams send, besides id", () => {
    const fromConfig = synced(config);
    expect([...fromConfig.keys()].sort()).toEqual([...SYNCED_TABLES].sort());
    for (const [table, columns] of fromConfig) {
      expect(columns.has("id"), table).toBe(true);
      expect([...columns].filter((c) => c !== "id").sort(), table).toEqual(Object.keys(TABLES[table as keyof typeof TABLES]).sort());
    }
  });

  it("sends the same columns in every query that fills a table, so no device's rows lack one (M2 PR 13b)", () => {
    const all = queries(config);
    expect(all.filter(([name]) => name === "legacy_member")).toHaveLength(2);
    for (const [name, columns] of all) expect(columns, name).toEqual(["id", ...Object.keys(TABLES[name as keyof typeof TABLES])].sort());
  });

  it("builds PowerSync's schema from the same tables, the device's own, and the columns only the device writes (M2 PR 12c)", () => {
    const all = { ...TABLES, ...LOCAL_TABLES, page_link: { ...TABLES.page_link, ...WRITE_ONLY.page_link } };
    expect(AppSchema.tables.map((t) => t.name).sort()).toEqual([...SYNCED_TABLES, ...Object.keys(LOCAL_TABLES)].sort());
    for (const t of AppSchema.tables) expect(t.columns.map((c) => c.name).sort(), t.name).toEqual(Object.keys(all[t.name as keyof typeof all]).sort());
  });

  it("tracks metadata on the tables the device writes, pages (10b), memberships (11a), shares (11b), guests' own rows (11d), links (12c), the workspace's switch (12d), comments and notifications (M5), favorites (M1b), and keeps the couldn't-save list on the device", () => {
    const table = (name: string) => AppSchema.tables.find((t) => t.name === name)!;
    const databases = ["database_property", "formula_definition", "database_view", "row_values", "relation_edge", "property_conflicts"];
    const written = ["page", "workspace_member", "page_share", "guest_page", "page_link", "workspace", ...databases, "comment_thread", "comment", "notification", "notification_setting", "favorite"];
    for (const name of written) {
      expect(table(name).trackMetadata, name).toBe(true);
      expect(table(name).ignoreEmptyUpdates, name).toBe(true);
    }
    expect(table("unsaved").localOnly).toBe(true);
    for (const name of SYNCED_TABLES.filter((n) => !written.includes(n))) {
      expect(table(name).trackMetadata, name).toBe(false);
      expect(table(name).localOnly, name).toBe(false);
    }
  });

  it("builds the same schema with @powersync/node's classes, for tests that run a real queue", () => {
    const node = appSchema({ Schema: NodeSchema, Table: NodeTable } as unknown as SchemaLib<NodeSchema>);
    expect(JSON.stringify(node.toJSON())).toBe(JSON.stringify(AppSchema.toJSON()));
  });
});

describe("negative", () => {
  it("would notice a column added to a stream, or a table renamed", () => {
    const added = synced(config.replace("SELECT id, name, links_enabled, slack_team FROM app.workspace", "SELECT id, name, links_enabled, slack_team, plan FROM app.workspace"));
    expect([...added.get("workspace")!]).toContain("plan");
    expect(Object.keys(TABLES.workspace)).not.toContain("plan");
    const renamed = synced("      - SELECT id, name FROM app.legacy_member AS old_member WHERE true");
    expect([...renamed.keys()]).toEqual(["old_member"]);
    // One stream sending a column fewer than another: the union still has it, the query on its own doesn't.
    const fewer = "      - SELECT id, workspace_id, name, account_id FROM app.legacy_member WHERE a\n      - SELECT id, workspace_id, name FROM app.legacy_member WHERE b";
    expect([...synced(fewer).get("legacy_member")!]).toContain("account_id");
    expect(queries(fewer).map(([, columns]) => columns.includes("account_id"))).toEqual([true, false]);
  });

  it("never syncs a write-only column down: the token's hash stays out of the streams and the synced columns (M2 PR 12c)", () => {
    expect([...synced(config).get("page_link")!]).not.toContain("token_hash");
    expect(Object.keys(TABLES.page_link)).not.toContain("token_hash");
    expect(Object.keys(WRITE_ONLY.page_link)).toEqual(["token_hash"]);
  });
});

describe("edge cases", () => {
  it("reads qualified and renamed columns as the device names them", () => {
    const parsed = synced("      - SELECT profile.user_id AS id, profile.name FROM app.profile JOIN app.workspace_member m ON true");
    expect([...parsed.get("profile")!]).toEqual(["id", "name"]);
    expect(synced("not a query\n  - DELETE FROM app.page").size).toBe(0);
  });

  it("indexes only columns its table has", () => {
    for (const t of AppSchema.tables) {
      const names = new Set(t.columns.map((c) => c.name));
      for (const index of t.indexes) for (const c of index.columns) expect(names.has(c.name), `${t.name}.${c.name}`).toBe(true);
    }
  });
});
