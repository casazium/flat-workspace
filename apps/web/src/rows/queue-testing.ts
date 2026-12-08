import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PowerSyncDatabase, Schema, Table } from "@powersync/node";
import { appSchema, type SchemaLib } from "./schema.ts";

/**
 * PowerSync itself, for tests of what reaches its upload queue (M2 PR 10b): the app's schema on @powersync/node over
 * node:sqlite, never connected, so nothing downloads and the queue only fills. Rows a test needs "from the server"
 * are written and then drained from the queue, which leaves them in place as synced rows would be.
 */
export async function queueDb(): Promise<{ db: PowerSyncDatabase; drain: () => Promise<void>; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "fw-queue-"));
  const db = new PowerSyncDatabase({
    schema: appSchema({ Schema, Table } as unknown as SchemaLib<Schema>),
    database: { dbFilename: "rows.db", dbLocation: dir, implementation: { type: "node:sqlite" } },
  });
  await db.init();
  return {
    db,
    drain: async () => {
      for (let tx = await db.getNextCrudTransaction(); tx !== null; tx = await db.getNextCrudTransaction()) await tx.complete();
    },
    close: async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
