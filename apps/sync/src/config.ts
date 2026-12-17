import { checkSecret, DEV_SECRET } from "@workspace/tokens";

/**
 * The sync service's settings, from the environment. In production every secret must be given and real: the service
 * refuses to start rather than run with development defaults (docs/design/m1-editor.md, PR 3).
 */
/** `host` is the interface to listen on: loopback by default, "0.0.0.0" in a container behind its proxy. */
export type Config = { databaseUrl: string | undefined; host: string; port: number; tokenSecret: string; production: boolean; migrate: boolean };

export const DEFAULT_PORT = 4322;

export function readConfig(env: Record<string, string | undefined>): Config {
  const production = env["NODE_ENV"] === "production";
  const portText = env["SYNC_PORT"] ?? String(DEFAULT_PORT);
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new RangeError(`SYNC_PORT must be a port number, not ${JSON.stringify(portText)}`);
  if (production && env["DATABASE_URL"] === undefined) throw new RangeError("DATABASE_URL is required in production");
  const tokenSecret = checkSecret(env["TOKEN_SECRET"] ?? (production ? undefined : DEV_SECRET), production);
  // PowerSync's secret is for apps/server and PowerSync alone: the sync service holding it would undo keeping it apart
  // (M7 PR 6f; decision 0096).
  if (production && env["POWERSYNC_TOKEN_SECRET"] !== undefined) throw new RangeError("POWERSYNC_TOKEN_SECRET must not be given to the sync service");
  // HISTORY_DAYS is gone: how long versions are kept comes from each workspace's plan (M7 PR 1; decision 0088).
  return { databaseUrl: env["DATABASE_URL"], host: env["SYNC_HOST"] ?? "127.0.0.1", port: Number(portText), tokenSecret, production, migrate: env["SYNC_MIGRATE"] !== "false" };
}
