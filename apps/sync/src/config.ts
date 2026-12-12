import { checkSecret, DEV_SECRET } from "@workspace/tokens";
import { HISTORY_DAYS } from "./history.ts";

/**
 * The sync service's settings, from the environment. In production every secret must be given and real: the service
 * refuses to start rather than run with development defaults (docs/design/m1-editor.md, PR 3).
 */
/** `host` is the interface to listen on: loopback by default, "0.0.0.0" in a container behind its proxy. */
export type Config = { databaseUrl: string | undefined; host: string; port: number; tokenSecret: string; production: boolean; migrate: boolean; historyDays: number };

export const DEFAULT_PORT = 4322;
export const MAX_HISTORY_DAYS = 3650;

export function readConfig(env: Record<string, string | undefined>): Config {
  const production = env["NODE_ENV"] === "production";
  const portText = env["SYNC_PORT"] ?? String(DEFAULT_PORT);
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new RangeError(`SYNC_PORT must be a port number, not ${JSON.stringify(portText)}`);
  if (production && env["DATABASE_URL"] === undefined) throw new RangeError("DATABASE_URL is required in production");
  const tokenSecret = checkSecret(env["TOKEN_SECRET"] ?? (production ? undefined : DEV_SECRET), production);
  // How long a page's versions are kept (M5 PR 4). Versions kept before a change expire as they were going to.
  const daysText = env["HISTORY_DAYS"] || String(HISTORY_DAYS);
  if (!/^[0-9]{1,4}$/.test(daysText) || Number(daysText) < 1 || Number(daysText) > MAX_HISTORY_DAYS) throw new RangeError(`HISTORY_DAYS must be a whole number of days from 1 to ${MAX_HISTORY_DAYS}, not ${JSON.stringify(daysText)}`);
  return { databaseUrl: env["DATABASE_URL"], host: env["SYNC_HOST"] ?? "127.0.0.1", port: Number(portText), tokenSecret, production, migrate: env["SYNC_MIGRATE"] !== "false", historyDays: Number(daysText) };
}
