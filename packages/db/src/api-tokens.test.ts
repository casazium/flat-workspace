import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0033 (M6 PR 3a, decision 0083): API tokens, stored as a hash with a short prefix; a person's tokens stop
 * when they leave the workspace or become a guest, and don't come back; and the rate limits' counts.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const hash = () => createHash("sha256").update(randomBytes(32)).digest();
const token = (id: string, user = "cy", more: Record<string, unknown> = {}) => {
  const row = { id, workspace_id: "w1", user_id: user, name: "Laptop", level: "read", hash: hash(), prefix: "fw_abcDEF", ...more };
  const keys = Object.keys(row);
  return q(`INSERT INTO app.api_token (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
};
const revoked = async () =>
  (await q("SELECT id, revoked_at IS NOT NULL AS revoked, revoked_by FROM app.api_token ORDER BY id")).rows as Array<{ id: string; revoked: boolean; revoked_by: string | null }>;
const member = (user: string, role: string) => q("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ('w1', $1, $2, $1)", [user, role]);
const count = (kind: string, id: string, minute: string) =>
  q("INSERT INTO app.api_call_count (kind, id, minute, calls) VALUES ($1, $2, $3, 1) ON CONFLICT (kind, id, minute) DO UPDATE SET calls = app.api_call_count.calls + 1 RETURNING calls", [kind, id, minute]);

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.api_call_count");
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of ["ada", "cy", "dee"]) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
  await member("ada", "owner");
  await member("cy", "member");
  await member("dee", "member");
});

describe("positive", () => {
  it("keeps a token as its hash, prefix, level and expiry, with nothing that could be used as the token", async () => {
    await token("tok_aaaaaaaaaaaaaaaa", "cy", { level: "trash", expires_at: new Date(Date.now() + 86_400_000) });
    const [row] = (await q("SELECT * FROM app.api_token")).rows;
    expect(row).toMatchObject({ id: "tok_aaaaaaaaaaaaaaaa", user_id: "cy", level: "trash", prefix: "fw_abcDEF", revoked_at: null, last_used_at: null });
    expect(row.hash).toHaveLength(32);
    expect(Object.keys(row).sort()).toEqual([
      "client_id", "client_kind", "created_at", "expires_at", "hash", "id", "last_used_at", "level", "name", "prefix", "refreshable", "registered_client", "revoked_at", "revoked_by", "user_id", "workspace_id",
    ]);
    // A plain token has no client (connected apps, migration 0034, are tested in oauth.test.ts).
    expect([row.client_kind, row.client_id, row.registered_client]).toEqual([null, null, null]);
  });

  it("stops a person's tokens when they're removed, and only theirs, only in that workspace", async () => {
    await member("cy", "member").catch(() => undefined);
    await q("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ('w2', 'cy', 'member', 'cy')");
    await token("tok_cy_one_aaaaaaaaa");
    await token("tok_cy_two_aaaaaaaaa", "cy", { workspace_id: "w2" });
    await token("tok_dee_aaaaaaaaaaaa", "dee");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'cy'");
    expect(await revoked()).toEqual([
      { id: "tok_cy_one_aaaaaaaaa", revoked: true, revoked_by: null },
      { id: "tok_cy_two_aaaaaaaaa", revoked: false, revoked_by: null },
      { id: "tok_dee_aaaaaaaaaaaa", revoked: false, revoked_by: null },
    ]);
  });

  it("stops them when the person becomes a guest, or their membership row is deleted", async () => {
    await token("tok_cy_aaaaaaaaaaaaa");
    await token("tok_dee_aaaaaaaaaaaa", "dee");
    await q("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = 'cy'");
    await q("DELETE FROM app.workspace_member WHERE user_id = 'dee'");
    expect((await revoked()).map((r) => r.revoked)).toEqual([true, true]);
  });

  it("counts calls a minute per token and per workspace", async () => {
    const minute = "2026-12-14T10:05:00Z";
    expect((await count("token", "tok_a", minute)).rows[0].calls).toBe(1);
    expect((await count("token", "tok_a", minute)).rows[0].calls).toBe(2);
    expect((await count("token", "tok_a", "2026-12-14T10:06:00Z")).rows[0].calls).toBe(1);
    expect((await count("workspace", "w1", minute)).rows[0].calls).toBe(1);
  });

  it("goes with its workspace or its person", async () => {
    await token("tok_cy_aaaaaaaaaaaaa");
    await token("tok_dee_aaaaaaaaaaaa", "dee");
    await q('DELETE FROM auth."user" WHERE id = \'cy\'');
    expect((await revoked()).map((r) => r.id)).toEqual(["tok_dee_aaaaaaaaaaaa"]);
    await q("DELETE FROM app.workspace WHERE id = 'w1'");
    expect(await revoked()).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses a bad id, name, level, hash or prefix", async () => {
    await expect(token("bad")).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { name: "" })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { name: " padded " })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { name: "x".repeat(101) })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { level: "admin" })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { hash: Buffer.alloc(31) })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { prefix: "fw_abcDEFg" })).rejects.toThrow(/check/);
    await expect(token("tok_aaaaaaaaaaaaaaaa", "cy", { prefix: "xx_abcDEF" })).rejects.toThrow(/check/);
  });

  it("refuses a second token with the same hash, an expiry before it was made, and a revoker without a revocation", async () => {
    const same = hash();
    await token("tok_aaaaaaaaaaaaaaaa", "cy", { hash: same });
    await expect(token("tok_bbbbbbbbbbbbbbbb", "cy", { hash: same })).rejects.toThrow(/unique/);
    await expect(token("tok_cccccccccccccccc", "cy", { expires_at: new Date(Date.now() - 1000) })).rejects.toThrow(/check/);
    await expect(token("tok_dddddddddddddddd", "cy", { revoked_by: "ada" })).rejects.toThrow(/check/);
  });

  it("refuses a count that isn't on a whole minute, an unknown kind, or none", async () => {
    await expect(count("token", "tok_a", "2026-12-14T10:05:30Z")).rejects.toThrow(/check/);
    await expect(count("person", "cy", "2026-12-14T10:05:00Z")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.api_call_count (kind, id, minute, calls) VALUES ('token', 'tok_a', '2026-12-14T10:05:00Z', 0)")).rejects.toThrow(/check/);
  });

  it("isn't published to devices", async () => {
    const published = (await q("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' AND tablename LIKE 'api_%'")).rows;
    expect(published).toEqual([]);
  });
});

describe("edge cases", () => {
  it("a person invited again, or made a member again, doesn't get their old tokens back", async () => {
    await token("tok_cy_aaaaaaaaaaaaa");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'cy'");
    await q("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = 'cy'");
    await token("tok_dee_aaaaaaaaaaaa", "dee");
    await q("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = 'dee'");
    await q("UPDATE app.workspace_member SET role = 'member' WHERE user_id = 'dee'");
    expect((await revoked()).map((r) => r.revoked)).toEqual([true, true]);
  });

  it("other changes to a membership, and a member made an admin, leave tokens alone", async () => {
    await token("tok_cy_aaaaaaaaaaaaa");
    await q("UPDATE app.workspace_member SET name = 'Cy' WHERE user_id = 'cy'");
    await q("UPDATE app.workspace_member SET role = 'admin' WHERE user_id = 'cy'");
    expect((await revoked()).map((r) => r.revoked)).toEqual([false]);
  });

  it("an already revoked token keeps who revoked it and when", async () => {
    await token("tok_cy_aaaaaaaaaaaaa", "cy", { revoked_at: new Date("2026-12-01T00:00:00Z"), revoked_by: "ada" });
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'cy'");
    const [row] = (await q("SELECT revoked_at, revoked_by FROM app.api_token")).rows;
    expect(row).toEqual({ revoked_at: new Date("2026-12-01T00:00:00Z"), revoked_by: "ada" });
  });

  it("takes names of 1 and 100 characters, Unicode included, and ids at both lengths", async () => {
    await token("tok_aaaaaaaaaaaaaaaa", "cy", { name: "é" });
    await token(`tok_${"b".repeat(64)}`, "cy", { name: "ü".repeat(100) });
    await expect(token(`tok_${"c".repeat(65)}`)).rejects.toThrow(/check/);
    await expect(token(`tok_${"d".repeat(15)}`)).rejects.toThrow(/check/);
  });

  it("a revoker whose account goes leaves the token revoked", async () => {
    await token("tok_cy_aaaaaaaaaaaaa", "cy", { revoked_at: new Date(), revoked_by: "ada" });
    await q('DELETE FROM auth."user" WHERE id = \'ada\'');
    expect(await revoked()).toEqual([{ id: "tok_cy_aaaaaaaaaaaaa", revoked: true, revoked_by: null }]);
  });
});
