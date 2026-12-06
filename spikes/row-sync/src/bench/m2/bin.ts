import { execFileSync } from "node:child_process";
import pg from "pg";
import { connect, databaseUrl, seed } from "../../db.ts";
import { until } from "../../engine.ts";
import { applyUpload } from "../../m2/apply.ts";
import { PageClient } from "../../m2/client.ts";
import { setShare } from "../../m2/guest.ts";
import { hashOp } from "../../m2/ops.ts";
import { insertTree, resetPages, underLock } from "../../m2/world.ts";

// M2 PR 2: guest_page fan-out. Moves a subtree of `pages` pages under a page shared with `guests` guests,
// then back out, and measures the transaction, PowerSync's replication to a guest's device, the operations
// added to bucket storage, and compaction. Needs `docker compose up -d --wait` in spikes/row-sync.
// Usage: node src/bench/m2/bin.ts [guests] [pages]
const guests = Number(process.argv[2] ?? 200);
const pages = Number(process.argv[3] ?? 2_000);
const serviceUrl = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089";
const storageUrl = databaseUrl().replace(/\/app$/, "/powersync_storage");

const db = await connect();
const storage = await connect(storageUrl);
const pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
const ms = (start: number) => Math.round(performance.now() - start);
const ops = async () => Number((await storage.query("SELECT count(*) AS n FROM powersync.bucket_data")).rows[0].n);
const compact = () => {
  const start = performance.now();
  execFileSync("docker", ["compose", "run", "--rm", "--no-deps", "powersync", "compact"], { stdio: "ignore" });
  return ms(start);
};
let n = 0;
const move = (parentId: string | null) => {
  const op = { op: "PATCH" as const, table: "page" as const, id: "big-0", data: { parent_id: parentId } };
  return applyUpload(pool, "alice", { installId: "bench", ops: [{ ...op, opId: `move-${++n}-${Date.now()}`, createdAt: Date.now(), hash: hashOp(op) }] });
};
const device = async (user: string) => {
  const c = await PageClient.open(user, { serviceUrl, uploadUrl: "http://127.0.0.1:1/unused" });
  await c.waitForFirstSync(120_000);
  return c;
};

await seed(db, { rowsA: 0, rowsB: 0 });
await resetPages(db);
await insertTree(db, { workspaceId: "ws-a", prefix: "dest", count: 1 });
await insertTree(db, { workspaceId: "ws-a", prefix: "big", count: pages, fanout: 10 });
await db.query("INSERT INTO member (workspace_id, user_id, role) SELECT 'ws-a', 'guest-' || i, 'guest' FROM generate_series(1, $1) i", [guests]);
await underLock(pool, "ws-a", async (tx) => {
  for (let i = 1; i <= guests; i++) await setShare(tx, "ws-a", "dest-0", `guest-${i}`, "view");
});
console.log(`compact before: ${compact()} ms`);
execFileSync("docker", ["compose", "up", "-d", "--wait"], { stdio: "ignore" });

const bob = await device("bob");
const first = await device("guest-1");
const last = await device(`guest-${guests}`);
await until(async () => (await first.count("guest_page")) === 1, "guest-1's one page", 60_000);
const before = await ops();

let start = performance.now();
const [moved] = await move("dest-0");
const txMs = ms(start);
// Another member's edit, committed just after the move: how long does it wait behind the fan-out?
const renamedAt = performance.now();
await db.query("UPDATE page SET title = 'Renamed during the fan-out' WHERE id = 'dest-0'");
await until(async () => (await bob.pages()).some((p) => p.title === "Renamed during the fan-out"), "bob to see the rename", 600_000, { intervalMs: 50 });
const otherFromRename = ms(renamedAt);
const rows = Number((await db.query("SELECT count(*) AS n FROM guest_page")).rows[0].n);
await until(async () => (await first.count("guest_page")) === pages + 1, "guest-1's pages", 600_000, { intervalMs: 50 });
const firstMs = ms(start);
await until(async () => (await last.count("guest_page")) === pages + 1, "the last guest's pages", 600_000, { intervalMs: 50 });
const lastMs = ms(start);
const afterIn = await ops();

start = performance.now();
await move(null);
const outTxMs = ms(start);
await until(async () => (await first.count("guest_page")) === 1, "guest-1's pages to go", 600_000, { intervalMs: 50 });
const outMs = ms(start);
const afterOut = await ops();
await first.close();
await last.close();
await bob.close();

const compactMs = compact();
execFileSync("docker", ["compose", "up", "-d", "--wait"], { stdio: "ignore" });
const afterCompact = await ops();

console.log(`\n${guests} guests, a ${pages}-page subtree moved under their share and back (${moved?.status})\n`);
console.log("| Measure | Value |\n| --- | --- |");
console.log(`| guest_page rows written by the move | ${(rows - guests).toLocaleString("en")} |`);
console.log(`| Move in: transaction | ${txMs} ms |`);
console.log(`| Move in: first guest's device has every page | ${firstMs} ms after the request |`);
console.log(`| Move in: last guest's device has every page | ${lastMs} ms after the request |`);
console.log(`| A member's unrelated edit, committed right after the move, reaches another member | ${otherFromRename} ms |`);
console.log(`| Move out: transaction | ${outTxMs} ms |`);
console.log(`| Move out: pages gone from a guest's device | ${outMs} ms after the request |`);
console.log(`| Bucket storage operations: before, after in, after out | ${before.toLocaleString("en")}, ${afterIn.toLocaleString("en")}, ${afterOut.toLocaleString("en")} |`);
console.log(`| Compaction | ${compactMs} ms, leaving ${afterCompact.toLocaleString("en")} operations |`);

await pool.end();
await storage.end();
await db.end();
