import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PowerSyncDatabase } from "@powersync/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAGE_COLUMNS, PageSchema } from "./schema.ts";

// What reaches PowerSync's upload queue for M2's local writes. No service needed: the queue is local.
let dir: string;
let db: PowerSyncDatabase;
const meta = (opId: string) => JSON.stringify({ opId, createdAt: 1 });
async function drain() {
  const out: { op: string; table: string; id: string; data: unknown; metadata: string | undefined }[] = [];
  for (let tx = await db.getNextCrudTransaction(); tx; tx = await db.getNextCrudTransaction()) {
    for (const c of tx.crud) out.push({ op: c.op, table: c.table, id: c.id, data: c.opData, metadata: c.metadata });
    await tx.complete();
  }
  return out;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ps-m2-schema-"));
  db = new PowerSyncDatabase({ schema: PageSchema, database: { dbFilename: "q.db", dbLocation: dir, implementation: { type: "node:sqlite" } } });
  await db.init();
  await db.execute("INSERT INTO page (id, title, sort_key, _metadata) VALUES ('p1', 'a', 'a', ?)", [meta("o1")]);
  await drain();
});
afterEach(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("positive", () => {
  it("queues a delete written as `_deleted` as a DELETE that carries the metadata", async () => {
    await db.execute("UPDATE page SET _deleted = TRUE, _metadata = ? WHERE id = 'p1'", [meta("o-del")]);
    expect(await drain()).toEqual([{ op: "DELETE", table: "page", id: "p1", data: undefined, metadata: meta("o-del") }]);
    expect(await db.getAll("SELECT id FROM page")).toEqual([]);
  });

  it("queues creates and updates with their metadata, and only the changed columns", async () => {
    await db.execute("INSERT INTO page (id, title, sort_key, _metadata) VALUES ('p2', 'b', 'b', ?)", [meta("o2")]);
    await db.execute("UPDATE page SET title = 'c', _metadata = ? WHERE id = 'p2'", [meta("o3")]);
    expect(await drain()).toEqual([
      { op: "PUT", table: "page", id: "p2", data: { title: "b", sort_key: "b" }, metadata: meta("o2") },
      { op: "PATCH", table: "page", id: "p2", data: { title: "c" }, metadata: meta("o3") },
    ]);
  });
});

describe("negative", () => {
  it("queues a plain DELETE with no metadata, which is why deletes are written as updates", async () => {
    await db.execute("DELETE FROM page WHERE id = 'p1'");
    expect(await drain()).toEqual([{ op: "DELETE", table: "page", id: "p1", data: undefined, metadata: undefined }]);
  });

  it("queues nothing for an update to a row the device doesn't hold (a guest's `page` table is empty)", async () => {
    await db.execute("UPDATE page SET title = 'x', _metadata = ? WHERE id = 'not-here'", [meta("o4")]);
    expect(await drain()).toEqual([]);
  });
});

describe("edge cases", () => {
  it("drops an update that changes only `_metadata`: its opId never reaches the server", async () => {
    await db.execute("UPDATE page SET title = 'a', _metadata = ? WHERE id = 'p1'", [meta("o5")]);
    expect(await drain()).toEqual([]);
  });

  it("tracks metadata on guest_page too, so guests' writes carry opIds", async () => {
    await db.execute("INSERT INTO guest_page (id, title, sort_key, _metadata) VALUES ('u:p9', 't', 'a', ?)", [meta("o6")]);
    expect((await drain())[0]).toMatchObject({ op: "PUT", table: "guest_page", id: "u:p9", metadata: meta("o6") });
  });

  it("lists the page columns the client writes", () => {
    expect(PAGE_COLUMNS).toEqual(["workspace_id", "scope", "scope_id", "owner_id", "parent_id", "title", "icon", "sort_key", "trashed_at"]);
  });
});
