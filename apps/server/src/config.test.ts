import { DEV_SECRET } from "@workspace/tokens";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, DEFAULT_PUBLIC_URL, readConfig } from "./config.ts";

const SECRET = "s".repeat(40);
const prod = { NODE_ENV: "production", DATABASE_URL: "postgres://x@y/z", TOKEN_SECRET: SECRET, PUBLIC_URL: "https://staging.example.test" };

describe("positive", () => {
  it("uses development defaults outside production", () => {
    expect(readConfig({})).toEqual({
      databaseUrl: undefined,
      host: "127.0.0.1",
      port: DEFAULT_PORT,
      tokenSecret: DEV_SECRET,
      production: false,
      migrate: true,
      publicUrl: DEFAULT_PUBLIC_URL,
    });
  });

  it("reads every setting in production", () => {
    const config = readConfig({ ...prod, SERVER_PORT: "8080", SERVER_HOST: "0.0.0.0", SERVER_MIGRATE: "false" });
    expect(config).toMatchObject({ port: 8080, host: "0.0.0.0", tokenSecret: SECRET, production: true, migrate: false, publicUrl: "https://staging.example.test" });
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

  it("refuses bad ports and public URLs, and plain http in production", () => {
    for (const port of ["0", "65536", "80a", "", "-1"]) expect(() => readConfig({ SERVER_PORT: port })).toThrow("SERVER_PORT");
    expect(() => readConfig({ PUBLIC_URL: "not a url" })).toThrow("must be a URL");
    expect(() => readConfig({ PUBLIC_URL: "ftp://example.test" })).toThrow("http or https");
    expect(() => readConfig({ ...prod, PUBLIC_URL: "http://staging.example.test" })).toThrow("https in production");
  });
});

describe("edge cases", () => {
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
