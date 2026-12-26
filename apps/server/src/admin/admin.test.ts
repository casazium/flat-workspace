import { testDatabase } from "@workspace/db/testing";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { DiskFiles } from "../attachments/files.ts";
import { startRedemption } from "../accounts.ts";
import { createInvite, ensureWorkspace, revokeInvite } from "../invites.ts";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { CHECKS_TO_DELETE } from "../attachments/removed.ts";
import { docOf, paragraph, TestWorkspace } from "../exports/testing.ts";
import { runAdmin, USAGE } from "./admin.ts";

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

async function run(...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, pool, "https://staging.example.test", (line) => lines.push(line));
  return { code, lines };
}
/** An account with `count` sessions; returns its address. */
let people = 0;
async function signedIn(count: number, email = `admin-person${people + 1}@example.test`): Promise<string> {
  const id = `u_admin_${++people}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'P', $2, true)`, [id, email]);
  for (let i = 0; i < count; i++) {
    await pool.query(`INSERT INTO auth."session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES ($1, now() + interval '1 day', $1, now(), now(), $2)`, [`${id}_s${i}`, id]);
  }
  return email;
}
const sessionsOf = async (email: string) => Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM auth."session" s JOIN auth."user" u ON u.id = s."userId" WHERE u.email = $1`, [email])).rows[0]!.n);

const secretOf = (lines: string[]) => /#([A-Za-z0-9_-]{43})$/.exec(lines.find((l) => l.startsWith("link:"))!)![1]!;
const idOf = (lines: string[]) => /^invite:\s+(\S+),/.exec(lines.find((l) => l.startsWith("invite:"))!)![1]!;
/** The invite's row, as `admin invite` stored it. */
const stored = async (lines: string[]) =>
  (await pool.query<{ role: string | null; max_uses: number | null; created_by: string | null }>("SELECT role, max_uses, created_by FROM app.invite WHERE id = $1", [idOf(lines)])).rows[0]!;

describe("positive", () => {
  it("creates a workspace and prints an invite link that an account redeems with the role given", async () => {
    const { code, lines } = await run("invite", "w_acme", "Acme", "Studio", "--role", "member");
    expect(code).toBe(0);
    expect(lines[0]).toBe("workspace: w_acme (Acme Studio)");
    expect(lines[1]).toMatch(/^invite:\s+inv_\S+, role member, expires \S+$/);
    expect(lines[2]).toMatch(/^link:\s+https:\/\/staging\.example\.test\/invite#[A-Za-z0-9_-]{43}$/);
    expect(await startRedemption(pool, secretOf(lines))).toMatchObject({ workspace: { id: "w_acme", name: "Acme Studio" }, role: "member" });
    expect(await stored(lines)).toEqual({ role: "member", max_uses: null, created_by: null });
  });

  it("makes an invite for each role, owner included: how a workspace gets its first owner", async () => {
    for (const role of ["owner", "admin", "member", "guest"]) {
      const { code, lines } = await run("invite", "w_roles", "Roles", "--role", role, "--days", "2");
      expect(code).toBe(0);
      expect(lines[1]).toMatch(new RegExp(`^invite:\\s+inv_\\S+, role ${role}, expires `));
      expect(await startRedemption(pool, secretOf(lines))).toMatchObject({ workspace: { id: "w_roles" }, role });
    }
  });

  it("signs one account out everywhere, and leaves others signed in (M7 PR 6b)", async () => {
    const lost = await signedIn(2);
    const other = await signedIn(1);
    expect(await run("sign-out", lost)).toEqual({ code: 0, lines: [`ended 2 sessions of ${lost}`] });
    expect([await sessionsOf(lost), await sessionsOf(other)]).toEqual([0, 1]);
  });

  it("revokes an invite", async () => {
    const { lines } = await run("invite", "w_acme", "Acme", "--role", "member");
    expect(await run("revoke", idOf(lines))).toEqual({ code: 0, lines: [`revoked ${idOf(lines)}`] });
    await expect(startRedemption(pool, secretOf(lines))).rejects.toThrow("isn't valid");
  });
});

describe("negative", () => {
  it("prints the usage for unknown commands and missing arguments", async () => {
    for (const argv of [[], ["nope"], ["invite"], ["invite", "w_x"], ["invite", "w_x", "--role", "member"], ["revoke"], ["revoke", "a", "b"], ["sign-out"], ["sign-out", "u_123"], ["sign-out", "a@b.test", "--all"]]) {
      expect(await run(...argv)).toEqual({ code: 2, lines: [USAGE] });
    }
  });

  it("says when an address has no sessions to end (M7 PR 6b)", async () => {
    const idle = await signedIn(0);
    expect(await run("sign-out", idle)).toEqual({ code: 1, lines: [`no sessions for ${idle}`] });
    expect(await run("sign-out", "nobody@example.test")).toEqual({ code: 1, lines: ["no sessions for nobody@example.test"] });
  });

  it("refuses an invite without a role, M1's sign-in being gone, and makes nothing", async () => {
    expect(USAGE).toContain("--role owner|admin|member|guest");
    expect(await run("invite", "w_no_role", "No", "role")).toEqual({ code: 2, lines: [USAGE] });
    expect(await run("invite", "w_no_role", "No", "--days", "3", "--uses", "2")).toEqual({ code: 2, lines: [USAGE] });
    expect((await pool.query("SELECT 1 FROM app.workspace WHERE id = 'w_no_role'")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM app.invite WHERE workspace_id = 'w_no_role'")).rowCount).toBe(0);
  });

  it("refuses bad option values and bad workspace ids and names", async () => {
    expect(await run("invite", "w_x", "X", "--role", "member", "--days")).toEqual({ code: 2, lines: ["--days needs a whole number"] });
    expect(await run("invite", "w_x", "X", "--role", "member", "--uses", "-1")).toEqual({ code: 2, lines: ["--uses needs a whole number"] });
    await expect(run("invite", "w_x", "X", "--role", "member", "--days", "0")).rejects.toThrow("days must be");
    await expect(run("invite", "w_x", "X", "--role", "member", "--uses", "0")).rejects.toThrow("maxUses must be");
    await expect(ensureWorkspace(pool, "has space", "X")).rejects.toThrow("a workspace id is 1 to 200 printable ASCII characters, with no spaces");
    await expect(ensureWorkspace(pool, "w_y", "   ")).rejects.toThrow("workspace name");
    await expect(createInvite(pool, "w_acme", { role: "member", days: 1.5 })).rejects.toThrow("days must be");
    await expect(createInvite(pool, "w_acme", { role: "member", days: 366 })).rejects.toThrow("days must be");
    await expect(createInvite(pool, "w_acme", { role: "member", maxUses: 1.5 })).rejects.toThrow("maxUses must be");
  });

  it("refuses a missing or unknown role, and makes nothing when it does", async () => {
    for (const argv of [["--role"], ["--role", "boss"], ["--role", "Owner"], ["--role", "guests"]]) {
      expect(await run("invite", "w_bad_role", "X", ...argv)).toEqual({ code: 2, lines: ["--role needs one of owner, admin, member, guest"] });
    }
    expect((await pool.query("SELECT 1 FROM app.workspace WHERE id = 'w_bad_role'")).rowCount).toBe(0);
  });

  it("says when there is no active invite to revoke", async () => {
    expect(await run("revoke", "inv_missing")).toEqual({ code: 1, lines: ["no active invite inv_missing"] });
    const { lines } = await run("invite", "w_acme", "Acme", "--role", "guest");
    await run("revoke", idOf(lines));
    expect((await run("revoke", idOf(lines))).code).toBe(1);
  });
});

describe("edge cases", () => {
  it("keeps an existing workspace's name, and applies --days and --uses", async () => {
    await run("invite", "w_keep", "First", "--role", "member");
    const { lines } = await run("invite", "w_keep", "Second", "--role", "member", "--days", "1", "--uses", "1");
    expect(lines[0]).toBe("workspace: w_keep (First)");
    expect(lines[1]).toMatch(/, 1 uses$/);
    const expires = Date.parse(/expires (\S+)/.exec(lines[1]!)![1]!.replace(/,$/, ""));
    expect(Math.abs(expires - Date.now() - 86_400_000)).toBeLessThan(60_000);
    expect(await stored(lines)).toEqual({ role: "member", max_uses: 1, created_by: null });
  });

  it("refuses a workspace id a browser couldn't send, and makes nothing", async () => {
    for (const id of ["w_café", "w_李", "w_🙂", "w\u00a0x", "w\u007f", "x".repeat(201), ""]) {
      await expect(run("invite", id, "Name", "--role", "owner"), JSON.stringify(id)).rejects.toThrow("printable ASCII");
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.workspace WHERE id !~ '^[!-~]+$' OR length(id) > 200")).rows[0].n).toBe(0);
  });

  it("takes a workspace id at each end of printable ASCII, and of 1 and 200 characters", async () => {
    for (const id of ["!", "~", "w!~#$%&'()*+,-./:;<=>?@[\\]^_`{|}", "z".repeat(200)]) {
      const { code, lines } = await run("invite", id, "Edges", "--role", "member");
      expect([id, code]).toEqual([id, 0]);
      expect(lines[0]).toBe(`workspace: ${id} (Edges)`);
    }
  });

  it("keeps a Unicode workspace name, and takes --days 1 and --uses 1 exactly", async () => {
    const { code, lines } = await run("invite", "w_unicode", "Café", "李", "Studio", "--role", "guest", "--days", "1", "--uses", "1");
    expect(code).toBe(0);
    expect(lines[0]).toBe("workspace: w_unicode (Café 李 Studio)");
    expect(await stored(lines)).toEqual({ role: "guest", max_uses: 1, created_by: null });
  });

  it("doesn't take --role as another option's value, or a role as a name word", async () => {
    expect(await run("invite", "w_v", "V", "--days", "--role", "member")).toEqual({ code: 2, lines: ["--days needs a whole number"] });
    expect(await run("invite", "w_v", "V", "member")).toEqual({ code: 2, lines: [USAGE] });
    expect((await pool.query("SELECT 1 FROM app.workspace WHERE id = 'w_v'")).rowCount).toBe(0);
  });

  it("takes options in any order, and the last --role given", async () => {
    const { code, lines } = await run("invite", "--role", "member", "w_order", "--uses", "3", "Order", "--role", "admin");
    expect(code).toBe(0);
    expect(lines[0]).toBe("workspace: w_order (Order)");
    expect(lines[1]).toMatch(/, role admin, .*, 3 uses$/);
  });

  it("doesn't revoke the same invite twice, and accepts the longest invite", async () => {
    const invite = await createInvite(pool, "w_acme", { role: "member", days: 365 });
    expect(await revokeInvite(pool, invite.id)).toBe(true);
    expect(await revokeInvite(pool, invite.id)).toBe(false);
  });
  it("signs everyone out, one session in the singular, any case of address, and again with none left (M7 PR 6b)", async () => {
    const one = await signedIn(1, "Mixed.Case@example.test".toLowerCase());
    expect(await run("sign-out", "MIXED.case@EXAMPLE.test")).toEqual({ code: 0, lines: ["ended 1 session of MIXED.case@EXAMPLE.test"] });
    expect(await sessionsOf(one)).toBe(0);
    const a = await signedIn(2);
    const b = await signedIn(1);
    const all = await run("sign-out", "--all");
    expect(all.code).toBe(0);
    expect(all.lines[0]).toMatch(/^ended \d+ sessions of \d+ accounts$/);
    expect([await sessionsOf(a), await sessionsOf(b)]).toEqual([0, 0]);
    expect(await run("sign-out", "--all")).toEqual({ code: 0, lines: ["ended 0 sessions of 0 accounts"] });
  });
});

describe("positive, admin rescan (M7 PR 6c)", () => {
  it("marks every file's verdict due for tonight's malware rescan, as after a restore", async () => {
    await ensureWorkspace(pool, "w_admin_rescan", "Rescan");
    for (const c of ["a", "b"]) {
      await pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, scanned_at) VALUES ('w_admin_rescan', $1, 'clean', now())", [c.repeat(64)]);
    }
    expect(await run("rescan")).toEqual({ code: 0, lines: ["2 files marked for the malware rescan; tonight's run takes files never scanned first, then these"] });
    const { rows } = await pool.query<{ at: Date }>("SELECT scanned_at AS at FROM app.file_scan WHERE workspace_id = 'w_admin_rescan'");
    expect(rows.map((r) => r.at.getTime())).toEqual([0, 0]);
  });
});

describe("negative, admin rescan (M7 PR 6c)", () => {
  it("prints the usage when given arguments", async () => {
    expect(await run("rescan", "w_admin_rescan")).toEqual({ code: 2, lines: [USAGE] });
  });
});

describe("edge cases, admin rescan (M7 PR 6c)", () => {
  it("marks nothing, and says so, with no verdicts; and running it twice marks the same files", async () => {
    await pool.query("DELETE FROM app.file_scan");
    expect((await run("rescan")).lines).toEqual(["0 files marked for the malware rescan; tonight's run takes files never scanned first, then these"]);
    await pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, scanned_at) VALUES ('w_admin_rescan', $1, 'clean', now())", ["c".repeat(64)]);
    expect((await run("rescan")).lines[0]).toMatch(/^1 file marked/);
    expect((await run("rescan")).lines[0]).toMatch(/^1 file marked/);
  });
});

describe("positive, admin export (decision 0120)", () => {
  it("writes the export a person would get, given their address, and says whose it is", async () => {
    const { lines, code, out } = await exporting(["--as", "admin-export@example.test", "--by", " Olga Ops ", "w_admin_export"]);
    expect(code).toBe(0);
    expect(lines[0]).toContain("their Private pages only");
    expect(lines[1]).toContain("Recorded as made by Olga Ops.");
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await pool.query("SELECT operator FROM app.export_job WHERE workspace_id = 'w_admin_export'")).rows).toEqual([{ operator: "Olga Ops" }]);
  });
});

describe("negative, admin export (decision 0120)", () => {
  it("prints the usage without --as or with too little, and says when there is no attachments folder", async () => {
    for (const argv of [["export"], ["export", "a@b.test", "w_x", "/tmp/x.zip"], ["export", "--as", "a@b.test", "w_x"], ["export", "--as", "a@b.test", "w_x", "/tmp/x.zip"], ["export", "--as", "a@b.test", "--by", "O", "w_x", "/tmp/x.zip", "more"]]) {
      expect(await run(...argv)).toEqual({ code: 2, lines: [USAGE] });
    }
    expect(await run("export", "--as", "a@b.test", "--by", "O", "w_x", "/tmp/x.zip")).toEqual({ code: 1, lines: ["no attachments folder: set ATTACHMENTS_DIR"] });
    for (const by of ["  ", "x".repeat(201)]) {
      const { code, lines } = await exporting(["--as", `admin-by-${by.length}@example.test`, "--by", by, "w_admin_export"]);
      expect([code, lines]).toEqual([2, ["--by needs your name, of 1 to 200 characters"]]);
    }
  });
});

describe("edge cases, admin export (decision 0120)", () => {
  it("writes and records nothing for someone removed from the workspace", async () => {
    const before = (await pool.query("SELECT 1 FROM app.export_job")).rowCount;
    const { lines, code, out } = await exporting(["--as", "admin-export-gone@example.test", "--by", "Olga", "w_admin_export"], true);
    expect([code, lines]).toEqual([1, ["admin-export-gone@example.test isn't in w_admin_export"]]);
    await expect(stat(out)).rejects.toThrow("ENOENT");
    expect((await pool.query("SELECT 1 FROM app.export_job")).rowCount).toBe(before);
  });
});

/** Runs `admin export` for a member made for it, into a folder of its own. */
async function exporting(args: string[], removed = false): Promise<{ code: number; lines: string[]; out: string }> {
  await ensureWorkspace(pool, "w_admin_export", "Exported");
  const email = await signedIn(0, args[1]);
  await pool.query(`INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) SELECT 'w_admin_export', id, 'member', $2 FROM auth."user" WHERE email = $1`, [email, removed ? new Date() : null]);
  const root = await mkdtemp(join(tmpdir(), "fw-admin-export-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out.zip");
  const lines: string[] = [];
  const none = undefined;
  const code = await runAdmin(["export", ...args, out], pool, "https://staging.example.test", (l) => lines.push(l), none, none, { files: new DiskFiles(join(root, "attachments")), walLimitBytes: 1 }, none, { scanned: false });
  return { code, lines, out };
}

/** An hour ago, so the days named are from now. */
const CHECKED = new Date(Date.now() - 3_600_000).toISOString();
const dayAfter = (days: number) => new Date(Date.parse(CHECKED) + days * 86_400_000).toISOString().slice(0, 10);
/** A workspace with a Private page and files found on no page at so many checks, the last at CHECKED. */
async function withFiles(...unused: number[]): Promise<{ ws: TestWorkspace; page: string; ids: string[] }> {
  const ws = await TestWorkspace.create(pool, tmpdir());
  onTestFinished(async () => void (await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws.id])));
  const page = await ws.page("Ann's secret plan", { owner: await ws.person("Ann") });
  const ids: string[] = [];
  for (const [i, days] of unused.entries()) {
    const id = await ws.file(page, "secret.txt", "x".repeat(10 + i), { missing: true });
    await pool.query("UPDATE app.attachment SET unused_days = $2 WHERE id = $1", [id, days]);
    ids.push(id);
  }
  await pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, $2)", [ws.id, CHECKED]);
  return { ws, page, ids };
}
const showing = (id: string) => Buffer.from(encodeDoc(jsonToYDoc(docOf(paragraph("t", "x"), { type: "file", attrs: { id: "f", attachmentId: id, name: "secret.txt", size: 1 } }))));
const there = async (...ids: string[]) => (await pool.query("SELECT 1 FROM app.attachment WHERE id = ANY($1)", [ids])).rowCount;

describe("positive, removed files (decision 0151)", () => {
  it("lists what waits in each workspace, with nothing about where it is from", async () => {
    expect(await run("unused-files")).toEqual({ code: 0, lines: ["0 workspaces with files: 0 checked to the end in the last 2 days, 0 behind, 0 new and not checked yet", "no removed files are waiting"] });
    const { ws, page, ids } = await withFiles(0, 1, 30);
    const { code, lines } = await run("unused-files");
    expect(code).toBe(0);
    expect(lines).toEqual(["1 workspace with files: 0 checked to the end in the last 2 days, 0 behind, 1 new and not checked yet", `${ws.id}: 2 files, 23 bytes to come back; the next can go from about ${dayAfter(1)}, unless page history shows it; checked ${CHECKED}`]);
    const one = await run("unused-files", ws.id);
    expect(one.lines).toEqual([
      `${ids[2]}  12 bytes, on no page at 30 checks; can go from about ${dayAfter(1)}, unless page history shows it`,
      `${ids[1]}  11 bytes, on no page at 1 check; can go from about ${dayAfter(30)}, unless page history shows it`,
    ]);
    expect([...lines, ...one.lines].join()).not.toMatch(new RegExp(`secret|Private|${page}`));
  });

  it("starts every count again with --reset", async () => {
    const { ids } = await withFiles(5, 0, 31);
    expect((await run("unused-files", "--reset")).lines).toEqual(["2 files set back to 0 days; the next check of each workspace starts its counts"]);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE id = ANY($1) AND unused_days > 0", [ids])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM app.file_check")).rowCount).toBe(0);
    expect((await run("unused-files", "--reset")).lines[0]).toMatch(/^0 files/);
  });

  it("deletes a file only with --delete, after saying what shows it", async () => {
    const { ws, page, ids } = await withFiles(0);
    const id = ids[0]!;
    await ws.body(page, showing(id));
    await pool.query("INSERT INTO page_bodies.page_history (page_id, snapshot, kind) VALUES ($1, $2, 'edits')", [page, showing(id)]);
    const uses = `${id}: 10 bytes, shown by 1 page (${page}) and 1 version in page history`;
    expect(await run("delete-file", ws.id, id)).toMatchObject({ code: 0, lines: [uses, expect.stringContaining("nothing deleted")] });
    expect(await there(id)).toBe(1);
    expect((await run("delete-file", ws.id, id, "--delete")).lines).toEqual([uses, expect.stringMatching(/^deleted: the server no longer gives it to anyone\. Copies/), expect.stringMatching(new RegExp(`^write this down: restoring a backup from before .* \\(delete-file ${ws.id} ${id} --delete\\)$`)), expect.stringMatching(/leave the disk in 7 to 9 days, and the backups up to 35 days after that$/)]);
    expect(await there(id)).toBe(0);
  });
});

describe("negative, removed files (decision 0151)", () => {
  it("refuses a file or workspace that isn't there, and another workspace's file", async () => {
    const { ws } = await withFiles();
    const other = await withFiles(3);
    const id = other.ids[0]!;
    expect(await run("unused-files", "w_nope")).toEqual({ code: 1, lines: ["no workspace w_nope"] });
    expect(await run("unused-files", ws.id)).toEqual({ code: 0, lines: [`no removed files are waiting in ${ws.id}`] });
    expect(await run("delete-file", ws.id, id, "--delete")).toEqual({ code: 1, lines: [`no file ${id} in ${ws.id}`] });
    expect(await there(id)).toBe(1);
    for (const argv of [["delete-file"], ["delete-file", ws.id], ["delete-file", ws.id, "a", "--yes"], ["unused-files", "a", "b"]]) expect(await run(...argv)).toEqual({ code: 2, lines: [USAGE] });
  });
});

describe("edge cases, removed files (decision 0151)", () => {
  it("says when page history keeps them, and that a file overdue goes at the next check at the soonest", async () => {
    const { ws, page, ids } = await withFiles(CHECKS_TO_DELETE);
    await ws.body(page, showing(ids[0]!));
    expect((await run("unused-files")).lines.at(-1)).toContain(`from about ${dayAfter(1)},`);
    const version = await pool.query<{ id: string }>("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind) VALUES ($1, '2026-12-01', $2, 'edits') RETURNING id", [page, showing(ids[0]!)]);
    await pool.query("UPDATE app.attachment SET kept_by_version = $2, kept_by_taken = '2026-12-01' WHERE id = $1", [ids[0], version.rows[0]!.id]);
    expect((await run("unused-files")).lines.at(-1)).toContain("page history shows all of them");
    expect((await run("unused-files", ws.id)).lines[0]).toMatch(/at 31 checks; page history shows it$/);
  });

  it("names no day when the check hasn't run for over two days, and leaves out a deleted workspace", async () => {
    const { ws } = await withFiles(12);
    await pool.query("UPDATE app.file_check SET checked_at = now() - interval '49 hours' WHERE workspace_id = $1", [ws.id]);
    for (const { lines } of [await run("unused-files"), await run("unused-files", ws.id)]) {
      expect(lines.at(-1)).toContain("the counts start again at the next check");
      expect(lines.at(-1)).not.toContain("can go from");
    }
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [ws.id]);
    expect((await run("unused-files")).lines.at(-1)).toBe("no removed files are waiting");
  });

  it("says when the same bytes are other files too, and doesn't promise they go", async () => {
    const { ws, page } = await withFiles();
    const same = () => ws.file(page, "a", "same", { missing: true });
    const ids = [await same(), await same(), await same()];
    expect((await run("delete-file", ws.id, ids[0]!)).lines[1]).toMatch(/^the same bytes are also 2 other files here/);
    expect((await run("delete-file", ws.id, ids[0]!, "--delete")).lines.join()).not.toContain("leave the disk");
    expect((await run("delete-file", ws.id, ids[1]!)).lines[1]).toMatch(/^the same bytes are also another file here/);
  });

  it("doesn't look healthy when checks never ran, stopped getting to their end, or are off", async () => {
    const { ws } = await withFiles(0);
    await pool.query("DELETE FROM app.file_check");
    await pool.query("UPDATE app.attachment SET created_at = now() - interval '3 days' WHERE workspace_id = $1", [ws.id]);
    expect((await run("unused-files")).lines).toEqual([expect.stringContaining("0 checked to the end in the last 2 days, 1 behind"), expect.stringContaining(`${ws.id}: never checked to the end`), "no removed files are waiting"]);
    await pool.query("INSERT INTO app.file_check (workspace_id, checked_at, completed_at) VALUES ($1, now(), now() - interval '5 days')", [ws.id]);
    expect((await run("unused-files")).lines[1]).toMatch(new RegExp(`^${ws.id}: last checked to the end \\S+Z; the server's log says why$`));
    await pool.query("UPDATE app.file_check SET completed_at = now()");
    expect((await run("unused-files")).lines[0]).toContain("1 checked to the end in the last 2 days, 0 behind");
    const lines: string[] = [];
    await runAdmin(["unused-files"], pool, "https://x.test", (l) => lines.push(l), undefined, null, undefined, undefined, undefined, false);
    expect(lines[0]).toContain("aren't being checked or deleted here");
  });
});

describe("positive, files whose page was deleted (decision 0159)", () => {
  it("says the week such a file has, that it isn't counted, and lists the first to go first", async () => {
    const { ws, page, ids } = await withFiles(3, 20);
    const other = await ws.page("Gone");
    await pool.query("UPDATE app.attachment SET page_id = $2 WHERE id = $1", [ids[0], other]);
    await pool.query("DELETE FROM app.page WHERE id = $1", [other]);
    await pool.query("UPDATE app.attachment SET after_page = 'alone' WHERE id = $1", [ids[0]]);
    expect((await run("unused-files")).lines.at(-1)).toBe(`${ws.id}: 2 files, 11 bytes to come back; the next can go from about ${dayAfter(5)}, unless page history shows it; checked ${CHECKED}`);
    expect((await run("unused-files", ws.id)).lines).toEqual([
      `${ids[0]}  10 bytes, on no page at 3 checks, its own page deleted, so not counted toward storage; can go from about ${dayAfter(5)}, unless page history shows it`,
      `${ids[1]}  11 bytes, on no page at 20 checks; can go from about ${dayAfter(11)}, unless page history shows it`,
    ]);
    await ws.body(page, showing(ids[0]!));
    expect((await run("delete-file", ws.id, ids[0]!, "--delete")).code).toBe(0);
    expect(await there(ids[0]!)).toBe(0);
  });
});

describe("negative, files whose page was deleted (decision 0159)", () => {
  it("gives one its month after --reset, as devices may hold a copy the backup hasn't", async () => {
    const { ws, page, ids } = await withFiles(3);
    await pool.query("DELETE FROM app.page WHERE id = $1", [page]);
    await pool.query("UPDATE app.attachment SET after_page = 'alone'");
    expect((await run("unused-files", "--reset")).lines[0]).toMatch(/^1 file set back/);
    expect((await pool.query("SELECT after_page, unused_days FROM app.attachment WHERE id = $1", [ids[0]])).rows).toEqual([{ after_page: "shown", unused_days: 0 }]);
    expect((await run("unused-files", ws.id)).lines).toEqual([`no removed files are waiting in ${ws.id}`]);
  });
});

describe("edge cases, files whose page was deleted (decision 0159)", () => {
  it("says one overdue its week goes at the next check", async () => {
    const { ws, page, ids } = await withFiles(8);
    await pool.query("DELETE FROM app.page WHERE id = $1", [page]);
    await pool.query("UPDATE app.attachment SET after_page = 'alone'");
    expect((await run("unused-files", ws.id)).lines[0]).toContain(`${ids[0]}  10 bytes, on no page at 8 checks`);
    expect((await run("unused-files", ws.id)).lines[0]).toContain(`from about ${dayAfter(1)},`);
  });
});
