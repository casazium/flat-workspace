import { DEV_SECRET } from "@workspace/tokens";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, readConfig } from "./config.ts";

const real = "r".repeat(48);
const production = { NODE_ENV: "production", DATABASE_URL: "postgres://u@db/app", TOKEN_SECRET: real };

describe("positive", () => {
  it("runs in development with defaults: the development secret, the default port and migrations on", () => {
    expect(readConfig({})).toEqual({ databaseUrl: undefined, host: "127.0.0.1", port: DEFAULT_PORT, tokenSecret: DEV_SECRET, production: false, migrate: true, historyDays: 30 });
  });

  it("reads every setting in production", () => {
    expect(readConfig({ ...production, SYNC_HOST: "0.0.0.0", SYNC_PORT: "8080", SYNC_MIGRATE: "false", HISTORY_DAYS: "90" })).toEqual({ databaseUrl: production.DATABASE_URL, host: "0.0.0.0", port: 8080, tokenSecret: real, production: true, migrate: false, historyDays: 90 });
  });
});

describe("negative", () => {
  it("refuses to start in production without a database, without a secret, or with the development secret", () => {
    expect(() => readConfig({ ...production, DATABASE_URL: undefined })).toThrow("DATABASE_URL is required");
    expect(() => readConfig({ ...production, TOKEN_SECRET: undefined })).toThrow("secret is required");
    expect(() => readConfig({ ...production, TOKEN_SECRET: DEV_SECRET })).toThrow("production");
  });

  it("refuses a short secret anywhere, and a port that isn't a port", () => {
    expect(() => readConfig({ TOKEN_SECRET: "short" })).toThrow("at least 32");
    for (const port of ["", "0", "65536", "80a", "-1", " 80"]) expect(() => readConfig({ SYNC_PORT: port }), port).toThrow("SYNC_PORT");
  });
});

describe("edge cases", () => {
  it("takes 1 to 3650 days of history, 30 when left blank, and refuses anything else", () => {
    expect(readConfig({ HISTORY_DAYS: "1" }).historyDays).toBe(1);
    expect(readConfig({ HISTORY_DAYS: "3650" }).historyDays).toBe(3650);
    expect(readConfig({ HISTORY_DAYS: "" }).historyDays).toBe(30);
    for (const days of ["0", "3651", "-1", "1.5", "30d", " 30"]) expect(() => readConfig({ HISTORY_DAYS: days }), days).toThrow("HISTORY_DAYS");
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
