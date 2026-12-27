import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { SLACK_ENV, startSlack } from "./slack-stand-in.ts";
import { STRIPE_ENV, startStripeStandIn } from "./stripe-stand-in.ts";

/**
 * The stack for end-to-end tests (M1 plan, step 10): a fresh database, its own PowerSync (M2 PR 10a), apps/sync,
 * apps/server and the built web app, as one process Playwright starts and stops. Ports: web 4321 (with /api, /sync
 * and /powersync/ proxied), sync 4322, API 4323, PowerSync 8091 (`powersync-e2e` in spikes/row-sync's compose file), and a
 * stand-in for Slack 4324 (M5 PR 5), and one for Stripe 4325 (M7 PR 2).
 */
export const E2E_DATABASE = "flat_e2e";
const base = process.env["E2E_BASE_DATABASE_URL"] ?? "postgres://spike:spike-local-only@127.0.0.1:54329/app";
const url = new URL(base);
url.pathname = `/${E2E_DATABASE}`;
export const E2E_DATABASE_URL = url.toString();
/** apps/server's development mail transport writes sign-in codes here, one JSON line each; tests read them back. */
/** Who runs this server, told of its email (decision 0139), and a limit that the tests' own emails never come near. */
export const E2E_OPERATOR = "operator@e2e.test";
export const E2E_MAIL_LIMIT = 100_000;
export const E2E_MAIL_FILE = join(tmpdir(), "flat-workspace-e2e-mail.jsonl");

/** PowerSync's bucket storage for the e2e database, made again with it so no state survives a run. */
export const E2E_STORAGE = "powersync_e2e_storage";
const root = new URL("../../../", import.meta.url).pathname;
const COMPOSE = ["compose", "-f", `${root}spikes/row-sync/docker-compose.yml`, "--profile", "e2e"];

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): void {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`e2e stack: ${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
}

/** Fetches PowerSync's image where it isn't there yet, three times at most: a registry that fails for a moment isn't a failed test. */
async function fetchImage(): Promise<void> {
  const pull = [...COMPOSE, "pull", "--policy", "missing", "powersync-e2e"];
  for (let left = 2; left > 0; left--) {
    if (spawnSync("docker", pull, { stdio: "inherit" }).status === 0) return;
    console.error("e2e stack: the image couldn't be fetched; trying again in 10 seconds");
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  run("docker", pull);
}

/**
 * Stops the e2e PowerSync, then makes its database and storage again. Its replication slot lives in flat_e2e and would
 * stop the drop, so it goes first; PowerSync makes a new one when it starts.
 */
async function freshDatabases(): Promise<void> {
  run("docker", [...COMPOSE, "rm", "--stop", "--force", "powersync-e2e"]);
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    await admin.query("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active", [E2E_DATABASE]);
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_DATABASE}`);
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_STORAGE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_STORAGE} OWNER powersync_storage_user`);
  } finally {
    await admin.end();
  }
}

const children: ChildProcess[] = [];
function start(name: string, command: string, args: string[], cwd: string): void {
  const env = { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321", MAIL_TRANSPORT: "file", MAIL_FILE: E2E_MAIL_FILE, POWERSYNC_PORT: "8091", NOTIFICATION_MAIL_EVERY_S: "2", MAIL_LIMIT: `${E2E_MAIL_LIMIT}/month`, MAIL_ALERT_EMAIL: E2E_OPERATOR, AI_STANDIN: "on", ...SLACK_ENV, ...STRIPE_ENV };
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(`e2e stack: ${name} exited with ${code}`);
  });
  children.push(child);
}
const stop = () => {
  for (const child of children) child.kill("SIGTERM");
  spawnSync("docker", [...COMPOSE, "stop", "powersync-e2e"], { stdio: "ignore" });
  process.exit(0);
};

// Only when run as the stack; tests import this file for the database address.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await fetchImage();
  await freshDatabases();
  writeFileSync(E2E_MAIL_FILE, "");
  // PowerSync replicates from the publication the migrations make, so they run before it starts.
  run("node", ["src/bin.ts"], { cwd: `${root}packages/db`, env: { ...process.env, DATABASE_URL: E2E_DATABASE_URL } });
  run("docker", [...COMPOSE, "up", "--detach", "--wait", "powersync-e2e"]);
  startSlack();
  await startStripeStandIn("http://localhost:4321");
  start("sync", "node", ["src/bin.ts"], `${root}apps/sync`);
  start("server", "node", ["src/bin.ts"], `${root}apps/server`);
  start("web", "pnpm", ["exec", "vite", "preview"], `${root}apps/web`);
}
