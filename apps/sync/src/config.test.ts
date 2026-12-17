import { DEV_SECRET } from "@workspace/tokens";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, readConfig } from "./config.ts";

const real = "r".repeat(48);
const production = { NODE_ENV: "production", DATABASE_URL: "postgres://u@db/app", TOKEN_SECRET: real };

describe("positive", () => {
  it("runs in development with defaults: the development secret, the default port and migrations on", () => {
    expect(readConfig({})).toEqual({ databaseUrl: undefined, host: "127.0.0.1", port: DEFAULT_PORT, tokenSecret: DEV_SECRET, production: false, migrate: true });
  });

  it("reads every setting in production", () => {
    expect(readConfig({ ...production, SYNC_HOST: "0.0.0.0", SYNC_PORT: "8080", SYNC_MIGRATE: "false" })).toEqual({ databaseUrl: production.DATABASE_URL, host: "0.0.0.0", port: 8080, tokenSecret: real, production: true, migrate: false });
  });
});

describe("negative", () => {
  it("refuses to start in production without a database, without a secret, or with the development secret", () => {
    expect(() => readConfig({ ...production, DATABASE_URL: undefined })).toThrow("DATABASE_URL is required");
    expect(() => readConfig({ ...production, TOKEN_SECRET: undefined })).toThrow("secret is required");
    expect(() => readConfig({ ...production, TOKEN_SECRET: DEV_SECRET })).toThrow("production");
  });

  it("refuses to start in production when given PowerSync's secret, which is apps/server's and PowerSync's alone (M7 PR 6f)", () => {
    expect(() => readConfig({ ...production, POWERSYNC_TOKEN_SECRET: "p".repeat(40) })).toThrow("must not be given to the sync service");
    expect(readConfig({ POWERSYNC_TOKEN_SECRET: "p".repeat(40) }).production).toBe(false);
  });

  it("refuses a short secret anywhere, and a port that isn't a port", () => {
    expect(() => readConfig({ TOKEN_SECRET: "short" })).toThrow("at least 32");
    for (const port of ["", "0", "65536", "80a", "-1", " 80"]) expect(() => readConfig({ SYNC_PORT: port }), port).toThrow("SYNC_PORT");
  });
});

describe("edge cases", () => {
  it("ignores HISTORY_DAYS, whatever it says, since each workspace's plan decides its history now (M7 PR 1)", () => {
    for (const days of ["1", "30", "3650", "", "0", "30d"]) expect(readConfig({ HISTORY_DAYS: days }), days).toEqual(readConfig({}));
  });

  it("accepts the lowest and highest ports", () => {
    expect(readConfig({ SYNC_PORT: "1" }).port).toBe(1);
    expect(readConfig({ SYNC_PORT: "65535" }).port).toBe(65535);
  });

  it("treats only NODE_ENV=production as production, and only SYNC_MIGRATE=false as turning migrations off", () => {
    expect(readConfig({ NODE_ENV: "Production" }).production).toBe(false);
    expect(readConfig({ SYNC_MIGRATE: "0" }).migrate).toBe(true);
  });
});
