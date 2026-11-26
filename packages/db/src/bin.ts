import { databaseUrl, migrate, newPool } from "./index.ts";

/** Applies pending migrations to DATABASE_URL (default: the local development database). */
const pool = newPool(databaseUrl(), 1);
try {
  const ran = await migrate(pool);
  console.log(ran.length === 0 ? "migrations: up to date" : `migrations: applied ${ran.join(", ")}`);
} finally {
  await pool.end();
}
