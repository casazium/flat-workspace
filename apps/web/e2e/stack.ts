import { spawn, type ChildProcess } from "node:child_process";
import pg from "pg";

/**
 * The M1 stack for end-to-end tests (M1 plan, step 10): a fresh database, apps/sync, apps/server and the built web
 * app, as one process Playwright starts and stops. Ports: web 4321 (with /api and /sync proxied), sync 4322, API 4323.
 */
export const E2E_DATABASE = "flat_e2e";
const base = process.env["E2E_BASE_DATABASE_URL"] ?? "postgres://spike:spike-local-only@127.0.0.1:54329/app";
const url = new URL(base);
url.pathname = `/${E2E_DATABASE}`;
export const E2E_DATABASE_URL = url.toString();

async function freshDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_DATABASE}`);
  } finally {
    await admin.end();
  }
}

const children: ChildProcess[] = [];
function start(name: string, command: string, args: string[], cwd: string): void {
  const env = { ...process.env, DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(`e2e stack: ${name} exited with ${code}`);
  });
  children.push(child);
}
const stop = () => {
  for (const child of children) child.kill("SIGTERM");
  process.exit(0);
};

// Only when run as the stack; tests import this file for the database address.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await freshDatabase();
  const root = new URL("../../../", import.meta.url).pathname;
  start("sync", "node", ["src/bin.ts"], `${root}apps/sync`);
  // The sync service runs the migrations; give it a moment so the server's run finds them done.
  await new Promise((r) => setTimeout(r, 1_500));
  start("server", "node", ["src/bin.ts"], `${root}apps/server`);
  start("web", "pnpm", ["exec", "vite", "preview"], `${root}apps/web`);
}
