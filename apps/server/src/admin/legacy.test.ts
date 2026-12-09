import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdmin, USAGE } from "./admin.ts";
import { legacyMembers, linkLegacy } from "./legacy.ts";

/** `admin legacy` and `admin link-legacy` (M2 PR 13b): listing M1's members and linking one to an account. */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

async function run(...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, pool, "https://staging.example.test", (line) => lines.push(line));
  return { code, lines };
}
async function account(id: string, email: string, name: string | null, workspace: string | null, removed = false): Promise<void> {
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $2, true)`, [id, email]);
  if (name !== null) await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [id, name]);
  if (workspace !== null) await pool.query(`INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, 'member', ${removed ? "now()" : "NULL"})`, [workspace, id]);
}
const legacy = (id: string, workspace: string, name: string) => pool.query("INSERT INTO app.legacy_member (id, workspace_id, name) VALUES ($1, $2, $3)", [id, workspace, name]);
const linkOf = async (id: string) => (await pool.query<{ account_id: string | null }>("SELECT account_id FROM app.legacy_member WHERE id = $1", [id])).rows[0]?.account_id;

beforeAll(async () => {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_a', 'A'), ('w_b', 'B')");
  await account("u_ada", "ada@example.test", "Ada Lovelace", "w_a");
  await account("u_bo", "bo@example.test", "Bo", "w_a");
  await account("u_out", "out@example.test", "Outsider", "w_b");
  await account("u_gone", "gone@example.test", "Gone", "w_a", true);
  await account("u_noname", "noname@example.test", null, "w_a");
  await legacy("m_ada", "w_a", "Ada");
  await legacy("m_zed", "w_a", "Zed");
  await legacy("m_b", "w_b", "Bee");
});

describe("positive", () => {
  it("links an M1 member to an account by id, and lists it", async () => {
    expect(await run("link-legacy", "m_ada", "u_ada")).toEqual({ code: 0, lines: ["linked m_ada (Ada, w_a) to Ada Lovelace <ada@example.test> (u_ada)"] });
    expect(await linkOf("m_ada")).toBe("u_ada");
    expect(await run("legacy", "w_a")).toEqual({ code: 0, lines: ["m_ada  Ada  -> Ada Lovelace <ada@example.test> (u_ada)", "m_zed  Zed"] });
  });

  it("links by email address, whatever its case and spaces, and relinks, saying what it was", async () => {
    expect((await run("link-legacy", "m_zed", "  BO@Example.test ")).lines).toEqual(["linked m_zed (Zed, w_a) to Bo <bo@example.test> (u_bo)"]);
    expect((await run("link-legacy", "m_zed", "u_noname")).lines).toEqual(["linked m_zed (Zed, w_a) to (no name) <noname@example.test> (u_noname) (was u_bo)"]);
    expect(await linkOf("m_zed")).toBe("u_noname");
  });
});

describe("negative", () => {
  it("refuses an unknown M1 member or account, and changes nothing", async () => {
    expect(await run("link-legacy", "m_missing", "u_ada")).toEqual({ code: 1, lines: ["no M1 member m_missing"] });
    expect(await run("link-legacy", "m_b", "u_missing")).toEqual({ code: 1, lines: ["no account u_missing"] });
    expect(await run("link-legacy", "m_b", "nobody@example.test")).toEqual({ code: 1, lines: ["no account nobody@example.test"] });
    expect(await linkOf("m_b")).toBeNull();
  });

  it("refuses an account that has never been in the M1 member's workspace", async () => {
    expect(await run("link-legacy", "m_b", "u_ada")).toEqual({ code: 1, lines: ["u_ada has never been in w_b; invite them first"] });
    expect(await linkOf("m_b")).toBeNull();
    // An existing link stays when a relink is refused.
    await run("link-legacy", "m_ada", "u_ada");
    expect((await run("link-legacy", "m_ada", "u_out")).code).toBe(1);
    expect(await linkOf("m_ada")).toBe("u_ada");
  });

  it("prints the usage for the wrong number of arguments", async () => {
    for (const argv of [["legacy"], ["legacy", "w_a", "w_b"], ["link-legacy"], ["link-legacy", "m_ada"], ["link-legacy", "m_ada", "u_ada", "x"]]) {
      expect(await run(...argv)).toEqual({ code: 2, lines: [USAGE] });
    }
  });
});

describe("edge cases", () => {
  it("links an account removed from the workspace since, as it was once there", async () => {
    await legacy("m_gone", "w_a", "Old Gone");
    expect((await run("link-legacy", "m_gone", "u_gone")).code).toBe(0);
    expect(await linkOf("m_gone")).toBe("u_gone");
  });

  it("says when a workspace has no M1 members, and lists one in another workspace on its own", async () => {
    expect(await run("legacy", "w_none")).toEqual({ code: 0, lines: ["no M1 members in w_none"] });
    expect(await run("legacy", "w_b")).toEqual({ code: 0, lines: ["m_b  Bee"] });
  });

  it("relinks to the same account without saying it was", async () => {
    await run("link-legacy", "m_ada", "u_ada");
    expect((await run("link-legacy", "m_ada", "ada@example.test")).lines).toEqual(["linked m_ada (Ada, w_a) to Ada Lovelace <ada@example.test> (u_ada)"]);
  });

  it("unlinks when the account is deleted, and lists the member without a link", async () => {
    await account("u_temp", "temp@example.test", "Temp", "w_a");
    await legacy("m_temp", "w_a", "Old Temp");
    expect((await linkLegacy(pool, "m_temp", "u_temp")).ok).toBe(true);
    await pool.query(`DELETE FROM auth."user" WHERE id = 'u_temp'`);
    expect(await linkOf("m_temp")).toBeNull();
    expect((await legacyMembers(pool, "w_a")).find((m) => m.id === "m_temp")).toEqual({ id: "m_temp", name: "Old Temp", accountId: null, accountName: null, accountEmail: null });
  });

  it("rolls back and rethrows when the database fails mid-link", async () => {
    await account("u_fail", "fail@example.test", "Fail", "w_a");
    await legacy("m_fail", "w_a", "Old Fail");
    // The same database, but the membership check fails, as a lost connection would.
    let used: pg.PoolClient | undefined;
    const failing = {
      connect: async () => {
        const client = await pool.connect();
        used = client;
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        // A proxy, so the pooled connection itself is left as it was.
        return new Proxy(client, {
          get: (target, key) =>
            key === "query"
              ? (text: unknown, ...rest: unknown[]) => (typeof text === "string" && text.includes("app.workspace_member") ? Promise.reject(new Error("connection lost")) : query(text, ...rest))
              : Reflect.get(target, key, target),
        });
      },
    } as unknown as typeof pool;
    await expect(linkLegacy(failing, "m_fail", "u_fail")).rejects.toThrow("connection lost");
    expect(await linkOf("m_fail")).toBeNull();
    // The connection went back to the pool out of its transaction: the next query starts a transaction of its own.
    const fresh = await used!.query<{ fresh: boolean }>("SELECT xact_start = query_start AS fresh FROM pg_stat_activity WHERE pid = pg_backend_pid()");
    expect(fresh.rows).toEqual([{ fresh: true }]);
    expect((await linkLegacy(pool, "m_fail", "u_fail")).ok).toBe(true);
  });
});
