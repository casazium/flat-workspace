import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { startRedemption } from "../accounts.ts";
import { acceptInvite, createInvite, ensureWorkspace, revokeInvite } from "../auth.ts";
import { runAdmin, USAGE } from "./admin.ts";

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

async function run(...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, pool, "https://staging.example.test", (line) => lines.push(line));
  return { code, lines };
}
const secretOf = (lines: string[]) => /#([A-Za-z0-9_-]{43})$/.exec(lines.find((l) => l.startsWith("link:"))!)![1]!;
const idOf = (lines: string[]) => /^invite:\s+(\S+),/.exec(lines.find((l) => l.startsWith("invite:"))!)![1]!;

describe("positive", () => {
  it("creates a workspace and prints an invite link that signs people in", async () => {
    const { code, lines } = await run("invite", "w_acme", "Acme", "Studio");
    expect(code).toBe(0);
    expect(lines[0]).toBe("workspace: w_acme (Acme Studio)");
    expect(lines[2]).toMatch(/^link:\s+https:\/\/staging\.example\.test\/invite#[A-Za-z0-9_-]{43}$/);
    const signIn = await acceptInvite(pool, secretOf(lines), "Ada");
    expect(signIn.session).toMatchObject({ workspaceId: "w_acme", workspaceName: "Acme Studio", userName: "Ada" });
  });

  it("makes an account invite with --role, owner included, which only accounts can redeem", async () => {
    const { code, lines } = await run("invite", "w_roles", "Roles", "--role", "owner", "--days", "2");
    expect(code).toBe(0);
    expect(lines[1]).toMatch(/^invite:\s+inv_\S+, role owner, expires /);
    expect(await startRedemption(pool, secretOf(lines))).toMatchObject({ workspace: { id: "w_roles" }, role: "owner" });
    await expect(acceptInvite(pool, secretOf(lines), "Ada")).rejects.toThrow("isn't valid");
    const m1 = await run("invite", "w_roles", "Roles");
    expect(m1.lines[1]).toMatch(/, M1 sign-in, /);
    await expect(startRedemption(pool, secretOf(m1.lines))).rejects.toThrow("isn't valid");
  });

  it("revokes an invite", async () => {
    const { lines } = await run("invite", "w_acme", "Acme");
    expect(await run("revoke", idOf(lines))).toEqual({ code: 0, lines: [`revoked ${idOf(lines)}`] });
    await expect(acceptInvite(pool, secretOf(lines), "Ada")).rejects.toThrow("isn't valid");
  });
});

describe("negative", () => {
  it("prints the usage for unknown commands and missing arguments", async () => {
    for (const argv of [[], ["nope"], ["invite"], ["invite", "w_x"], ["revoke"], ["revoke", "a", "b"]]) {
      expect(await run(...argv)).toEqual({ code: 2, lines: [USAGE] });
    }
  });

  it("refuses bad option values and bad workspace ids and names", async () => {
    expect(await run("invite", "w_x", "X", "--days")).toEqual({ code: 2, lines: ["--days needs a whole number"] });
    expect(await run("invite", "w_x", "X", "--uses", "-1")).toEqual({ code: 2, lines: ["--uses needs a whole number"] });
    await expect(run("invite", "w_x", "X", "--days", "0")).rejects.toThrow("days must be");
    await expect(run("invite", "w_x", "X", "--uses", "0")).rejects.toThrow("maxUses must be");
    await expect(ensureWorkspace(pool, "has space", "X")).rejects.toThrow("workspace id");
    await expect(ensureWorkspace(pool, "w_y", "   ")).rejects.toThrow("workspace name");
    await expect(createInvite(pool, "w_acme", { days: 1.5 })).rejects.toThrow("days must be");
  });

  it("refuses a missing or unknown role, and guest invites until sharing exists", async () => {
    for (const argv of [["--role"], ["--role", "boss"], ["--role", "Owner"]]) {
      expect(await run("invite", "w_x", "X", ...argv)).toEqual({ code: 2, lines: ["--role needs one of owner, admin, member, guest"] });
    }
    expect(await run("invite", "w_guest", "Guest", "--role", "guest")).toEqual({ code: 2, lines: ["guest invites arrive with sharing (M2 PR 8)"] });
    expect((await pool.query("SELECT 1 FROM app.workspace WHERE id = 'w_guest'")).rowCount).toBe(0);
    await expect(createInvite(pool, "w_acme", { role: "guest" })).rejects.toThrow("guest invites arrive");
  });

  it("says when there is no active invite to revoke", async () => {
    expect(await run("revoke", "inv_missing")).toEqual({ code: 1, lines: ["no active invite inv_missing"] });
    const { lines } = await run("invite", "w_acme", "Acme");
    await run("revoke", idOf(lines));
    expect((await run("revoke", idOf(lines))).code).toBe(1);
  });
});

describe("edge cases", () => {
  it("keeps an existing workspace's name, and applies --days and --uses", async () => {
    await run("invite", "w_keep", "First");
    const { lines } = await run("invite", "w_keep", "Second", "--days", "1", "--uses", "1");
    expect(lines[0]).toBe("workspace: w_keep (First)");
    expect(lines[1]).toMatch(/, 1 uses$/);
    const expires = Date.parse(/expires (\S+)/.exec(lines[1]!)![1]!.replace(/,$/, ""));
    expect(Math.abs(expires - Date.now() - 86_400_000)).toBeLessThan(60_000);
    await acceptInvite(pool, secretOf(lines), "One");
    await expect(acceptInvite(pool, secretOf(lines), "Two")).rejects.toThrow("isn't valid");
  });

  it("takes options in any order, and the last --role given", async () => {
    const { code, lines } = await run("invite", "--role", "member", "w_order", "--uses", "3", "Order", "--role", "admin");
    expect(code).toBe(0);
    expect(lines[0]).toBe("workspace: w_order (Order)");
    expect(lines[1]).toMatch(/, role admin, .*, 3 uses$/);
  });

  it("doesn't revoke the same invite twice, and accepts the longest invite", async () => {
    const invite = await createInvite(pool, "w_acme", { days: 365 });
    expect(await revokeInvite(pool, invite.id)).toBe(true);
    expect(await revokeInvite(pool, invite.id)).toBe(false);
  });
});
