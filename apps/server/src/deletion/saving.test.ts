import { testDatabase } from "@workspace/db/testing";
import { acquire, append, compact, PageNotFound } from "@workspace/sync/store";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { purgeRemovedPrivate } from "../private.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { deleteAccount, purgeDeletedWorkspaces } from "./deletion.ts";

/**
 * Deleting pages for good while the page service saves one of them (decision 0157). Each takes the page before its
 * text, so one waits for the other. Taken the other way round, each would wait for the other until Postgres stopped one.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_saving_${++n}`;
const one = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rowCount;

type Seeded = { workspace: string; user: string; parent: string; page: string; other: string; doc: Y.Doc; epoch: number };
/** A page with a text, in another; and a page of its own. The user is the workspace's only member. */
async function seeded(scope: "workspace" | "private" = "workspace"): Promise<Seeded> {
  const [workspace, user, parent, page, other] = [id("w"), id("u"), id("p"), id("p"), id("p")];
  await one("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [workspace]);
  await one(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  await one("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [workspace, user]);
  const doc = new Y.Doc();
  doc.getText("t").insert(0, "Words");
  for (const [p, under] of [[parent, null], [page, parent], [other, null]] as const) {
    await one("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, scope, owner_id, created_by, trashed_at) VALUES ($1, $2, $3, 'a', $4, $5, $6, now())", [p, workspace, under, scope, scope === "private" ? user : null, user]);
    await one("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [p, Y.encodeStateAsUpdate(doc)]);
  }
  return { workspace, user, parent, page, other, doc, epoch: await acquire(pool, page) };
}

/** The pool, running `work` once just before the first statement holding `sql`. */
function before(sql: string, work: () => Promise<void>): pg.Pool {
  let left = 1;
  const wrap = <T extends object>(on: T): T =>
    new Proxy(on, {
      get(t, k) {
        if (k === "connect") return async () => wrap(await (t as unknown as pg.Pool).connect());
        if (k === "query") {
          return async (...a: unknown[]) => {
            if (typeof a[0] === "string" && a[0].includes(sql) && left-- > 0) await work();
            return (t as unknown as { query: (...a: unknown[]) => unknown }).query(...a);
          };
        }
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  return wrap(pool);
}

const words = (doc: Y.Doc) => () => Y.encodeStateAsUpdate(doc);
/** What the page service does that changes a text's row twice, and the statement before which it can still clash. */
const SAVES: Record<string, { last: string; save: (on: pg.Pool, s: Seeded) => Promise<unknown> }> = {
  "its text is tidied": { last: "SET snapshot = $2", save: (on, s) => compact(on, s.page, s.epoch, words(s.doc)) },
  "an agent's change is saved": {
    last: "GREATEST(credited_seq, $2)",
    save: async (on, s) => {
      // A person's words first, so that they're kept as a version before the agent's.
      await append(pool, s.page, s.epoch, words(s.doc)(), { author: s.user, spans: [] });
      return append(on, s.page, s.epoch, words(s.doc)(), { author: s.user, spans: [], before: { kind: "agent", snapshot: words(s.doc)(), agent: { via: "chat", key: "k", name: "Helper" } } });
    },
  },
};

async function upload(s: Seeded, page: string): Promise<void> {
  const op = { op: "DELETE" as const, table: "page" as const, id: page, data: {} };
  const { results } = await applyUpload(pool, s.user, { installId: id("i"), ops: [{ ...op, opId: id("o"), createdAt: Date.now(), hash: hashOp(op as Op) } as Op] }, { forGood: true });
  expect(results).toMatchObject([{ status: "applied" }]);
}
const DELETIONS: [string, "workspace" | "private", (s: Seeded) => Promise<unknown>][] = [
  ["a member deletes the page", "workspace", (s) => upload(s, s.page)],
  ["a member deletes the page it's in", "workspace", (s) => upload(s, s.parent)],
  ["a removed member's Private pages go", "private", async (s) => {
    await one("UPDATE app.workspace_member SET removed_at = now() - interval '40 days' WHERE user_id = $1", [s.user]);
    await purgeRemovedPrivate(pool);
  }],
  ["a deleted workspace goes", "workspace", async (s) => {
    await one("UPDATE app.workspace SET deleted_at = now() - interval '400 days' WHERE id = $1", [s.workspace]);
    expect((await purgeDeletedWorkspaces(pool)).purged).toContain(s.workspace);
  }],
  ["its writer's account goes", "private", (s) => deleteAccount(pool, s.user)],
];

/** Starts `work` and answers once it waits for a lock, or has ended. */
async function untilWaiting(work: Promise<unknown>): Promise<void> {
  let ended = false;
  work.then(() => (ended = true), () => (ended = true));
  for (const until = Date.now() + 10_000; !ended; await new Promise((r) => setTimeout(r, 5))) {
    if ((await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount! > 0) return;
    if (Date.now() > until) throw new Error("the deletion neither waited nor ended");
  }
}

describe("positive", () => {
  for (const [saving, { last, save }] of Object.entries(SAVES)) {
    it.each(DELETIONS)(`saves and deletes when ${saving} as %s`, async (_what, scope, remove) => {
      const s = await seeded(scope);
      let removed: Promise<unknown> | undefined;
      const on = before(last, async () => {
        removed = remove(s);
        await untilWaiting(removed);
      });
      const [saved, gone] = [await save(on, s).then(() => "saved", (e: Error) => e.message), await removed!.then(() => "deleted", (e: Error) => e.message)];
      expect([saved, gone]).toEqual(["saved", "deleted"]);
      expect(await one("SELECT 1 FROM app.page WHERE id = $1", [s.page])).toBe(0);
      expect(await one("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [s.page])).toBe(0);
    }, 20_000);
  }
});

describe("negative", () => {
  it("doesn't save a page deleted first, and says it's gone", async () => {
    const s = await seeded();
    await upload(s, s.page);
    for (const { save } of Object.values(SAVES)) await expect(save(pool, s)).rejects.toThrow(PageNotFound);
  });
});

describe("edge cases", () => {
  it("doesn't hold up a page's own changes, or another page's deletion, while a text is tidied", async () => {
    const s = await seeded();
    const on = before("SET snapshot = $2", async () => {
      const client = await pool.connect();
      try {
        await client.query("SET lock_timeout = '2s'");
        await client.query("UPDATE app.page SET title = 'New name', trashed_at = NULL, parent_id = NULL, sort_key = 'b' WHERE id = $1", [s.page]);
        await client.query("DELETE FROM app.page WHERE id = $1", [s.other]);
      } finally {
        client.release(true);
      }
    });
    await compact(on, s.page, s.epoch, words(s.doc));
    expect(await one("SELECT 1 FROM app.page WHERE id = $1 AND title = 'New name' AND parent_id IS NULL", [s.page])).toBe(1);
    expect(await one("SELECT 1 FROM app.page WHERE id = $1", [s.other])).toBe(0);
  });
});
