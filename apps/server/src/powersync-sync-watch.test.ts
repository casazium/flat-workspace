import { databaseUrl, migrate, newPool } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkpointOf, lsnNumber, mark, watchSync } from "./sync-watch.ts";

/**
 * The sync watch with PowerSync itself (decision 0186). Like powersync.test.ts, it needs `powersync-app`
 * (spikes/row-sync/docker-compose.yml). Replication is stopped as the watch must catch it: PowerSync runs and its probe
 * is green, but it can't move its checkpoint, because a lock is held on the row that keeps it. The clock is moved by
 * hand, so the lock is held for a moment only: other tests share the service.
 */
const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const STORAGE_URL = process.env["POWERSYNC_STORAGE_URL"] ?? "postgres://spike:spike-local-only@127.0.0.1:54329/powersync_app_storage";
const WAIT_MS = 4_000;
/** Longer than PowerSync takes to pass a marker (0.12 s at most when measured), so standing still for it means something. */
const PASS_MS = 400;
const RESTART_MS = 90_000;
const app = newPool(databaseUrl(), 2);
const storage = newPool(STORAGE_URL, 3);

const live = () =>
  fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
/** Milliseconds until PowerSync's checkpoint is at or past `lsn`. */
async function passed(lsn: string, waitMs = WAIT_MS): Promise<number> {
  const start = Date.now();
  for (;;) {
    const at = await checkpointOf(storage);
    if (at !== null && lsnNumber(at) >= lsnNumber(lsn)) return Date.now() - start;
    if (Date.now() - start > waitMs) throw new Error(`PowerSync didn't pass ${lsn}: it is at ${at}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function watching() {
  const clock = { at: Date.now() };
  // Nobody is emailed: the alert's row is one for the whole database, which other tests share.
  const watch = watchSync({ pool: app, storage, send: null, log: () => {}, now: () => new Date(clock.at) });
  /** A minute for the watch, and in truth long enough for PowerSync to pass the last look's marker. */
  const minute = async () => {
    await new Promise((resolve) => setTimeout(resolve, PASS_MS));
    clock.at += 60_000;
    return (await watch.check()).state;
  };
  return { watch, minute };
}

beforeAll(async () => {
  if (!(await live())) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(app);
  // A service that replaced one that was killed answers its probe while it waits, a minute or so, for the old one's lock.
  await passed(await mark(app), RESTART_MS);
}, RESTART_MS + 10_000);
afterAll(async () => {
  await app.end();
  await storage.end();
});

describe("positive", () => {
  it("passes a marker with no change to any row, so a quiet database isn't a stalled one", async () => {
    await passed(await mark(app));
    await passed(await mark(app));
  });

  it("says sync moves, look after look, while nothing holds PowerSync up", async () => {
    const { watch, minute } = watching();
    await watch.check();
    const states: string[] = [];
    for (let i = 0; i < 7; i++) states.push(await minute());
    // The control for the test below, which does the same with a lock held.
    expect(states).toEqual(Array(7).fill("moving"));
  });
});

describe("negative", () => {
  it("finds replication stopped while the liveness probe is green, and sees it move again", async () => {
    const { watch, minute } = watching();
    await watch.check();
    await passed(await mark(app));
    expect(await minute()).toBe("moving");

    const holder = await storage.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM powersync.sync_rules WHERE state = 'ACTIVE' FOR UPDATE");
      const states: string[] = [];
      // One look may still see a checkpoint saved just before the lock.
      states.push(await minute());
      const held = await checkpointOf(storage);
      for (let i = 0; i < 6; i++) states.push(await minute());
      expect(states.at(-1)).toBe("stalled");
      expect(await checkpointOf(storage)).toBe(held);
      expect(await live()).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await passed(await mark(app));
    expect(await minute()).toBe("moving");
  });
});

describe("edge cases", () => {
  it("passes a marker written in the middle of someone's long transaction", async () => {
    const writer = await app.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT pg_current_xact_id()");
      await passed(await mark(app));
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });
});
