import { testDatabase } from "@workspace/db/testing";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runAdmin } from "../admin/admin.ts";
import { DiskFiles, workspaceFolder } from "../attachments/files.ts";

/**
 * The operator's backup commands (M7 PR 5; deploy/backup.md, deploy/restore.md): `admin backups` and, after a restore,
 * `admin check-files`. The test database doesn't archive, so `backups` always has that to tell.
 */

const db = await testDatabase();
const pool = db.pool;
const root = await mkdtemp(join(tmpdir(), "fw-backup-admin-"));
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query("DELETE FROM meta.backup_run");
});

const GB = 1024 ** 3;
async function admin(argv: string[], files: DiskFiles | null = null): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, pool, "https://staging.example.test", (line) => lines.push(line), undefined, null, { files, walLimitBytes: GB });
  return { code, lines };
}
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

describe("positive", () => {
  it("shows each kind's last success and failure, then what the operator would be told", async () => {
    const at = new Date("2027-03-10T01:00:00Z");
    await pool.query("INSERT INTO meta.backup_run (kind, ok, started_at, finished_at, detail) VALUES ('files', true, $1, $1, ''), ('files', false, $1, $1, 'exit 1: bucket unreachable')", [at]);
    const { code, lines } = await admin(["backups"]);
    expect(code).toBe(1);
    expect(lines.slice(0, 2)).toEqual([`files            last failed    ${at.toISOString()}: exit 1: bucket unreachable`, `files            last succeeded ${at.toISOString()}`]);
    expect(lines).toContain("- Archiving is off: the write-ahead log isn't backed up, so the database can't be restored to a moment.");
    expect(lines.some((l) => /^\d+ to tell the operator:$/.test(l))).toBe(true);
  });

  it("checks the attachments against their rows, and exits 0 when nothing is missing", async () => {
    const store = new DiskFiles(join(root, "ok"));
    const { code, lines } = await admin(["check-files"], store);
    expect(code).toBe(0);
    expect(lines).toEqual(["0 attachments, 0 files", "0 missing, 0 unused"]);
  });
});

describe("negative", () => {
  it("names attachments whose file is missing, and files nothing names, and exits 1", async () => {
    const store = new DiskFiles(join(root, "broken"));
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_check', 'Check')");
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p_check', 'w_check', 'a')");
    const lost = hashOf("lost");
    await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_check_attachment_0001', 'w_check', 'p_check', $1, 1, 'image/png', 'x.png')", [lost]);
    const stray = hashOf("stray");
    const folder = join(store.root, "files", workspaceFolder("w_check"));
    await mkdir(join(folder, stray.slice(0, 2)), { recursive: true });
    await writeFile(join(folder, "workspace"), "w_check");
    await writeFile(join(folder, stray.slice(0, 2), stray), "stray");
    const { code, lines } = await admin(["check-files"], store);
    expect(code).toBe(1);
    expect(lines).toEqual(["1 attachments, 1 files", `missing: w_check ${lost} (1 attachment)`, `unused:  w_check ${stray}`, "1 missing, 1 unused"]);
    await pool.query("DELETE FROM app.workspace WHERE id = 'w_check'");
  });

  it("can't check files without the attachments' folder, and takes no arguments", async () => {
    expect(await admin(["check-files"])).toEqual({ code: 1, lines: ["no attachments folder: set ATTACHMENTS_DIR"] });
    expect((await admin(["check-files", "now"])).code).toBe(2);
    expect((await admin(["backups", "all"])).code).toBe(2);
  });
});

describe("edge cases", () => {
  it("says so when no backup has run yet, and names a stray folder no workspace owns", async () => {
    const { lines } = await admin(["backups"]);
    expect(lines[0]).toBe("no backup has run yet");
    const store = new DiskFiles(join(root, "stray"));
    const hash = hashOf("x");
    await mkdir(join(store.root, "files", "lost-folder", hash.slice(0, 2)), { recursive: true });
    await writeFile(join(store.root, "files", "lost-folder", hash.slice(0, 2), hash), "x");
    expect((await admin(["check-files"], store)).lines).toContain(`unused:  folder lost-folder, no workspace named ${hash}`);
  });
});
