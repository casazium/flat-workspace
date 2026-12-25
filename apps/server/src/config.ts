import type { MailLimit } from "./mail-limit.ts";
import { parseAddress } from "./scan/clamd.ts";
import { checkSecret, DEV_POWERSYNC_SECRET, DEV_SECRET } from "@workspace/tokens";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLACK_URL } from "./slack/api.ts";
import { readKey } from "./seal.ts";
import { TOKEN_KEY_BYTES } from "./slack/install.ts";
import { readSecurityContact } from "./security-txt.ts";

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
/**
 * Stripe (M7 PR 2; decision 0089), or null: billing is then off, with no buying, no webhook and no nightly check.
 * `secretKey` is a secret or restricted key, test or live; `webhookSecret` signs the events Stripe sends; `url` is
 * Stripe's API, or the end-to-end tests' stand-in. `alertEmail`, when set, is told of anything a person must look at,
 * such as a second subscription that was cancelled and refunded.
 */
export type StripeConfig = { secretKey: string; webhookSecret: string; url: string; alertEmail: string | null };
/**
 * AI (M6; docs/design/m6-ai-mcp.md, "Where the model runs" and "Metering and caps"; decision 0079). `managedKey`: our
 * Anthropic key for managed AI, or null, which leaves managed AI off. `keyKey`: seals workspaces' own provider keys;
 * without it they can't save one. `workspaceCapMicros`: what one workspace's managed AI may cost a month, raised only
 * here. `budgetMicros`: what every workspace together may cost a month, or null for no server-wide limit.
 * `endpointPorts`: ports a workspace's own endpoint may use beside 443. `privateEndpoints`: whether an endpoint may be
 * on a private address, for a self-hosted install. `standin`: tests only, answers from the stand-in provider.
 */
export type AiConfig = {
  managedKey: string | null;
  keyKey: Buffer | null;
  workspaceCapMicros: number;
  budgetMicros: number | null;
  /** What one person may spend on managed AI in a UTC day, across workspaces (AI_PERSON_DAILY_CAP). */
  personDayMicros: number;
  /** What one chat answer may cost before it stops asking the model again (AI_CHAT_ANSWER_CAP). */
  answerMicros: number;
  /**
   * A workspace paying through Stripe (M7 PR 3; decision 0090): its managed AI a month when its admins set no limit
   * (AI_PAID_DEFAULT_CAP), and the most they can set (AI_PAID_MAX_CAP), against a stolen card running up a bill.
   */
  paidDefaultMicros: number;
  paidMaxMicros: number;
  /** What the managed AI we pay for may cost a month, every workspace together (AI_COMP_MONTHLY_BUDGET), or null for none. */
  compBudgetMicros: number | null;
  endpointPorts: number[];
  privateEndpoints: boolean;
  standin: boolean;
};
export type Config = {
  databaseUrl: string | undefined;
  host: string;
  port: number;
  tokenSecret: string;
  /** PowerSync's own (M7 PR 6f; decision 0096): signs only PowerSync's tokens, and is the only one PowerSync holds. */
  powersyncSecret: string;
  /** clamd's address for the malware check (M7 PR 6c), or null with it off. */
  clamd: { host: string; port: number } | null;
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
  stripe: StripeConfig | null;
  ai: AiConfig;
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
  /** Whether people make workspaces of their own (NEW_WORKSPACES; decision 0129). */
  newWorkspaces: boolean;
  /** Whether files no page shows any more are counted and deleted (REMOVED_FILES; decision 0151). */
  removedFiles: boolean;
  /** Whether link cards may ask this server for a page's title (M1b PR 3); LINK_PREVIEWS=off turns it off. */
  linkPreviews: boolean;
  /** Watching the backups (M7 PR 5; decision 0093): without BACKUP_ALERT_EMAIL, nobody is emailed and nothing watches. */
  backups: BackupsConfig;
  /** What the email provider allows, and who is told as it runs out or refuses a code (decision 0139). */
  mailLimit: MailLimit | null;
  mailAlertEmail: string | null;
  /** Where to report a security problem, as security.txt's Contact (decision 0101); null serves none. */
  securityContact: string | null;
};

/** Who is emailed when a backup is missed or archiving fails, and how much write-ahead log is too much. */
/**
 * `restoreOnly`: BACKUP_MODE=restore-only, a restore not yet checked or a drill's copy (deploy/restore.md), where
 * `admin tell-owners` sends nothing (M7 PR 7).
 */
export type BackupsConfig = { alertEmail: string | null; walLimitBytes: number; restoreOnly: boolean };
export const DEFAULT_WAL_ALERT_GB = 8;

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
/** Managed AI's monthly cap per workspace, in dollars, until whoever runs the server sets AI_WORKSPACE_MONTHLY_CAP. */
export const DEFAULT_AI_WORKSPACE_CAP = 10;
/** Managed AI's daily limit per person, and chat's limit per answer, in dollars (M6 question 7). */
export const DEFAULT_AI_PERSON_DAILY_CAP = 5;
export const DEFAULT_AI_CHAT_ANSWER_CAP = 0.5;
/** A paying workspace's managed AI a month, in dollars, until its admins set a limit (question 13). */
export const DEFAULT_AI_PAID_CAP = 50;
/** The most a paying workspace's admins can set (question 13). */
export const DEFAULT_AI_PAID_MAX_CAP = 500;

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
  let powersyncSecret: string;
  try {
    powersyncSecret = checkSecret(env["POWERSYNC_TOKEN_SECRET"] ?? (production ? undefined : DEV_POWERSYNC_SECRET), production);
  } catch (error) {
    throw new RangeError(`POWERSYNC_TOKEN_SECRET: ${(error as Error).message}`);
  }
  // A secret of its own, or reading PowerSync's settings would let someone sign anything else (decision 0096).
  if (production && (powersyncSecret === tokenSecret || powersyncSecret === authSecret)) throw new RangeError("POWERSYNC_TOKEN_SECRET must differ from TOKEN_SECRET and AUTH_SECRET");
  // The development auth secret is public too, and long enough to pass the token secrets' own checks.
  if (production && (tokenSecret === DEV_AUTH_SECRET || powersyncSecret === DEV_AUTH_SECRET)) throw new RangeError("TOKEN_SECRET and POWERSYNC_TOKEN_SECRET must not be the development auth secret");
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
  const makes = (env["NEW_WORKSPACES"] || "on").toLowerCase();
  if (makes !== "on" && makes !== "off") throw new RangeError(`NEW_WORKSPACES must be on or off, not ${JSON.stringify(env["NEW_WORKSPACES"])}`);
  const removed = (env["REMOVED_FILES"] || "on").toLowerCase();
  if (removed !== "on" && removed !== "off") throw new RangeError(`REMOVED_FILES must be on or off, not ${JSON.stringify(env["REMOVED_FILES"])}`);
  return {
    newWorkspaces: makes === "on",
    removedFiles: removed === "on",
    backups: readBackups(env),
    ...readMailLimit(env),
    clamd: readClamd(env, production),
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
    stripe: readStripe(env, production),
    ai: readAi(env, production),
    databaseUrl: env["DATABASE_URL"],
    host: env["SERVER_HOST"] ?? "127.0.0.1",
    port: Number(portText),
    tokenSecret,
    powersyncSecret,
    production,
    migrate: env["SERVER_MIGRATE"] !== "false",
    publicUrl: parsed.origin,
    securityContact: readSecurityContact(env["SECURITY_CONTACT"]),
  };
}

/**
 * clamd's address, for checking files for malware (M7 PR 6c; decision 0097), or null with scanning off. In production
 * it is required unless MALWARE_SCAN=off says otherwise, knowingly; in development it's off unless given.
 */
function readClamd(env: Record<string, string | undefined>, production: boolean): { host: string; port: number } | null {
  const scan = env["MALWARE_SCAN"] || undefined;
  if (scan !== undefined && scan !== "on" && scan !== "off") throw new RangeError(`MALWARE_SCAN must be on or off, not ${JSON.stringify(scan)}`);
  const address = env["CLAMD_ADDRESS"] || undefined;
  // Off is said knowingly, and wins over an address: the compose files always give one (decision 0118). The server warns
  // at start that files aren't checked, and /api/health says so.
  if (scan === "off") return null;
  if (address === undefined) {
    if (production || scan === "on") throw new RangeError("CLAMD_ADDRESS is required to check files for malware; set MALWARE_SCAN=off to run without it");
    return null;
  }
  return parseAddress(address);
}

/**
 * MAIL_LIMIT, such as 100/month or 100/day: this server's share of what the provider allows. MAIL_LIMIT_RESETS_ON: the
 * day of the month its count starts again. MAIL_ALERT_EMAIL is told
 * by email, and in the app when it signs in there; it is BACKUP_ALERT_EMAIL unless set.
 */
function readMailLimit(env: Record<string, string | undefined>): { mailLimit: MailLimit | null; mailAlertEmail: string | null } {
  const own = env["MAIL_ALERT_EMAIL"] || null;
  if (own !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(own)) throw new RangeError("MAIL_ALERT_EMAIL must be an email address");
  const hold = (env["MAIL_HOLD_NOTIFICATIONS"] || "on").toLowerCase();
  if (hold !== "on" && hold !== "off") throw new RangeError(`MAIL_HOLD_NOTIFICATIONS must be on or off, not ${JSON.stringify(env["MAIL_HOLD_NOTIFICATIONS"])}`);
  const text = env["MAIL_LIMIT"] || null;
  const parts = text === null ? null : /^([1-9][0-9]{1,8})\/(month|day)$/.exec(text);
  if (text !== null && parts === null) throw new RangeError(`MAIL_LIMIT must be a number of emails, 10 or more, a month or a day, such as 100/month, not ${JSON.stringify(text)}`);
  const resets = env["MAIL_LIMIT_RESETS_ON"] || null;
  if (resets !== null && !/^([1-9]|[12][0-9]|3[01])$/.test(resets)) throw new RangeError(`MAIL_LIMIT_RESETS_ON must be a day of the month, 1 to 31, not ${JSON.stringify(resets)}`);
  if (resets !== null && parts?.[2] === "day") throw new RangeError("MAIL_LIMIT_RESETS_ON is for a limit a month: one a day starts again at midnight UTC");
  return { mailLimit: parts === null ? null : { count: Number(parts[1]), per: parts[2] as MailLimit["per"], resetsOn: resets === null ? null : Number(resets), hold: hold === "on" }, mailAlertEmail: own ?? (env["BACKUP_ALERT_EMAIL"] || null) };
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

function readBackups(env: Record<string, string | undefined>): BackupsConfig {
  const alertEmail = env["BACKUP_ALERT_EMAIL"] || null;
  const walText = env["BACKUP_WAL_ALERT_GB"] || String(DEFAULT_WAL_ALERT_GB);
  if (!/^[0-9]{1,4}(\.[0-9]{1,3})?$/.test(walText) || Number(walText) <= 0) throw new RangeError(`BACKUP_WAL_ALERT_GB must be a number of gigabytes, not ${JSON.stringify(walText)}`);
  if (alertEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail)) throw new RangeError(`BACKUP_ALERT_EMAIL must be an email address, not ${JSON.stringify(alertEmail)}`);
  const mode = env["BACKUP_MODE"] || "on";
  if (mode !== "on" && mode !== "restore-only") throw new RangeError(`BACKUP_MODE must be on or restore-only, not ${JSON.stringify(mode)}`);
  return { alertEmail, walLimitBytes: Math.round(Number(walText) * 1024 ** 3), restoreOnly: mode === "restore-only" };
}

/** Stripe's own API. Anything else is the end-to-end tests' stand-in, refused in production. */
export const STRIPE_URL = "https://api.stripe.com";

function readStripe(env: Record<string, string | undefined>, production: boolean): StripeConfig | null {
  const secretKey = env["STRIPE_SECRET_KEY"] || undefined;
  const webhookSecret = env["STRIPE_WEBHOOK_SECRET"] || undefined;
  if (secretKey === undefined && webhookSecret === undefined) return null;
  if (secretKey === undefined || webhookSecret === undefined) throw new RangeError("set both STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET, or neither");
  // A publishable key (pk_) is no use to the server, and a secret one pasted in its place is the usual mistake.
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{10,240}$/.test(secretKey)) throw new RangeError("STRIPE_SECRET_KEY must be a Stripe secret or restricted key, sk_ or rk_ then test_ or live_");
  if (!/^whsec_[A-Za-z0-9+/=]{10,240}$/.test(webhookSecret)) throw new RangeError("STRIPE_WEBHOOK_SECRET must be the webhook endpoint's signing secret, whsec_…");
  const url = env["STRIPE_URL"] || STRIPE_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RangeError(`STRIPE_URL must be a URL, not ${JSON.stringify(url)}`);
  }
  // The end-to-end tests' stand-in. Production only ever sends its key to Stripe itself.
  if (production && parsed.origin !== STRIPE_URL) throw new RangeError("STRIPE_URL is for tests; production uses Stripe's own address");
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new RangeError("STRIPE_URL must be http or https");
  if (parsed.origin !== STRIPE_URL && secretKey.includes("_live_")) throw new RangeError("a live STRIPE_SECRET_KEY goes only to Stripe's own address: use a test key with STRIPE_URL");
  const alertEmail = env["BILLING_ALERT_EMAIL"] || null;
  if (alertEmail !== null && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/.test(alertEmail)) throw new RangeError("BILLING_ALERT_EMAIL must be an email address");
  return { secretKey, webhookSecret, url: parsed.origin, alertEmail };
}

/** Dollars, up to two decimal places, as millionths of a dollar. */
function dollars(name: string, text: string): number {
  if (!/^[0-9]{1,7}(\.[0-9]{1,2})?$/.test(text)) throw new RangeError(`${name} must be a number of dollars, such as 10 or 2.50, not ${JSON.stringify(text)}`);
  return Math.round(Number(text) * 100) * 10_000;
}

/**
 * Headers the AI SDKs add to every request from the environment, with no option to turn them off (decisions 0077 and
 * 0078). Set on the server, they would go to every provider and endpoint a workspace chose, its own included.
 */
export const AI_HEADER_VARIABLES = ["ANTHROPIC_CUSTOM_HEADERS", "OPENAI_CUSTOM_HEADERS"] as const;

function readAi(env: Record<string, string | undefined>, production: boolean): AiConfig {
  for (const name of AI_HEADER_VARIABLES) {
    if ((env[name] ?? "") !== "") throw new RangeError(`${name} must not be set: AI requests would carry its headers to every workspace's provider`);
  }
  const managedKey = env["AI_ANTHROPIC_KEY"] || null;
  if (managedKey !== null && !/^\S{20,400}$/.test(managedKey)) throw new RangeError("AI_ANTHROPIC_KEY must be an Anthropic API key");
  const keyText = env["AI_KEY_KEY"] || null;
  const keyKey = keyText === null ? null : readKey("AI_KEY_KEY", keyText);
  const capText = env["AI_WORKSPACE_MONTHLY_CAP"] || String(DEFAULT_AI_WORKSPACE_CAP);
  const budgetText = env["AI_MONTHLY_BUDGET"] || null;
  const portsText = (env["AI_ENDPOINT_PORTS"] || "").trim();
  const endpointPorts = portsText === "" ? [] : portsText.split(",").map((p) => p.trim());
  for (const port of endpointPorts) {
    if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new RangeError(`AI_ENDPOINT_PORTS must be port numbers separated by commas, not ${JSON.stringify(portsText)}`);
  }
  const onOff = (name: string) => {
    const value = (env[name] || "off").toLowerCase();
    if (value !== "on" && value !== "off") throw new RangeError(`${name} must be on or off, not ${JSON.stringify(env[name])}`);
    return value === "on";
  };
  const standin = onOff("AI_STANDIN");
  // The stand-in answers every request with the selection in capitals: never in front of real people.
  if (production && standin) throw new RangeError("AI_STANDIN is for tests; production answers with a real provider");
  const paidDefaultMicros = dollars("AI_PAID_DEFAULT_CAP", env["AI_PAID_DEFAULT_CAP"] || String(DEFAULT_AI_PAID_CAP));
  const paidMaxMicros = dollars("AI_PAID_MAX_CAP", env["AI_PAID_MAX_CAP"] || String(DEFAULT_AI_PAID_MAX_CAP));
  if (paidDefaultMicros > paidMaxMicros) throw new RangeError("AI_PAID_DEFAULT_CAP can't be more than AI_PAID_MAX_CAP");
  const compText = env["AI_COMP_MONTHLY_BUDGET"] || null;
  return {
    managedKey,
    keyKey,
    workspaceCapMicros: dollars("AI_WORKSPACE_MONTHLY_CAP", capText),
    budgetMicros: budgetText === null ? null : dollars("AI_MONTHLY_BUDGET", budgetText),
    personDayMicros: dollars("AI_PERSON_DAILY_CAP", env["AI_PERSON_DAILY_CAP"] || String(DEFAULT_AI_PERSON_DAILY_CAP)),
    answerMicros: dollars("AI_CHAT_ANSWER_CAP", env["AI_CHAT_ANSWER_CAP"] || String(DEFAULT_AI_CHAT_ANSWER_CAP)),
    paidDefaultMicros,
    paidMaxMicros,
    compBudgetMicros: compText === null ? null : dollars("AI_COMP_MONTHLY_BUDGET", compText),
    endpointPorts: [...new Set(endpointPorts.map(Number))].filter((p) => p !== 443).sort((a, b) => a - b),
    privateEndpoints: onOff("AI_PRIVATE_ENDPOINTS"),
    standin,
  };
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
