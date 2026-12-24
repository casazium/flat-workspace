import { readFileSync } from "node:fs";
import { migrate } from "@workspace/db";
import { contents, growTo, lost, STATUS, STUDIO, type Version } from "@workspace/db/older-database";
import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import { describe, expect, it } from "vitest";
import { DEV_SECRET } from "@workspace/tokens";
import { buildApp } from "../app.ts";
import { memoryTransport } from "../mail.ts";
import { applyUpload, MAX_AGE_MS, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";

/**
 * Changes sent by past versions of the app, to a database upgraded from the version of that day (decision 0136). A
 * device keeps its copy of the app and its unsent changes while it's offline, or in a tab left open, so this server
 * answers requests written weeks before it. They are recordings of what those versions really sent, with the hash the
 * server of the day gave each change (fixtures/older-apps, which says how they were made): never edit one to pass.
 */
type Op = { op: string; table: string; id: string; data: Record<string, unknown>; metadata: string };
type Recorded = { by: string; headers: Record<string, string>; body: { installId: string; ops: Op[] }; hashes: string[] };
type Recording = { at: number; requests: Recorded[] };

const APPS = ["m2", "m3", "m5", "m7"] as const satisfies readonly Version[];
const CHANGES = { m2: 19, m3: 47, m5: 63, m7: 63 } as const;
const read = (version: Version) => JSON.parse(readFileSync(new URL(`../../fixtures/older-apps/${version}.json`, import.meta.url), "utf8")) as Recording;
const HOUR = 3_600_000;

/** A database of the app's day, upgraded to today's. `before` runs on it as it was. */
async function upgraded(version: Version, use: (db: TestDatabase, recording: Recording) => Promise<void>, before: (db: TestDatabase, recording: Recording) => Promise<void> = async () => {}): Promise<void> {
  const db = await testDatabase(undefined, { migrated: false, max: 4 });
  try {
    const recording = read(version);
    await growTo(db.pool, version);
    await before(db, recording);
    await migrate(db.pool);
    await use(db, recording);
  } finally {
    await db.drop();
  }
}

/** Sends requests in their order, as one device at a time does, and returns every result. */
async function send(db: TestDatabase, requests: readonly Recorded[], now: number): Promise<Result[]> {
  const all: Result[] = [];
  for (const { by, body } of requests) all.push(...(await applyUpload(db.pool, by, parseUpload(body), { now })).results);
  return all;
}
const opIds = (requests: readonly Recorded[]) => requests.flatMap((r) => r.body.ops.map((o) => (JSON.parse(o.metadata) as { opId: string }).opId));
/** The results that aren't `status`, with what they were about, so a failure says which change it was. */
function not(status: string, requests: readonly Recorded[], results: readonly Result[]): unknown[] {
  const ops = requests.flatMap((r) => r.body.ops);
  expect(results).toHaveLength(ops.length);
  return results.flatMap((r, i) => (r.status === status ? [] : [{ ...r, op: ops[i]!.op, table: ops[i]!.table, id: ops[i]!.id }]));
}
/** The server of the day's record of having applied requests, as it stored it. */
async function appliedThen(db: TestDatabase, requests: readonly Recorded[]): Promise<void> {
  for (const { by, body, hashes } of requests) {
    const ids = opIds([{ by, body, hashes, headers: {} }]);
    await db.pool.query("INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status) SELECT $1, $2, o, h, 'applied' FROM unnest($3::text[], $4::text[]) AS t(o, h)", [by, body.installId, ids, hashes]);
  }
}
/** Sends requests to the API as the browsers they came from did: each person signed in, with the headers they sent. */
async function sendOverHttp(db: TestDatabase, requests: readonly Recorded[]): Promise<Result[]> {
  const mail = memoryTransport();
  const ORIGIN = "http://localhost:5173";
  const app = buildApp({ pool: db.pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  const cookies = new Map<string, string>();
  const post = (by: string, url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, payload, headers: { ...headers, origin: ORIGIN, "x-real-ip": `10.7.0.${by.length + by.charCodeAt(2)}`, cookie: cookies.get(by) ?? "" } });
  try {
    const all: Result[] = [];
    for (const { by, headers, body } of requests) {
      if (!cookies.has(by)) {
        const email = `${by.slice(2)}@example.test`;
        expect((await post(by, "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
        const signedIn = await post(by, "/api/auth/sign-in/email-otp", { email, otp: /is (\d{8})/.exec(mail.sent.at(-1)!.text)![1]! });
        expect(signedIn.statusCode).toBe(200);
        cookies.set(by, [signedIn.headers["set-cookie"]!].flat().map((c) => c.split(";")[0]!).join("; "));
      }
      // The route goes by the real clock, so these are changes made just now. The time isn't in the hash.
      const ops = body.ops.map((o) => ({ ...o, metadata: JSON.stringify({ ...(JSON.parse(o.metadata) as object), createdAt: Date.now() }) }));
      const res = await post(by, "/api/sync/upload", { ...body, ops }, headers);
      expect(res.statusCode).toBe(200);
      all.push(...res.json<{ results: Result[] }>().results);
    }
    return all;
  } finally {
    await app.close();
  }
}
const rows = async (db: TestDatabase, sql: string, values: unknown[] = []) => (await db.pool.query(sql, values)).rows as Array<Record<string, unknown>>;

describe("positive", () => {
  it.each(APPS)("saves everything the app of %s sends, on that day's database upgraded since", async (version) => {
    await upgraded(version, async (db, { at, requests }) => {
      expect(opIds(requests)).toHaveLength(CHANGES[version]);
      expect(not("applied", requests, await send(db, requests, at + HOUR))).toEqual([]);

      const pages = await rows(db, "SELECT title, scope, owner_id, parent_id, created_by, kind, trashed_at FROM app.page WHERE title IN ('Trip 🏔 — “plans”', 'Packing', 'Diary', 'Under it', 'Shared by Gus') AND id <> 'p_diary' AND id <> 'p_under_binned' ORDER BY title");
      const made = { scope: "workspace", owner_id: null, parent_id: null, created_by: "u_olu", kind: "page", trashed_at: null };
      expect(pages).toEqual([
        { ...made, title: "Diary", scope: "private", owner_id: "u_olu" },
        { ...made, title: "Packing" },
        { ...made, title: "Shared by Gus", created_by: "u_mel" },
        { ...made, title: "Trip 🏔 — “plans”" },
        { ...made, title: "Under it", parent_id: "p_shared", created_by: "u_gus" },
      ]);
      expect(await rows(db, "SELECT trashed_at FROM app.page WHERE id = 'p_notes'")).toEqual([{ trashed_at: null }]);
      expect(await rows(db, "SELECT user_id, role, removed_at IS NOT NULL AS gone FROM app.workspace_member WHERE workspace_id = $1 AND user_id IN ('u_mel', 'u_ann') ORDER BY user_id", [STUDIO])).toEqual([
        { user_id: "u_ann", role: "member", gone: true },
        { user_id: "u_mel", role: "admin", gone: false },
      ]);
      expect(await rows(db, "SELECT level FROM app.page_share s JOIN app.page p ON p.id = s.page_id WHERE p.title LIKE 'Trip%'")).toEqual([{ level: "edit" }]);
      expect(await rows(db, "SELECT links_enabled FROM app.workspace WHERE id = $1", [STUDIO])).toEqual([{ links_enabled: false }]);
      expect(await rows(db, "SELECT count(*)::int AS n, bool_and(revoked_at IS NOT NULL) AS revoked FROM app.page_link WHERE created_by = 'u_olu'")).toEqual([{ n: 1, revoked: true }]);
    });
  });

  it.each(["m3", "m5", "m7"] as const)("keeps databases whole from the app of %s: cells, both sides of a relation, formulas and views", async (version) => {
    await upgraded(version, async (db, { at, requests }) => {
      await send(db, requests, at + HOUR);
      const [company] = await rows(db, "SELECT v.id, v.cells FROM app.row_values v JOIN app.page p ON p.id = v.id WHERE p.created_by = 'u_olu' AND v.database_id <> 'd_tasks'");
      const cells = Object.values(company!["cells"] as Record<string, unknown>);
      expect(cells).toEqual(expect.arrayContaining(["Ærø 李", true, "u_mel"]));
      expect(cells).not.toContain(12.5);
      expect(await rows(db, "SELECT from_row, to_row FROM app.relation_edge WHERE id <> 'e_1' ORDER BY from_row = 'r_first'")).toEqual([
        { from_row: company!["id"], to_row: "r_first" },
        { from_row: "r_first", to_row: company!["id"] },
      ]);
      // Two quick edits of one formula, the second following the first: neither conflicts.
      expect(await rows(db, "SELECT source, rev FROM app.formula_definition WHERE updated_by = 'u_olu' AND source LIKE '2%'")).toEqual([{ source: "2 + 2", rev: 2 }]);
      expect(await rows(db, "SELECT id FROM app.property_conflicts")).toEqual([{ id: "x_lost" }]);
      expect(await rows(db, "SELECT view->>'name' AS name, view->>'type' AS type FROM app.database_view WHERE database_id = 'd_tasks' ORDER BY position")).toEqual([
        { name: "Table", type: "table" },
        { name: "Kanban", type: "board" },
      ]);
      // Clearing a cell drops the value set aside for it too.
      expect(await rows(db, "SELECT p.sort_key, v.cells ? $1 AS has, v.unconverted <> '{}' AS aside FROM app.row_values v JOIN app.page p ON p.id = v.id WHERE v.id = 'r_first'", [STATUS])).toEqual([{ sort_key: "m", has: false, aside: false }]);
    });
  });

  it.each(["m5", "m7"] as const)("keeps comments, what was read and chosen, and favorites from the app of %s", async (version) => {
    await upgraded(version, async (db, { at, requests }) => {
      await send(db, requests, at + HOUR);
      expect(await rows(db, "SELECT author_id, body #>> '{content,0,content,0,text}' AS text FROM app.comment WHERE thread_id = 't_first' ORDER BY created_at")).toEqual([
        { author_id: "u_mel", text: "When?" },
        { author_id: "u_olu", text: "On Monday" },
      ]);
      expect(await rows(db, "SELECT quote, resolved_at FROM app.comment_thread WHERE created_by = 'u_olu'")).toEqual([{ quote: "Budget", resolved_at: null }]);
      expect(await rows(db, "SELECT read_at IS NOT NULL AS read FROM app.notification WHERE id = 'n_first'")).toEqual([{ read: true }]);
      expect(await rows(db, "SELECT email, slack FROM app.notification_setting WHERE user_id = 'u_olu'")).toEqual([{ email: false, slack: false }]);
      expect(await rows(db, "SELECT p.title FROM app.favorite f JOIN app.page p ON p.id = f.page_id WHERE f.user_id = 'u_olu' ORDER BY f.sort_key")).toEqual([{ title: "Trip 🏔 — “plans”" }, { title: "Shared by Gus" }]);
    });
  });
});

describe("positive, over HTTP", () => {
  it.each(APPS)("answers the app of %s as it asks, with the headers it sent", async (version) => {
    await upgraded(version, async (db, { requests }) => {
      expect(requests.every((r) => "x-changes-by" in r.headers === (version === "m7"))).toBe(true);
      expect(not("applied", requests, await sendOverHttp(db, requests))).toEqual([]);
    });
  });
});

describe("negative", () => {
  it.each(APPS)("refuses the changes of %s from someone who has left since, and changes nothing", async (version) => {
    await upgraded(version, async (db, { at, requests }) => {
      await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = ANY ($1)", [["u_olu", "u_gus"]]);
      await db.pool.query("DELETE FROM app.page_share WHERE user_id = 'u_gus'");
      await db.pool.query("DELETE FROM app.guest_page WHERE user_id = 'u_gus'");
      const before = await contents(db.pool);
      const results = await send(db, requests, at + HOUR);
      // Marking a notification of theirs read, and moving or taking off a star, need no access: with theirs gone since
      // they left, these find nothing and are no error.
      const own = version === "m5" || version === "m7" ? ["notification PATCH", "favorite PATCH", "favorite DELETE"] : [];
      const ops = requests.flatMap((r) => r.body.ops);
      expect(results.flatMap((r, i) => (r.status === "applied" ? [`${ops[i]!.table} ${ops[i]!.op}`] : []))).toEqual(own);
      const after = await contents(db.pool);
      expect(lost(before, after)).toEqual([]);
      for (const [table, was] of before) if (table !== "app.write_ledger") expect([table, after.get(table)!.size]).toEqual([table, was.size]);
    });
  });

  it("refuses a change sent again saying something else, and keeps what was saved", async () => {
    await upgraded("m2", async (db, { at, requests }) => {
      const [create, rename] = requests as [Recorded, Recorded];
      await send(db, [create, rename], at + HOUR);
      const op = rename.body.ops[0]!;
      const altered = { ...rename, body: { ...rename.body, ops: [{ ...op, data: { ...op.data, title: "Altered" } }] } };
      expect((await send(db, [altered], at + HOUR)).map((r) => r.status)).toEqual(["rejected:payload_mismatch"]);
      expect(await rows(db, "SELECT title FROM app.page WHERE id = $1", [op.id])).toEqual([{ title: "Trip 🏔 — “plans”" }]);
    });
  });

  it("answers changes too old to apply as expired, each of them, so the device's queue moves on", async () => {
    await upgraded("m7", async (db, { at, requests }) => {
      const before = await contents(db.pool);
      expect(not("expired", requests, await send(db, requests, at + MAX_AGE_MS + 1))).toEqual([]);
      expect(lost(before, await contents(db.pool))).toEqual([]);
    });
  });
});

describe("edge cases", () => {
  it.each(APPS)("knows the changes of %s it saved before the upgrade when they're sent again, and saves none twice", async (version) => {
    // The answer was lost, and the server was upgraded before the device asked again.
    await upgraded(
      version,
      async (db, { at, requests }) => {
        const before = await contents(db.pool);
        const results = await send(db, requests, at + HOUR);
        expect(not("duplicate", requests, results)).toEqual([]);
        expect(results.every((r) => r.originalStatus === "applied")).toBe(true);
        const after = await contents(db.pool);
        expect(lost(before, after)).toEqual([]);
        for (const [table, was] of before) expect([table, after.get(table)!.size]).toEqual([table, was.size]);
      },
      (db, { requests }) => appliedThen(db, requests),
    );
  });

  it.each(APPS)("goes on where the app of %s stopped when half its changes were saved, and it sends them all again", async (version) => {
    await upgraded(version, async (db, { at, requests }) => {
      const half = Math.floor(requests.length / 2);
      const first = await send(db, requests.slice(0, half), at + HOUR);
      const again = await send(db, requests, at + 2 * HOUR);
      expect(again.map((r) => r.status)).toEqual([...first.map(() => "duplicate"), ...again.slice(first.length).map(() => "applied")]);
    });
  });

  it.each(APPS)("gives each change of %s the hash that day's server gave it", (version) => {
    for (const { body, hashes } of read(version).requests) expect(parseUpload(body).ops.map((o) => o.hash)).toEqual(hashes);
  });

  it("saves the last change still in time, on the day it would expire", async () => {
    await upgraded("m5", async (db, { at, requests }) => {
      expect(not("applied", requests, await send(db, requests, at + MAX_AGE_MS))).toEqual([]);
    });
  });

  it("takes everything waiting on a device in one request, as many changes as one may hold", async () => {
    await upgraded("m7", async (db, { at, requests }) => {
      const mine = requests.filter((r) => r.by === "u_olu");
      const together: Recorded = { ...mine[0]!, body: { ...mine[0]!.body, ops: mine.flatMap((r) => r.body.ops) } };
      expect(not("applied", [together], await send(db, [together], at + HOUR))).toEqual([]);
    });
  });
});
