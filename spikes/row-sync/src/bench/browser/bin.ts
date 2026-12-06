import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit, type BrowserContext, type BrowserType, type Page } from "@playwright/test";
import pg from "pg";
import { connect, seed } from "../../db.ts";
import { issueToken } from "../../jwt.ts";
import { PgBackend } from "../../pg-backend.ts";
import { PowerSyncClient } from "../../powersync.ts";
import { settle } from "../../scenarios.ts";
import { openHighPriority } from "../../seed.ts";
import { fingerprint, type ReopenResult, type SyncResult } from "../../web/bench.ts";
import { startWriteServer } from "../../writes.ts";
import { formatReport, label, type Config, type Samples, type Spin } from "./report.ts";

// M2 PR 1: spike B's measurements with @powersync/web in real browsers (docs/design/m2-sync.md).
// Needs `docker compose up -d --wait` and `pnpm build && pnpm preview` in spikes/row-sync.
// Usage: node src/bench/browser/bin.ts [runs] [cpuThrottle]
//   cpuThrottle > 1 slows Chromium's CPU through DevTools and skips WebKit, which has no equivalent.
//   VFS (default IDBBatchAtomicVFS,OPFSCoopSyncVFS) and WORKER (default 1; "1,0" adds the no-worker IDB case) pick configurations.
//   SKIP_SEED=1 measures the rows already loaded, e.g. after `docker compose run --rm powersync compact`.
const runs = Number(process.argv[2] ?? 10);
const throttle = Number(process.argv[3] ?? 1);
const base = process.env["BENCH_URL"] ?? "http://localhost:4331";
const vfsList = (process.env["VFS"] ?? "IDBBatchAtomicVFS,OPFSCoopSyncVFS").split(",");
const workerList = (process.env["WORKER"] ?? "1").split(",").map((w) => w === "1");

const client = await connect();
const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"] ?? "postgres://spike:spike-local-only@127.0.0.1:54329/app", max: 4 });
const backend = new PgBackend(client);
const writes = await startWriteServer(pool, 4333);
const make = (u: string) => PowerSyncClient.create(u, { serviceUrl: "http://127.0.0.1:8089", writeUrl: writes.url });

if (!process.env["SKIP_SEED"]) await seed(client, { rowsA: 10_000, rowsB: 2_000 });
await settle(make, backend, "alice", 120_000);
const truth = await backend.rowsVisibleTo("alice");
const expected = fingerprint(openHighPriority(truth).map((r) => r.id));

/**
 * A fresh browser profile on disk for each run, as a real browser has. Playwright's throwaway contexts don't give
 * WebKit a working origin-private file system, so OPFS storage fails to open in them.
 */
async function profile<T>(type: BrowserType, use: (context: BrowserContext) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ps-web-bench-"));
  const context = await type.launchPersistentContext(dir);
  try {
    return await use(context);
  } finally {
    await context.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function open(context: BrowserContext, name: string): Promise<Page> {
  const page = await context.newPage();
  if (throttle !== 1 && name === "chromium") await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: throttle });
  return page;
}

async function result<T>(page: Page, query: string): Promise<T> {
  const logs: string[] = [];
  page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/?${query}`);
  await page.waitForFunction(() => document.body.dataset["state"] !== "loading", undefined, { timeout: 180_000 });
  const state = await page.evaluate(() => document.body.dataset["state"]);
  const { result: value, violations } = await page.evaluate(() => (window as unknown as { benchResult: { result: unknown; violations: string[] } }).benchResult);
  if (violations.length > 0) console.error(`content security policy: ${violations.join("; ")}`);
  if (state !== "ready") throw new Error(`page failed (${query.replace(/token=[^&]+/, "token=…")}): ${String(value)}\n${logs.slice(-15).join("\n")}`);
  return value as T;
}

const all: Samples[] = [];
const spins: Spin[] = [];
const browsers = ([["chromium", chromium], ["webkit", webkit]] as [string, BrowserType][]).filter(([name]) => throttle === 1 || name === "chromium");
let edit = 0;
for (const [name, type] of browsers) {
  const spun = await profile(type, async (context) =>
    result<{ pageMs: number; worker: { ok: boolean; ms: number; error?: string } }>(await open(context, name), "mode=spin&iterations=30000000"),
  );
  if (!spun.worker.ok) throw new Error(`spin worker failed: ${spun.worker.error}`);
  spins.push({ browser: name, throttle, pageMs: spun.pageMs, workerMs: spun.worker.ms });

  for (const vfs of vfsList) {
    for (const worker of workerList) {
      if (!worker && vfs !== "IDBBatchAtomicVFS") continue;
      const config: Config = { browser: name, vfs, worker, throttle };
      const samples: Samples = { config, sync: [], reopen: [] };
      for (let i = 0; i <= runs; i++) {
        await profile(type, async (context) => {
          const db = `bench-${randomUUID()}`;
          const common = `db=${db}&vfs=${vfs}&worker=${worker ? 1 : 0}`;
          const writeId = `db-a-r${1_000 + (edit++ % 5_000)}`;
          const sync = await result<SyncResult>(await open(context, name), `mode=sync&${common}&queryRuns=20&writeId=${writeId}&token=${issueToken("alice")}`);
          if (sync.rows !== truth.length || sync.query.fingerprint !== expected) throw new Error(`${label(config)}: view differs from Postgres (${sync.rows} rows, ${sync.query.fingerprint} vs ${expected})`);
          const reopen = await result<ReopenResult>(await open(context, name), `mode=reopen&${common}`);
          if (reopen.rows !== truth.length || reopen.fingerprint !== expected) throw new Error(`${label(config)}: reopened view differs from Postgres`);
          if (i > 0) {
            // The first run warms the HTTP, compile and WebAssembly caches, as in spike A.
            samples.sync.push(sync);
            samples.reopen.push(reopen);
          }
        });
      }
      all.push(samples);
      console.error(`done: ${label(config)}`);
    }
  }
}

console.log(`@powersync/web, ${truth.length} rows for alice, ${runs} runs per configuration, ${process.platform} ${process.arch}\n`);
console.log(formatReport(all, spins, truth.length));
writes.server.close();
await pool.end();
await client.end();
process.exit(0);
