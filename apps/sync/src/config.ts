import { checkSecret, DEV_SECRET } from "@workspace/tokens";

/**
 * The sync service's settings, from the environment. In production every secret must be given and real: the service
 * refuses to start rather than run with development defaults (docs/design/m1-editor.md, PR 3).
 */
export type Config = { databaseUrl: string | undefined; port: number; tokenSecret: string; production: boolean; migrate: boolean };

export const DEFAULT_PORT = 4322;

export function readConfig(env: Record<string, string | undefined>): Config {
  const production = env["NODE_ENV"] === "production";
  const portText = env["SYNC_PORT"] ?? String(DEFAULT_PORT);
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new RangeError(`SYNC_PORT must be a port number, not ${JSON.stringify(portText)}`);
  if (production && env["DATABASE_URL"] === undefined) throw new RangeError("DATABASE_URL is required in production");
  const tokenSecret = checkSecret(env["TOKEN_SECRET"] ?? (production ? undefined : DEV_SECRET), production);
  return { databaseUrl: env["DATABASE_URL"], port: Number(portText), tokenSecret, production, migrate: env["SYNC_MIGRATE"] !== "false" };
}
