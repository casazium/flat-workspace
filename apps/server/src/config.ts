import { checkSecret, DEV_SECRET } from "@workspace/tokens";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLACK_URL } from "./slack/api.ts";
import { TOKEN_KEY_BYTES } from "./slack/install.ts";

/**
 * The API server's settings, from the environment. In production the database and a real token secret must be given:
 * the server refuses to start rather than run with development defaults (docs/design/m1-editor.md, PR 4).
 */
/** `off` runs without sign-in mail: code requests are answered 503, the same for every address. Until PR 7 sets up Postmark. */
export type MailConfig = { kind: "postmark"; token: string; from: string } | { kind: "file"; path: string } | { kind: "off" };
/** Google sign-in's OAuth client (M2 PR 7), or null when it isn't set up: the app then offers emailed codes only. */
export type GoogleConfig = { clientId: string; clientSecret: string };
/** The Slack app workspaces connect to (M5 PR 5), or null: Slack is then left out of the app. `tokenKey` encrypts their tokens. */
export type SlackConfig = { clientId: string; clientSecret: string; tokenKey: Buffer; url: string };
export type Config = {
  databaseUrl: string | undefined;
  host: string;
  port: number;
  tokenSecret: string;
  production: boolean;
  migrate: boolean;
  publicUrl: string;
  /** Better Auth's secret, which signs its cookies. */
  authSecret: string;
  /** The header the proxy sets from the connection's address; the only one read as the client's IP. */
  ipHeader: string;
  mail: MailConfig;
  /**
   * Postmark's stream for email about unread notifications (M5 PR 3), apart from sign-in codes'. null sends none through
   * Postmark; development writes them to the mail file beside the codes.
   */
  notificationStream: string | null;
  /** How often unread notifications are looked over for email and Slack, in seconds. */
  notificationMailEveryS: number;
  google: GoogleConfig | null;
  slack: SlackConfig | null;
  /** PowerSync's bucket storage, read to measure and defragment it (M2 PR 9c); null turns that off. */
  powersyncStorageUrl: string | null;
  /**
   * A file the server writes to ask the deployment's `powersync-compact` service for a compaction after bulk writes to
   * databases (M3 PR 2); null leaves compaction to its nightly run.
   */
  compactRequestFile: string | null;
  /** The folder attachments' bytes are kept in (M4 PR 1): on a volume the deployment keeps. */
  attachmentsDir: string;
  /** apps/sync, as this server reaches it: re-imports replace changed pages' bodies through it (decision 0063). */
  syncUrl: string;
  /** What one workspace may store in attachments, in bytes. */
  storageQuotaBytes: number;
  /** Whether link cards may ask this server for a page's title (M1b PR 3); LINK_PREVIEWS=off turns it off. */
  linkPreviews: boolean;
};

export const DEFAULT_PORT = 4323;
export const DEFAULT_PUBLIC_URL = "http://localhost:4320";
/** Better Auth's development secret. Production refuses it, and any secret under 32 characters. */
export const DEV_AUTH_SECRET = "development-only-auth-secret-never-in-production";
export const DEFAULT_IP_HEADER = "x-real-ip";
export const DEFAULT_MAIL_FILE = join(tmpdir(), "flat-workspace-mail.log");
export const DEFAULT_ATTACHMENTS_DIR = join(tmpdir(), "flat-workspace-attachments");
export const DEFAULT_STORAGE_GB = 2;
export const DEFAULT_SYNC_URL = "ws://127.0.0.1:4322";
export const DEFAULT_NOTIFICATION_MAIL_EVERY_S = 60;

export function readConfig(env: Record<string, string | undefined>): Config {
  const production = env["NODE_ENV"] === "production";
  // Better Auth reads these itself and would add to or override what is configured here (decision 0018's addendum).
  const overrides = Object.keys(env).filter((key) => key.startsWith("BETTER_AUTH_") && env[key] !== undefined);
  if (overrides.length > 0) throw new RangeError(`unset ${overrides.sort().join(", ")}: the server configures Better Auth itself`);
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
  const authSecret = env["AUTH_SECRET"] ?? (production ? undefined : DEV_AUTH_SECRET);
  if (authSecret === undefined) throw new RangeError("AUTH_SECRET is required in production");
  if (production && (authSecret === DEV_AUTH_SECRET || authSecret.length < 32)) throw new RangeError("AUTH_SECRET must be a secret of at least 32 characters in production");
  const ipHeader = (env["CLIENT_IP_HEADER"] ?? DEFAULT_IP_HEADER).toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(ipHeader)) throw new RangeError(`CLIENT_IP_HEADER must be a header name, not ${JSON.stringify(ipHeader)}`);
  if (ipHeader === "x-forwarded-for" || ipHeader === "forwarded") throw new RangeError("CLIENT_IP_HEADER must be a header the proxy sets itself, not one a client can append to");
  const storage = env["POWERSYNC_STORAGE_URL"] || null;
  if (storage !== null && !/^postgres(ql)?:\/\/\S+$/.test(storage)) throw new RangeError("POWERSYNC_STORAGE_URL must be a postgres:// address");
  const compactFile = env["COMPACT_REQUEST_FILE"] || null;
  if (compactFile !== null && !compactFile.startsWith("/")) throw new RangeError("COMPACT_REQUEST_FILE must be an absolute path");
  const attachmentsDir = env["ATTACHMENTS_DIR"] || (production ? undefined : DEFAULT_ATTACHMENTS_DIR);
  if (attachmentsDir === undefined) throw new RangeError("ATTACHMENTS_DIR is required in production: a folder on a volume the deployment keeps");
  if (!attachmentsDir.startsWith("/")) throw new RangeError("ATTACHMENTS_DIR must be an absolute path");
  const syncUrl = env["SYNC_URL"] || DEFAULT_SYNC_URL;
  if (!/^wss?:\/\/[^\s/]+(\/\S*)?$/.test(syncUrl)) throw new RangeError(`SYNC_URL must be a ws:// or wss:// address, not ${JSON.stringify(syncUrl)}`);
  const quotaText = env["WORKSPACE_STORAGE_GB"] ?? String(DEFAULT_STORAGE_GB);
  if (!/^[0-9]{1,4}(\.[0-9]{1,3})?$/.test(quotaText) || Number(quotaText) <= 0) throw new RangeError(`WORKSPACE_STORAGE_GB must be a number of gigabytes, not ${JSON.stringify(quotaText)}`);
  const stream = env["POSTMARK_NOTIFICATION_STREAM"] || null;
  if (stream !== null && !/^[a-z0-9][a-z0-9-]{0,29}$/.test(stream)) throw new RangeError(`POSTMARK_NOTIFICATION_STREAM must be a Postmark stream's id, not ${JSON.stringify(stream)}`);
  if (stream === "outbound") throw new RangeError("POSTMARK_NOTIFICATION_STREAM must be a stream of its own: sign-in codes go through outbound");
  const everyText = env["NOTIFICATION_MAIL_EVERY_S"] || String(DEFAULT_NOTIFICATION_MAIL_EVERY_S);
  if (!/^[0-9]{1,4}$/.test(everyText) || Number(everyText) < 1 || Number(everyText) > 3600) throw new RangeError(`NOTIFICATION_MAIL_EVERY_S must be 1 to 3600 seconds, not ${JSON.stringify(everyText)}`);
  const previews = (env["LINK_PREVIEWS"] || "on").toLowerCase();
  if (previews !== "on" && previews !== "off") throw new RangeError(`LINK_PREVIEWS must be on or off, not ${JSON.stringify(env["LINK_PREVIEWS"])}`);
  return {
    linkPreviews: previews === "on",
    notificationStream: stream,
    notificationMailEveryS: Number(everyText),
    attachmentsDir,
    syncUrl,
    storageQuotaBytes: Math.round(Number(quotaText) * 1024 ** 3),
    powersyncStorageUrl: storage,
    compactRequestFile: compactFile,
    authSecret,
    ipHeader,
    mail: readMail(env, production),
    google: readGoogle(env),
    slack: readSlack(env, production),
    databaseUrl: env["DATABASE_URL"],
    host: env["SERVER_HOST"] ?? "127.0.0.1",
    port: Number(portText),
    tokenSecret,
    production,
    migrate: env["SERVER_MIGRATE"] !== "false",
    publicUrl: parsed.origin,
  };
}

function readGoogle(env: Record<string, string | undefined>): GoogleConfig | null {
  const clientId = env["GOOGLE_CLIENT_ID"] || undefined;
  const clientSecret = env["GOOGLE_CLIENT_SECRET"] || undefined;
  if (clientId === undefined && clientSecret === undefined) return null;
  if (clientId === undefined || clientSecret === undefined) throw new RangeError("set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither");
  if (!/^\S{1,200}\.apps\.googleusercontent\.com$/.test(clientId)) throw new RangeError("GOOGLE_CLIENT_ID must be a Google OAuth client id, ending .apps.googleusercontent.com");
  if (!/^\S{8,200}$/.test(clientSecret)) throw new RangeError("GOOGLE_CLIENT_SECRET must be the client's secret");
  return { clientId, clientSecret };
}

function readSlack(env: Record<string, string | undefined>, production: boolean): SlackConfig | null {
  const [clientId, clientSecret, key] = ["SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET", "SLACK_TOKEN_KEY"].map((name) => env[name] || undefined);
  if (clientId === undefined && clientSecret === undefined && key === undefined) return null;
  if (clientId === undefined || clientSecret === undefined || key === undefined) throw new RangeError("set all of SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and SLACK_TOKEN_KEY, or none");
  if (!/^[0-9]{1,30}\.[0-9]{1,30}$/.test(clientId)) throw new RangeError("SLACK_CLIENT_ID must be a Slack app's client id, two numbers with a dot between");
  if (!/^\S{8,200}$/.test(clientSecret)) throw new RangeError("SLACK_CLIENT_SECRET must be the Slack app's client secret");
  const tokenKey = Buffer.from(key, "base64");
  if (tokenKey.length !== TOKEN_KEY_BYTES || tokenKey.toString("base64") !== key) throw new RangeError("SLACK_TOKEN_KEY must be 32 random bytes in base64: openssl rand -base64 32");
  const url = env["SLACK_URL"] || SLACK_URL;
  // The end-to-end tests' stand-in for Slack. Production only ever sends tokens to Slack itself.
  if (production && url !== SLACK_URL) throw new RangeError("SLACK_URL is for tests; production uses Slack's own address");
  return { clientId, clientSecret, tokenKey, url };
}

function readMail(env: Record<string, string | undefined>, production: boolean): MailConfig {
  const kind = env["MAIL_TRANSPORT"] ?? (production ? (env["POSTMARK_SERVER_TOKEN"] ? "postmark" : "off") : "file");
  if (kind === "off") return { kind };
  if (kind === "file") {
    if (production) throw new RangeError("MAIL_TRANSPORT=file is for development; production sends through postmark");
    return { kind, path: env["MAIL_FILE"] ?? DEFAULT_MAIL_FILE };
  }
  if (kind !== "postmark") throw new RangeError(`MAIL_TRANSPORT must be postmark, file or off, not ${JSON.stringify(kind)}`);
  const token = env["POSTMARK_SERVER_TOKEN"];
  const from = env["MAIL_FROM"];
  if (token === undefined || token === "") throw new RangeError("POSTMARK_SERVER_TOKEN is required to send through postmark");
  if (from === undefined || !/^[^\s@]+@[^\s@]+$|<[^\s@]+@[^\s@]+>$/.test(from)) throw new RangeError("MAIL_FROM must be a sender address");
  return { kind, token, from };
}
