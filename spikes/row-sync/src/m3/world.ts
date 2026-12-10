import { readFileSync } from "node:fs";
import type pg from "pg";
import type { Property } from "@workspace/schema";

/**
 * Test and benchmark data for M3's databases, written in-house, on M2's world (ws-a: alice owner, bob member;
 * ws-b: carol). A database is a page; its properties, formula sources and rows are in db/03-m3.sql's tables.
 */

const SQL = readFileSync(new URL("../../db/03-m3.sql", import.meta.url), "utf8");

/** Create M3's tables on a spike database that predates them. Safe to run any number of times. */
export async function ensureM3Schema(db: pg.ClientBase): Promise<void> {
  await db.query(SQL);
}

export async function resetM3(db: pg.ClientBase): Promise<void> {
  await db.query("TRUNCATE database_property, formula_definition, row_values, property_conflicts");
}

/** A property id in packages/schema's shape: p_ and 22 id characters. */
export const pid = (name: string): string => `p_${name.replace(/[^A-Za-z0-9]/g, "").padEnd(22, "_").slice(0, 61)}`;

export async function insertDatabase(db: pg.ClientBase, id: string, workspaceId: string, { scope = "workspace", ownerId }: { scope?: "workspace" | "private"; ownerId?: string } = {}): Promise<void> {
  if ((scope === "private") !== (ownerId !== undefined)) throw new RangeError("private databases need an owner, and only they");
  await db.query(
    "INSERT INTO page (id, workspace_id, scope, scope_id, owner_id, title, sort_key) VALUES ($1, $2, $3, $4, $5, $6, 'a')",
    [id, workspaceId, scope, ownerId ?? workspaceId, ownerId ?? null, `Database ${id}`],
  );
}

export async function insertProperty(db: pg.ClientBase, workspaceId: string, databaseId: string, property: Property, position = "a"): Promise<void> {
  await db.query("INSERT INTO database_property (id, workspace_id, database_id, position, property) VALUES ($1, $2, $3, $4, $5)", [
    property.id,
    workspaceId,
    databaseId,
    position,
    JSON.stringify(property),
  ]);
  if (property.type === "formula") {
    await db.query("INSERT INTO formula_definition (id, workspace_id, database_id) VALUES ($1, $2, $3)", [property.id, workspaceId, databaseId]);
  }
}

/** The ten properties the timings use: one of each writable type, a second text, and a formula. */
export function tenProperties(): Property[] {
  const base = { version: 0, deletedAt: null };
  const options = ["todo", "doing", "done", "blocked"].map((o) => ({ id: o, name: o }));
  return [
    { ...base, id: pid("title"), name: "Title", type: "text" },
    { ...base, id: pid("notes"), name: "Notes", type: "text" },
    { ...base, id: pid("estimate"), name: "Estimate", type: "number", format: "plain" },
    { ...base, id: pid("status"), name: "Status", type: "select", options },
    { ...base, id: pid("tags"), name: "Tags", type: "multiSelect", options },
    { ...base, id: pid("due"), name: "Due", type: "date" },
    { ...base, id: pid("done"), name: "Done", type: "checkbox" },
    { ...base, id: pid("owner"), name: "Owner", type: "person" },
    { ...base, id: pid("link"), name: "Link", type: "url" },
    { ...base, id: pid("score"), name: "Score", type: "formula" },
  ];
}

/** mulberry32: same seed, same rows. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cells for row i of a database with tenProperties(), about the size a real tracker's row has. */
export function cellsFor(i: number, people: readonly string[], seed = 1): Record<string, unknown> {
  const r = rng(seed * 1_000_003 + i);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const statuses = ["todo", "doing", "done", "blocked"];
  const day = 1 + Math.floor(r() * 28);
  return {
    [pid("title")]: `Task ${i}: ${pick(["Fix", "Write", "Check", "Ship", "Plan"])} the ${pick(["importer", "sidebar", "board", "export", "invite"])}`,
    [pid("notes")]: r() < 0.5 ? "Waiting on review from the platform team; see the linked document for details." : null,
    [pid("estimate")]: Math.round(r() * 400) / 4,
    [pid("status")]: pick(statuses),
    [pid("tags")]: statuses.filter(() => r() < 0.3),
    [pid("due")]: `2027-0${1 + Math.floor(r() * 9)}-${String(day).padStart(2, "0")}`,
    [pid("done")]: r() < 0.4,
    [pid("owner")]: pick(people),
    [pid("link")]: `https://example.com/tasks/${i}`,
  };
}

/** Insert `count` rows into a database in batches, with cells from cellsFor. Ids are `${prefix}-${i}`. */
export async function insertRows(db: pg.ClientBase, workspaceId: string, databaseId: string, count: number, { prefix = "r", people = ["alice", "bob"], batch = 5_000 } = {}): Promise<void> {
  if (!Number.isInteger(count) || count < 0) throw new RangeError("count must be a whole number");
  for (let start = 0; start < count; start += batch) {
    const ids: string[] = [];
    const cells: string[] = [];
    for (let i = start; i < Math.min(count, start + batch); i++) {
      ids.push(`${prefix}-${i}`);
      cells.push(JSON.stringify(Object.fromEntries(Object.entries(cellsFor(i, people)).filter(([, v]) => v !== null))));
    }
    await db.query(
      "INSERT INTO row_values (id, workspace_id, database_id, cells) SELECT u.id, $3, $4, u.cells::jsonb FROM unnest($1::text[], $2::text[]) AS u (id, cells)",
      [ids, cells, workspaceId, databaseId],
    );
  }
}
