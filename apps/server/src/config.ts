import { checkSecret, DEV_SECRET } from "@workspace/tokens";

/**
 * The API server's settings, from the environment. In production the database and a real token secret must be given:
 * the server refuses to start rather than run with development defaults (docs/design/m1-editor.md, PR 4).
 */
export type Config = { databaseUrl: string | undefined; host: string; port: number; tokenSecret: string; production: boolean; migrate: boolean; publicUrl: string };

export const DEFAULT_PORT = 4321;
export const DEFAULT_PUBLIC_URL = "http://localhost:5173";

export function readConfig(env: Record<string, string | undefined>): Config {
  const production = env["NODE_ENV"] === "production";
  const portText = env["SERVER_PORT"] ?? String(DEFAULT_PORT);
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new RangeError(`SERVER_PORT must be a port number, not ${JSON.stringify(portText)}`);
  if (production && env["DATABASE_URL"] === undefined) throw new RangeError("DATABASE_URL is required in production");
  if (production && env["PUBLIC_URL"] === undefined) throw new RangeError("PUBLIC_URL is required in production");
  const publicUrl = env["PUBLIC_URL"] ?? DEFAULT_PUBLIC_URL;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    throw new RangeError(`PUBLIC_URL must be a URL, not ${JSON.stringify(publicUrl)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new RangeError("PUBLIC_URL must be http or https");
  if (production && parsed.protocol !== "https:") throw new RangeError("PUBLIC_URL must be https in production");
  const tokenSecret = checkSecret(env["TOKEN_SECRET"] ?? (production ? undefined : DEV_SECRET), production);
  return {
    databaseUrl: env["DATABASE_URL"],
    host: env["SERVER_HOST"] ?? "127.0.0.1",
    port: Number(portText),
    tokenSecret,
    production,
    migrate: env["SERVER_MIGRATE"] !== "false",
    publicUrl: parsed.origin,
  };
}
