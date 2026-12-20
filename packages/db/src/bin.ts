import { databaseUrl, migrate, newPool } from "./index.ts";
import { setupFromEnv, setUpPowerSync } from "./powersync.ts";
import { runtimePasswordFromEnv, setUpRuntime } from "./runtime.ts";

/**
 * `node src/bin.ts` applies pending migrations to DATABASE_URL (default: the local development database).
 * `node src/bin.ts powersync` also readies the database for PowerSync: its login and its storage (powersync.ts), from
 * POWERSYNC_ROLE_PASSWORD and POWERSYNC_STORAGE_PASSWORD. Deployments run it once before PowerSync starts.
 * `node src/bin.ts runtime` also makes the role apps/server and apps/sync connect as (runtime.ts), from
 * APP_RUNTIME_PASSWORD. Deployments run it once before they start.
 */
const command = process.argv[2] ?? "migrate";
if (command !== "migrate" && command !== "powersync" && command !== "runtime") {
  console.error("usage: bin.ts [migrate | powersync | runtime]");
  process.exit(2);
}
const pool = newPool(databaseUrl(), 1);
try {
  if (command === "runtime") {
    const done = await setUpRuntime(pool, runtimePasswordFromEnv());
    console.log(`runtime role: ready (${done.migrations.length} migrations applied)`);
  } else if (command === "powersync") {
    const done = await setUpPowerSync(pool, setupFromEnv());
    console.log(`powersync: ready (${done.migrations.length} migrations applied${done.createdDatabase ? ", storage database created" : ""})`);
  } else {
    const ran = await migrate(pool);
    console.log(ran.length === 0 ? "migrations: up to date" : `migrations: applied ${ran.join(", ")}`);
  }
} finally {
  await pool.end();
}
