import { readFileSync } from "node:fs";
import { DEV_POWERSYNC_SECRET, DEV_SECRET } from "@workspace/tokens";
import { describe, expect, it } from "vitest";
import { DEFAULT_WAL_ALERT_GB, DEFAULT_ATTACHMENTS_DIR, DEFAULT_IP_HEADER, DEFAULT_MAIL_FILE, DEFAULT_PORT, DEFAULT_PUBLIC_URL, DEFAULT_STORAGE_GB, DEFAULT_SYNC_URL, DEV_AUTH_SECRET, readConfig } from "./config.ts";

const SECRET = "s".repeat(40);
const AUTH = "a".repeat(40);
const prod = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://x@y/z",
  TOKEN_SECRET: SECRET,
  POWERSYNC_TOKEN_SECRET: "p".repeat(40),
  PUBLIC_URL: "https://staging.example.test",
  AUTH_SECRET: AUTH,
  POSTMARK_SERVER_TOKEN: "pm-token",
  MAIL_FROM: "Sign-in <signin@mail.example.test>",
  ATTACHMENTS_DIR: "/var/lib/attachments",
  CLAMD_ADDRESS: "clamav:3310",
};

describe("positive", () => {
  it("uses development defaults outside production", () => {
    expect(readConfig({})).toEqual({
      databaseUrl: undefined,
      host: "127.0.0.1",
      port: DEFAULT_PORT,
      tokenSecret: DEV_SECRET,
      powersyncSecret: DEV_POWERSYNC_SECRET,
      clamd: null,
      production: false,
      migrate: true,
      publicUrl: DEFAULT_PUBLIC_URL,
      authSecret: DEV_AUTH_SECRET,
      ipHeader: DEFAULT_IP_HEADER,
      linkPreviews: true,
      newWorkspaces: true,
      removedFiles: true,
      mail: { kind: "file", path: DEFAULT_MAIL_FILE },
      notificationStream: null,
      notificationMailEveryS: 60,
      slack: null,
      stripe: null,
      ai: { managedKey: null, keyKey: null, workspaceCapMicros: 10_000_000, budgetMicros: null, personDayMicros: 5_000_000, answerMicros: 500_000, paidDefaultMicros: 50_000_000, paidMaxMicros: 500_000_000, compBudgetMicros: null, endpointPorts: [], privateEndpoints: false, standin: false },
      google: null,
      powersyncStorageUrl: null,
      compactRequestFile: null,
      backups: { alertEmail: null, walLimitBytes: 8 * 1024 ** 3, restoreOnly: false },
      mailLimit: null,
      mailAlertEmail: null,
      securityContact: null,
      attachmentsDir: DEFAULT_ATTACHMENTS_DIR,
      storageQuotaBytes: DEFAULT_STORAGE_GB * 1024 ** 3,
      syncUrl: DEFAULT_SYNC_URL,
    });
  });

  it("reads where the page service is, for re-imports", () => {
    expect(readConfig({ SYNC_URL: "ws://sync:4322" }).syncUrl).toBe("ws://sync:4322");
    expect(readConfig({ SYNC_URL: "wss://example.test/sync" }).syncUrl).toBe("wss://example.test/sync");
    expect(readConfig({ SYNC_URL: "" }).syncUrl).toBe(DEFAULT_SYNC_URL);
  });

  it("reads where attachments are kept and what a workspace may store", () => {
    expect(readConfig({ ...prod, WORKSPACE_STORAGE_GB: "10" })).toMatchObject({ attachmentsDir: "/var/lib/attachments", storageQuotaBytes: 10 * 1024 ** 3 });
    expect(readConfig({ ATTACHMENTS_DIR: "/data/files", WORKSPACE_STORAGE_GB: "0.5" })).toMatchObject({ attachmentsDir: "/data/files", storageQuotaBytes: 512 * 1024 ** 2 });
  });

  it("reads Google sign-in's client", () => {
    const google = { GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-secret" };
    expect(readConfig({ ...prod, ...google }).google).toEqual({ clientId: "1234-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-secret" });
  });

  it("reads every setting in production", () => {
    const config = readConfig({ ...prod, SERVER_PORT: "8080", SERVER_HOST: "0.0.0.0", SERVER_MIGRATE: "false" });
    expect(config).toMatchObject({ port: 8080, host: "0.0.0.0", tokenSecret: SECRET, production: true, migrate: false, publicUrl: "https://staging.example.test" });
    expect(config).toMatchObject({ authSecret: AUTH, ipHeader: "x-real-ip", mail: { kind: "postmark", token: "pm-token", from: "Sign-in <signin@mail.example.test>" } });
  });

  it("reads the client address header and a development mail file", () => {
    expect(readConfig({ CLIENT_IP_HEADER: "CF-Connecting-IP", MAIL_FILE: "/tmp/codes.log" })).toMatchObject({ ipHeader: "cf-connecting-ip", mail: { kind: "file", path: "/tmp/codes.log" } });
    expect(readConfig({ MAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "t", MAIL_FROM: "a@b.test" }).mail).toEqual({ kind: "postmark", token: "t", from: "a@b.test" });
  });
});

describe("positive, notification email (M5 PR 3)", () => {
  it("reads Postmark's stream for it and how often to look, and sends none through Postmark without a stream", () => {
    expect(readConfig(prod).notificationStream).toBeNull();
    expect(readConfig({ ...prod, POSTMARK_NOTIFICATION_STREAM: "notifications", NOTIFICATION_MAIL_EVERY_S: "5" })).toMatchObject({ notificationStream: "notifications", notificationMailEveryS: 5 });
    expect(readConfig({ POSTMARK_NOTIFICATION_STREAM: "", NOTIFICATION_MAIL_EVERY_S: "" })).toMatchObject({ notificationStream: null, notificationMailEveryS: 60 });
  });
});

describe("positive, link previews (M1b PR 3)", () => {
  it("turns them on unless told off, in any case", () => {
    expect(readConfig(prod).linkPreviews).toBe(true);
    expect(readConfig({ LINK_PREVIEWS: "" }).linkPreviews).toBe(true);
    expect(readConfig({ LINK_PREVIEWS: "on" }).linkPreviews).toBe(true);
    expect(readConfig({ ...prod, LINK_PREVIEWS: "off" }).linkPreviews).toBe(false);
    expect(readConfig({ LINK_PREVIEWS: "OFF" }).linkPreviews).toBe(false);
    expect([{}, prod, { NEW_WORKSPACES: "" }, { NEW_WORKSPACES: "Off" }].map((e) => readConfig(e).newWorkspaces)).toEqual([true, true, true, false]);
    expect([{}, prod, { REMOVED_FILES: "" }, { REMOVED_FILES: "Off" }].map((e) => readConfig(e).removedFiles)).toEqual([true, true, true, false]);
  });
});

describe("negative, link previews", () => {
  it("refuses anything but on or off, so a typo never leaves them on unnoticed", () => {
    for (const bad of ["no", "false", "0", "disabled", " off"]) expect(() => readConfig({ LINK_PREVIEWS: bad }), bad).toThrow(/LINK_PREVIEWS must be on or off/);
    for (const bad of ["no", "false", "2"]) expect(() => readConfig({ NEW_WORKSPACES: bad }), bad).toThrow(/NEW_WORKSPACES must be on or off/);
    for (const bad of ["no", "0", "30"]) expect(() => readConfig({ REMOVED_FILES: bad }), bad).toThrow(/REMOVED_FILES must be on or off/);
  });
});

describe("negative, notification email", () => {
  it("refuses sign-in codes' stream, a malformed one, and a time that isn't 1 to 3600 seconds", () => {
    expect(() => readConfig({ POSTMARK_NOTIFICATION_STREAM: "outbound" })).toThrow(/stream of its own/);
    for (const bad of ["Has Space", "-x", "x".repeat(31)]) expect(() => readConfig({ POSTMARK_NOTIFICATION_STREAM: bad }), bad).toThrow(/stream's id/);
    for (const bad of ["0", "3601", "-1", "1.5", "soon"]) expect(() => readConfig({ NOTIFICATION_MAIL_EVERY_S: bad }), bad).toThrow(/1 to 3600/);
  });
});

describe("negative", () => {
  it("refuses to start in production without a database, a public URL or a real secret", () => {
    expect(() => readConfig({ ...prod, DATABASE_URL: undefined })).toThrow("DATABASE_URL");
    expect(() => readConfig({ ...prod, PUBLIC_URL: undefined })).toThrow("PUBLIC_URL is required");
    expect(() => readConfig({ ...prod, TOKEN_SECRET: undefined })).toThrow("required");
    expect(() => readConfig({ ...prod, TOKEN_SECRET: DEV_SECRET })).toThrow("development");
    expect(() => readConfig({ ...prod, TOKEN_SECRET: "short" })).toThrow("at least");
  });

  it("refuses to start in production without PowerSync's own real secret (M7 PR 6f)", () => {
    expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: undefined })).toThrow("POWERSYNC_TOKEN_SECRET: a token secret is required");
    expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: "short" })).toThrow("POWERSYNC_TOKEN_SECRET: the token secret must be at least");
    for (const dev of [DEV_SECRET, DEV_POWERSYNC_SECRET]) {
      expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: dev })).toThrow("development");
      expect(() => readConfig({ ...prod, TOKEN_SECRET: dev })).toThrow("development");
    }
    expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: SECRET })).toThrow("must differ from TOKEN_SECRET and AUTH_SECRET");
    expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: AUTH })).toThrow("must differ from TOKEN_SECRET and AUTH_SECRET");
    expect(() => readConfig({ ...prod, POWERSYNC_TOKEN_SECRET: DEV_AUTH_SECRET })).toThrow("must not be the development auth secret");
    expect(() => readConfig({ ...prod, TOKEN_SECRET: DEV_AUTH_SECRET })).toThrow("must not be the development auth secret");
    expect(readConfig(prod).powersyncSecret).toBe("p".repeat(40));
  });

  it("refuses bad ports and public URLs, and plain http in production", () => {
    for (const port of ["0", "65536", "80a", "", "-1"]) expect(() => readConfig({ SERVER_PORT: port })).toThrow("SERVER_PORT");
    expect(() => readConfig({ PUBLIC_URL: "not a url" })).toThrow("must be a URL");
    expect(() => readConfig({ PUBLIC_URL: "ftp://example.test" })).toThrow("http or https");
    expect(() => readConfig({ ...prod, PUBLIC_URL: "http://staging.example.test" })).toThrow("https in production");
  });

  it("refuses Better Auth's own environment variables, which would override this configuration", () => {
    for (const name of ["BETTER_AUTH_SECRET", "BETTER_AUTH_SECRETS", "BETTER_AUTH_TRUSTED_ORIGINS", "BETTER_AUTH_TELEMETRY", "BETTER_AUTH_URL"]) {
      expect(() => readConfig({ [name]: "x" })).toThrow(`unset ${name}`);
    }
    expect(() => readConfig({ BETTER_AUTH_URL: "x", BETTER_AUTH_SECRET: "y" })).toThrow("unset BETTER_AUTH_SECRET, BETTER_AUTH_URL:");
  });

  it("refuses production without a real auth secret or mail, and a client address header a client can forge", () => {
    expect(() => readConfig({ ...prod, AUTH_SECRET: undefined })).toThrow("AUTH_SECRET is required");
    expect(() => readConfig({ ...prod, AUTH_SECRET: DEV_AUTH_SECRET })).toThrow("at least 32");
    expect(() => readConfig({ ...prod, AUTH_SECRET: "x".repeat(31) })).toThrow("at least 32");
    expect(() => readConfig({ ...prod, MAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: undefined })).toThrow("POSTMARK_SERVER_TOKEN");
    expect(() => readConfig({ ...prod, MAIL_TRANSPORT: "postmark", POSTMARK_SERVER_TOKEN: "" })).toThrow("POSTMARK_SERVER_TOKEN");
    for (const from of [undefined, "", "nobody", "a b@c.test"]) expect(() => readConfig({ ...prod, MAIL_FROM: from })).toThrow("MAIL_FROM");
    expect(() => readConfig({ ...prod, MAIL_TRANSPORT: "file" })).toThrow("production sends through postmark");
    expect(() => readConfig({ MAIL_TRANSPORT: "smtp" })).toThrow("postmark, file or off");
    for (const header of ["X-Forwarded-For", "forwarded"]) expect(() => readConfig({ CLIENT_IP_HEADER: header })).toThrow("one a client can append to");
    for (const header of ["", "x real ip", "x".repeat(65), "x_ip"]) expect(() => readConfig({ CLIENT_IP_HEADER: header })).toThrow("CLIENT_IP_HEADER must be a header name");
  });
});

describe("negative, attachments", () => {
  it("refuses production without a folder for attachments, and a relative one anywhere", () => {
    const { ATTACHMENTS_DIR: _dir, ...noDir } = prod;
    expect(() => readConfig(noDir)).toThrow("ATTACHMENTS_DIR is required in production");
    expect(() => readConfig({ ...prod, ATTACHMENTS_DIR: "" })).toThrow("ATTACHMENTS_DIR is required in production");
    expect(() => readConfig({ ATTACHMENTS_DIR: "data/files" })).toThrow("absolute path");
  });

  it("refuses a storage limit that isn't a positive number of gigabytes", () => {
    for (const bad of ["0", "-1", "two", "1e3", "1.2345", "12345", ""]) expect(() => readConfig({ WORKSPACE_STORAGE_GB: bad }), bad).toThrow("WORKSPACE_STORAGE_GB");
    for (const bad of ["http://sync:4322", "sync:4322", "ws://", "ws://a b", " ws://sync"]) expect(() => readConfig({ SYNC_URL: bad }), bad).toThrow("SYNC_URL");
  });
});

describe("negative, Google", () => {
  it("refuses half a Google client, and values that aren't one", () => {
    const id = "1234-abc.apps.googleusercontent.com";
    expect(() => readConfig({ GOOGLE_CLIENT_ID: id })).toThrow("both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET");
    expect(() => readConfig({ GOOGLE_CLIENT_SECRET: "GOCSPX-secret" })).toThrow("both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET");
    expect(() => readConfig({ GOOGLE_CLIENT_ID: "my-app", GOOGLE_CLIENT_SECRET: "GOCSPX-secret" })).toThrow("must be a Google OAuth client id");
    expect(() => readConfig({ GOOGLE_CLIENT_ID: "a b.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-secret" })).toThrow("must be a Google OAuth client id");
    expect(() => readConfig({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: "short" })).toThrow("must be the client's secret");
  });
});

const KEY = Buffer.alloc(32, 7).toString("base64");
const SLACK = { SLACK_CLIENT_ID: "123.456", SLACK_CLIENT_SECRET: "0123456789abcdef", SLACK_TOKEN_KEY: KEY };

describe("positive, Slack", () => {
  it("reads the Slack app's client and the key its tokens are kept under, production included", () => {
    expect(readConfig({ ...prod, ...SLACK }).slack).toEqual({ clientId: "123.456", clientSecret: "0123456789abcdef", tokenKey: Buffer.alloc(32, 7), url: "https://slack.com" });
    expect(readConfig({ ...SLACK, SLACK_URL: "http://127.0.0.1:4399" }).slack!.url).toBe("http://127.0.0.1:4399");
  });
});

describe("negative, Slack", () => {
  it("refuses some of the settings without the others", () => {
    for (const name of Object.keys(SLACK)) expect(() => readConfig({ ...SLACK, [name]: undefined }), name).toThrow("or none");
  });

  it("refuses values that aren't a client's, or a key that isn't 32 bytes, and doesn't repeat a secret", () => {
    for (const id of ["abc", "123", "1.2.3", "1.2 "]) expect(() => readConfig({ ...SLACK, SLACK_CLIENT_ID: id }), id).toThrow("SLACK_CLIENT_ID must be");
    expect(() => readConfig({ ...SLACK, SLACK_CLIENT_SECRET: "short" })).toThrow("SLACK_CLIENT_SECRET must be");
    for (const bad of ["short", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), `${KEY}!`, "a".repeat(64)]) {
      expect(() => readConfig({ ...SLACK, SLACK_TOKEN_KEY: bad }), bad).toThrow(/^SLACK_TOKEN_KEY must be 32 random bytes in base64: openssl rand -base64 32$/);
    }
  });

  it("sends tokens nowhere but Slack in production", () => {
    expect(() => readConfig({ ...prod, ...SLACK, SLACK_URL: "https://slack.example" })).toThrow("SLACK_URL is for tests");
  });
});

// Made-up keys in Stripe's shapes: no real key is ever in the repository.
const STRIPE = { STRIPE_SECRET_KEY: "sk_test_0123456789abcdef", STRIPE_WEBHOOK_SECRET: "whsec_0123456789abcdef" };

describe("positive, Stripe (M7 PR 2)", () => {
  it("reads the keys, with Stripe's own address and no alert address by default", () => {
    expect(readConfig({ ...prod, ...STRIPE }).stripe).toEqual({ secretKey: STRIPE.STRIPE_SECRET_KEY, webhookSecret: STRIPE.STRIPE_WEBHOOK_SECRET, url: "https://api.stripe.com", alertEmail: null });
  });

  it("takes restricted and live keys, test keys in production (staging), an alert address and a stand-in in development", () => {
    expect(readConfig({ ...prod, ...STRIPE, STRIPE_SECRET_KEY: "rk_live_0123456789abcdef" }).stripe!.secretKey).toBe("rk_live_0123456789abcdef");
    expect(readConfig({ ...STRIPE, BILLING_ALERT_EMAIL: "ops@example.test" }).stripe!.alertEmail).toBe("ops@example.test");
    expect(readConfig({ ...STRIPE, STRIPE_URL: "http://127.0.0.1:4325/" }).stripe!.url).toBe("http://127.0.0.1:4325");
  });

  it("leaves billing off without keys", () => {
    expect(readConfig({}).stripe).toBeNull();
    expect(readConfig(prod).stripe).toBeNull();
  });
});

describe("negative, Stripe", () => {
  it("wants both keys or neither", () => {
    for (const name of Object.keys(STRIPE)) expect(() => readConfig({ ...STRIPE, [name]: undefined }), name).toThrow("or neither");
  });

  it("refuses keys that aren't a secret key and a signing secret", () => {
    for (const key of ["pk_test_0123456789abcdef", "sk_0123456789abcdef", "sk_test_short", "sk_test_0123456789 abcdef"]) expect(() => readConfig({ ...STRIPE, STRIPE_SECRET_KEY: key }), key).toThrow("STRIPE_SECRET_KEY must be");
    for (const secret of ["0123456789abcdef", "whsec_short", "whsec_0123456789 abcdef"]) expect(() => readConfig({ ...STRIPE, STRIPE_WEBHOOK_SECRET: secret }), secret).toThrow("STRIPE_WEBHOOK_SECRET must be");
  });

  it("sends the key nowhere but Stripe in production", () => {
    expect(() => readConfig({ ...prod, ...STRIPE, STRIPE_URL: "http://127.0.0.1:4325" })).toThrow("STRIPE_URL is for tests");
    expect(() => readConfig({ ...prod, ...STRIPE, STRIPE_URL: "https://api.stripe.com.example.test" })).toThrow("STRIPE_URL is for tests");
  });

  it("refuses a stand-in that isn't an http address, and an alert address that isn't one", () => {
    expect(() => readConfig({ ...STRIPE, STRIPE_URL: "not a url" })).toThrow("STRIPE_URL must be a URL");
    expect(() => readConfig({ ...STRIPE, STRIPE_URL: "ftp://127.0.0.1" })).toThrow("STRIPE_URL must be http or https");
    expect(() => readConfig({ ...STRIPE, BILLING_ALERT_EMAIL: "ops" })).toThrow("BILLING_ALERT_EMAIL must be");
    expect(() => readConfig({ ...STRIPE, STRIPE_SECRET_KEY: "sk_live_0123456789abcdef", STRIPE_URL: "http://127.0.0.1:4325" })).toThrow("a live STRIPE_SECRET_KEY goes only");
  });
});

describe("edge cases", () => {
  it("treats empty Stripe settings as unset, and keeps only a stand-in's origin", () => {
    expect(readConfig({ STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "", STRIPE_URL: "", BILLING_ALERT_EMAIL: "" }).stripe).toBeNull();
    expect(readConfig({ ...STRIPE, STRIPE_URL: "http://127.0.0.1:4325/v1/anything?x=1" }).stripe!.url).toBe("http://127.0.0.1:4325");
    expect(readConfig({ ...prod, ...STRIPE, STRIPE_URL: "https://api.stripe.com/" }).stripe!.url).toBe("https://api.stripe.com");
  });

  it("treats empty Slack settings as unset", () => {
    expect(readConfig({ SLACK_CLIENT_ID: "", SLACK_CLIENT_SECRET: "", SLACK_TOKEN_KEY: "" }).slack).toBeNull();
  });

  it("treats empty Google settings as unset", () => {
    expect(readConfig({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }).google).toBeNull();
  });

  it("accepts a 32-character auth secret in production, and ignores an unset Better Auth variable", () => {
    expect(readConfig({ ...prod, AUTH_SECRET: "x".repeat(32) }).authSecret).toBe("x".repeat(32));
    expect(readConfig({ BETTER_AUTH_SECRET: undefined }).production).toBe(false);
  });

  it("runs production without sign-in mail until a Postmark token is set, and turns mail off on request", () => {
    expect(readConfig({ ...prod, POSTMARK_SERVER_TOKEN: undefined, MAIL_FROM: undefined }).mail).toEqual({ kind: "off" });
    expect(readConfig({ ...prod, POSTMARK_SERVER_TOKEN: "" }).mail).toEqual({ kind: "off" });
    expect(readConfig({ MAIL_TRANSPORT: "off" }).mail).toEqual({ kind: "off" });
  });

  it("keeps only the origin of the public URL, and accepts the port bounds", () => {
    expect(readConfig({ PUBLIC_URL: "http://localhost:5173/some/path?x=1#y" }).publicUrl).toBe("http://localhost:5173");
    expect(readConfig({ SERVER_PORT: "1" }).port).toBe(1);
    expect(readConfig({ SERVER_PORT: "65535" }).port).toBe(65535);
  });

  it("migrates unless told exactly \"false\"", () => {
    expect(readConfig({ SERVER_MIGRATE: "0" }).migrate).toBe(true);
    expect(readConfig({ SERVER_MIGRATE: "FALSE" }).migrate).toBe(true);
  });
});

describe("positive, AI (M6 PR 1)", () => {
  it("is off by default, with the default cap", () => {
    expect(readConfig({}).ai).toEqual({ managedKey: null, keyKey: null, workspaceCapMicros: 10_000_000, budgetMicros: null, personDayMicros: 5_000_000, answerMicros: 500_000, paidDefaultMicros: 50_000_000, paidMaxMicros: 500_000_000, compBudgetMicros: null, endpointPorts: [], privateEndpoints: false, standin: false });
  });

  it("reads managed AI's key, the key for own keys, caps, ports and private endpoints, production included", () => {
    const ai = readConfig({
      ...prod,
      AI_ANTHROPIC_KEY: "sk-ant-api03-0123456789abcdef",
      AI_KEY_KEY: KEY,
      AI_WORKSPACE_MONTHLY_CAP: "25.50",
      AI_PERSON_DAILY_CAP: "2",
      AI_CHAT_ANSWER_CAP: "0.25",
      AI_MONTHLY_BUDGET: "1000",
      AI_ENDPOINT_PORTS: "11434, 8443,11434,443",
      AI_PRIVATE_ENDPOINTS: "ON",
    }).ai;
    expect(ai).toEqual({ managedKey: "sk-ant-api03-0123456789abcdef", keyKey: Buffer.alloc(32, 7), workspaceCapMicros: 25_500_000, budgetMicros: 1_000_000_000, personDayMicros: 2_000_000, answerMicros: 250_000, paidDefaultMicros: 50_000_000, paidMaxMicros: 500_000_000, compBudgetMicros: null, endpointPorts: [8443, 11434], privateEndpoints: true, standin: false });
  });

  it("answers from the stand-in for tests", () => {
    expect(readConfig({ AI_STANDIN: "on" }).ai.standin).toBe(true);
  });
});

describe("negative, AI", () => {
  it("refuses to start with headers from the environment that the AI SDKs would add to every request", () => {
    expect(() => readConfig({ ANTHROPIC_CUSTOM_HEADERS: "X-Ours: 1" })).toThrow("ANTHROPIC_CUSTOM_HEADERS must not be set");
    expect(() => readConfig({ OPENAI_CUSTOM_HEADERS: "X-Ours: 1" })).toThrow("OPENAI_CUSTOM_HEADERS must not be set");
    // Empty is the same as unset, as for every other variable.
    expect(readConfig({ ANTHROPIC_CUSTOM_HEADERS: "", OPENAI_CUSTOM_HEADERS: "" }).ai.standin).toBe(false);
  });

  it("refuses the stand-in in production", () => {
    expect(() => readConfig({ ...prod, AI_STANDIN: "on" })).toThrow("AI_STANDIN is for tests");
  });

  it("refuses values that aren't what they name", () => {
    expect(() => readConfig({ AI_ANTHROPIC_KEY: "short" })).toThrow("AI_ANTHROPIC_KEY must be");
    expect(() => readConfig({ AI_KEY_KEY: "short" })).toThrow(/^AI_KEY_KEY must be 32 random bytes in base64/);
    for (const bad of ["ten", "-1", "1.234", "1e3", "12345678"]) expect(() => readConfig({ AI_WORKSPACE_MONTHLY_CAP: bad }), bad).toThrow("AI_WORKSPACE_MONTHLY_CAP must be a number of dollars");
    for (const name of ["AI_PERSON_DAILY_CAP", "AI_CHAT_ANSWER_CAP"]) expect(() => readConfig({ [name]: "lots" }), name).toThrow(`${name} must be a number of dollars`);
    expect(() => readConfig({ AI_MONTHLY_BUDGET: "lots" })).toThrow("AI_MONTHLY_BUDGET must be");
    for (const bad of ["0", "65536", "80;443", "a"]) expect(() => readConfig({ AI_ENDPOINT_PORTS: bad }), bad).toThrow("AI_ENDPOINT_PORTS must be");
    expect(() => readConfig({ AI_PRIVATE_ENDPOINTS: "yes" })).toThrow("AI_PRIVATE_ENDPOINTS must be on or off");
  });
});

describe("positive, AI on the invoice (M7 PR 3)", () => {
  it("reads the paid caps and the comp budget", () => {
    expect(readConfig({ AI_PAID_DEFAULT_CAP: "25", AI_PAID_MAX_CAP: "1000", AI_COMP_MONTHLY_BUDGET: "300.50" }).ai).toMatchObject({ paidDefaultMicros: 25_000_000, paidMaxMicros: 1_000_000_000, compBudgetMicros: 300_500_000 });
  });
});

describe("negative, AI on the invoice", () => {
  it("refuses caps that aren't dollars, and a default above the most", () => {
    for (const name of ["AI_PAID_DEFAULT_CAP", "AI_PAID_MAX_CAP", "AI_COMP_MONTHLY_BUDGET"]) expect(() => readConfig({ [name]: "-5" }), name).toThrow(`${name} must be a number of dollars`);
    expect(() => readConfig({ AI_PAID_DEFAULT_CAP: "600" })).toThrow("AI_PAID_DEFAULT_CAP can't be more than AI_PAID_MAX_CAP");
    expect(() => readConfig({ AI_PAID_MAX_CAP: "49.99" })).toThrow("AI_PAID_DEFAULT_CAP can't be more than AI_PAID_MAX_CAP");
  });
});

describe("edge cases, AI on the invoice", () => {
  it("allows a default equal to the most, nothing as either, and an empty budget as none", () => {
    expect(readConfig({ AI_PAID_DEFAULT_CAP: "500" }).ai.paidDefaultMicros).toBe(500_000_000);
    expect(readConfig({ AI_PAID_DEFAULT_CAP: "0", AI_PAID_MAX_CAP: "0" }).ai).toMatchObject({ paidDefaultMicros: 0, paidMaxMicros: 0 });
    expect(readConfig({ AI_COMP_MONTHLY_BUDGET: "" }).ai.compBudgetMicros).toBeNull();
    expect(readConfig({ AI_COMP_MONTHLY_BUDGET: "0" }).ai.compBudgetMicros).toBe(0);
  });
});

describe("edge cases, AI", () => {
  it("treats empty settings as unset, and a cap of nothing as nothing", () => {
    expect(readConfig({ AI_ANTHROPIC_KEY: "", AI_KEY_KEY: "", AI_MONTHLY_BUDGET: "", AI_ENDPOINT_PORTS: " ", AI_STANDIN: "" }).ai).toMatchObject({ managedKey: null, keyKey: null, budgetMicros: null, endpointPorts: [], standin: false });
    expect(readConfig({ AI_WORKSPACE_MONTHLY_CAP: "0" }).ai.workspaceCapMicros).toBe(0);
    expect(readConfig({ AI_WORKSPACE_MONTHLY_CAP: "0.01" }).ai.workspaceCapMicros).toBe(10_000);
    expect(readConfig({ AI_ENDPOINT_PORTS: "65535,1" }).ai.endpointPorts).toEqual([1, 65535]);
  });
});

describe("positive, backups (M7 PR 5)", () => {
  it("watches nothing without an alert address, and reads the address and the write-ahead log's limit", () => {
    expect(readConfig({}).backups).toEqual({ alertEmail: null, walLimitBytes: 8 * 1024 ** 3, restoreOnly: false });
    // The limit holds without an address too, for `admin backups`.
    expect(readConfig({ BACKUP_WAL_ALERT_GB: "3" }).backups).toEqual({ alertEmail: null, walLimitBytes: 3 * 1024 ** 3, restoreOnly: false });
    expect(readConfig({ BACKUP_ALERT_EMAIL: "ops@example.test" }).backups).toEqual({ alertEmail: "ops@example.test", walLimitBytes: 8 * 1024 ** 3, restoreOnly: false });
    expect(readConfig({ ...prod, BACKUP_ALERT_EMAIL: "ops@example.test", BACKUP_WAL_ALERT_GB: "2.5" }).backups.walLimitBytes).toBe(Math.round(2.5 * 1024 ** 3));
  });
});

describe("negative, backups", () => {
  it("refuses an address that isn't one, and a limit that isn't a positive number of gigabytes, even with nobody to tell", () => {
    expect(() => readConfig({ BACKUP_ALERT_EMAIL: "ops" })).toThrow("BACKUP_ALERT_EMAIL must be an email address");
    expect(() => readConfig({ BACKUP_ALERT_EMAIL: "ops@example.test", BACKUP_WAL_ALERT_GB: "0" })).toThrow("BACKUP_WAL_ALERT_GB must be");
    expect(() => readConfig({ BACKUP_WAL_ALERT_GB: "-1" })).toThrow("BACKUP_WAL_ALERT_GB must be");
    expect(() => readConfig({ BACKUP_WAL_ALERT_GB: "8GB" })).toThrow("BACKUP_WAL_ALERT_GB must be");
    // Read as the backup scripts read it (deploy/backup/backup-env.sh), so a typo can't turn a drill's guard off.
    for (const mode of ["off", "restore_only", "Restore-only", " on"]) expect(() => readConfig({ BACKUP_MODE: mode }), mode).toThrow("BACKUP_MODE must be on or restore-only");
  });
});

describe("edge cases, backups", () => {
  it("knows a restore not yet checked, or a drill, by BACKUP_MODE=restore-only (M7 PR 7); unset or empty is on", () => {
    expect(readConfig({ BACKUP_MODE: "restore-only" }).backups.restoreOnly).toBe(true);
    expect(readConfig({ BACKUP_MODE: "on" }).backups.restoreOnly).toBe(false);
    expect(readConfig({ BACKUP_MODE: "" }).backups.restoreOnly).toBe(false);
  });

  it("takes empty settings as unset, as Compose passes them, and the smallest and largest limits", () => {
    expect(readConfig({ BACKUP_ALERT_EMAIL: "", BACKUP_WAL_ALERT_GB: "" }).backups).toEqual({ alertEmail: null, walLimitBytes: 8 * 1024 ** 3, restoreOnly: false });
    expect(readConfig({ BACKUP_ALERT_EMAIL: "o@e.io", BACKUP_WAL_ALERT_GB: "0.001" }).backups.walLimitBytes).toBe(Math.round(0.001 * 1024 ** 3));
    expect(readConfig({ BACKUP_ALERT_EMAIL: "o@e.io", BACKUP_WAL_ALERT_GB: "9999" }).backups.walLimitBytes).toBe(9999 * 1024 ** 3);
    expect(() => readConfig({ BACKUP_WAL_ALERT_GB: "10000" })).toThrow("BACKUP_WAL_ALERT_GB must be");
  });
});

describe("positive, malware scanning (M7 PR 6c)", () => {
  it("reads clamd's address, in production and out, and is off in development without one", () => {
    expect(readConfig(prod).clamd).toEqual({ host: "clamav", port: 3310 });
    expect(readConfig({ CLAMD_ADDRESS: "127.0.0.1:33100" }).clamd).toEqual({ host: "127.0.0.1", port: 33100 });
    expect(readConfig({ CLAMD_ADDRESS: "[::1]:3310", MALWARE_SCAN: "on" }).clamd).toEqual({ host: "::1", port: 3310 });
    expect(readConfig({}).clamd).toBeNull();
  });

  it("runs production without scanning only when told so", () => {
    expect(readConfig({ ...prod, CLAMD_ADDRESS: undefined, MALWARE_SCAN: "off" }).clamd).toBeNull();
    expect(readConfig({ MALWARE_SCAN: "off" }).clamd).toBeNull();
    // Off wins over the address the compose files always give.
    expect(readConfig({ ...prod, CLAMD_ADDRESS: "clamav:3310", MALWARE_SCAN: "off" }).clamd).toBeNull();
  });
});

describe("negative, malware scanning (M7 PR 6c)", () => {
  it("refuses production without clamd, unless scanning is turned off", () => {
    expect(() => readConfig({ ...prod, CLAMD_ADDRESS: undefined })).toThrow("CLAMD_ADDRESS is required");
    expect(() => readConfig({ ...prod, CLAMD_ADDRESS: "" })).toThrow("CLAMD_ADDRESS is required");
    expect(() => readConfig({ MALWARE_SCAN: "on" })).toThrow("CLAMD_ADDRESS is required");
  });

  it("refuses an address that isn't host:port, and a scan setting that isn't on or off", () => {
    for (const bad of ["clamav", "clamav:", "clamav:0", "clamav:65536", "tcp://clamav:3310", "::1:3310", "clam av:3310"]) {
      expect(() => readConfig({ ...prod, CLAMD_ADDRESS: bad }), bad).toThrow("CLAMD_ADDRESS must be host:port");
    }
    for (const bad of ["yes", "true", "OFF", "0"]) expect(() => readConfig({ ...prod, MALWARE_SCAN: bad }), bad).toThrow("MALWARE_SCAN must be on or off");
  });

  it("doesn't take an empty address for scanning off: in production it refuses to start", () => {
    expect(() => readConfig({ ...prod, CLAMD_ADDRESS: "" })).toThrow("CLAMD_ADDRESS is required");
    expect(() => readConfig({ ...prod, CLAMD_ADDRESS: "", MALWARE_SCAN: "" })).toThrow("CLAMD_ADDRESS is required");
  });
});

describe("edge cases, malware scanning (M7 PR 6c)", () => {
  it("gives the server clamav's address from both compose files when CLAMD_ADDRESS is empty, not only when unset", () => {
    for (const file of ["deploy/coolify/docker-compose.yml", "deploy/staging/docker-compose.yml"]) {
      const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
      expect(text, file).toContain("CLAMD_ADDRESS: ${CLAMD_ADDRESS:-clamav:3310}");
      expect(text, file).not.toMatch(/\$\{[A-Z0-9_]+-[^}]/);
    }
  });

  it("takes the lowest and highest ports, and an empty MALWARE_SCAN as unset", () => {
    expect(readConfig({ ...prod, CLAMD_ADDRESS: "c:1" }).clamd).toEqual({ host: "c", port: 1 });
    expect(readConfig({ ...prod, CLAMD_ADDRESS: "c:65535" }).clamd).toEqual({ host: "c", port: 65535 });
    expect(readConfig({ ...prod, MALWARE_SCAN: "" }).clamd).toEqual({ host: "clamav", port: 3310 });
    expect(() => readConfig({ ...prod, CLAMD_ADDRESS: undefined, MALWARE_SCAN: "" })).toThrow("CLAMD_ADDRESS is required");
  });
});

describe("the limit on the log kept for sync (decision 0203)", () => {
  /** The most of the log each deployment's Postgres keeps for PowerSync, in GB, with this in its environment. */
  const limits = (value = "") =>
    ["deploy/coolify/docker-compose.yml", "deploy/staging/docker-compose.yml"].map((file) => {
      const command = /^    command: (\["postgres".*\])$/m.exec(readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8"))?.[1] ?? "[]";
      const args = JSON.parse(command.replace(/\$\{SYNC_LOG_LIMIT_GB:-([^}]*)\}/, (_, unset: string) => value || unset)) as string[];
      const setting = args.find((a, i) => args[i - 1] === "-c" && a.startsWith("max_slot_wal_keep_size="));
      return setting === undefined ? null : /^max_slot_wal_keep_size=([1-9]\d*)GB$/.exec(setting)?.[1] ?? setting;
    });

  describe("positive", () => {
    it("is set in both deployments, well above the size the operator is emailed at", () => {
      expect(limits()).toEqual(["16", "16"]);
      expect(Number(limits()[0])).toBeGreaterThanOrEqual(2 * DEFAULT_WAL_ALERT_GB);
    });
  });

  describe("negative", () => {
    it("takes a plain number of GB: a unit of its own would be given twice, which Postgres refuses", () => {
      expect(limits("32GB")).toEqual(["max_slot_wal_keep_size=32GBGB", "max_slot_wal_keep_size=32GBGB"]);
    });
  });

  describe("edge cases", () => {
    it("uses what the environment says, and the default where the variable is there but empty, as Coolify writes it", () => {
      expect(limits("32")).toEqual(["32", "32"]);
      expect(limits("")).toEqual(["16", "16"]);
    });
  });
});

describe("the email limit (decision 0139)", () => {
  describe("positive", () => {
    it("is a number a month or a day, holding notifications back unless told not to", () => {
      expect(readConfig({ MAIL_LIMIT: "100/month" }).mailLimit).toEqual({ count: 100, per: "month", resetsOn: null, hold: true });
      expect(readConfig({ MAIL_LIMIT: "3000/day", MAIL_HOLD_NOTIFICATIONS: "OFF" }).mailLimit).toEqual({ count: 3000, per: "day", resetsOn: null, hold: false });
    });

    it("starts a month on the provider's day when it's given", () => {
      for (const day of [1, 9, 10, 31]) expect(readConfig({ MAIL_LIMIT: "100/month", MAIL_LIMIT_RESETS_ON: String(day) }).mailLimit?.resetsOn).toBe(day);
    });

    it("tells its own address, or else the one told about backups", () => {
      expect(readConfig({ MAIL_ALERT_EMAIL: "me@example.test", BACKUP_ALERT_EMAIL: "ops@example.test" }).mailAlertEmail).toBe("me@example.test");
      expect(readConfig({ MAIL_ALERT_EMAIL: "", BACKUP_ALERT_EMAIL: "ops@example.test" }).mailAlertEmail).toBe("ops@example.test");
    });
  });

  describe("negative", () => {
    it("refuses anything else, naming the setting", () => {
      for (const bad of ["100", "100/week", "9/month", "0/day", "-10/day", "1e3/day", "100 / month", "010/day", "1000000000/month"]) expect(() => readConfig({ MAIL_LIMIT: bad }), bad).toThrow(/MAIL_LIMIT must be/);
      for (const bad of ["0", "32", "05", "1.5", "first"]) expect(() => readConfig({ MAIL_LIMIT: "100/month", MAIL_LIMIT_RESETS_ON: bad }), bad).toThrow(/MAIL_LIMIT_RESETS_ON must be a day/);
      expect(() => readConfig({ MAIL_LIMIT: "100/day", MAIL_LIMIT_RESETS_ON: "5" })).toThrow(/is for a limit a month/);
      expect(() => readConfig({ MAIL_HOLD_NOTIFICATIONS: "maybe" })).toThrow(/MAIL_HOLD_NOTIFICATIONS must be on or off/);
      expect(() => readConfig({ MAIL_ALERT_EMAIL: "me" })).toThrow("MAIL_ALERT_EMAIL must be an email address");
    });
  });

  describe("edge cases", () => {
    it("is no limit and nobody told when the settings are empty, as the compose files pass them", () => {
      expect(readConfig({ MAIL_LIMIT: "", MAIL_LIMIT_RESETS_ON: "", MAIL_HOLD_NOTIFICATIONS: "", MAIL_ALERT_EMAIL: "", BACKUP_ALERT_EMAIL: "" })).toMatchObject({ mailLimit: null, mailAlertEmail: null });
    });

    it("takes the smallest and the largest", () => {
      expect(readConfig({ MAIL_LIMIT: "10/day" }).mailLimit?.count).toBe(10);
      expect(readConfig({ MAIL_LIMIT: "999999999/month" }).mailLimit?.count).toBe(999_999_999);
    });
  });
});
