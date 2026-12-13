import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** What the deployed web server must do for the installed app (M1b PR 1; decision 0072), read from its own file. */
const caddyfile = readFileSync(new URL("../../../../deploy/staging/Caddyfile", import.meta.url), "utf8");
const block = (head: string): string => caddyfile.split(`\n\t${head} {\n`)[1]!.split("\n\t}\n")[0]!;

describe("positive", () => {
  it("answers a read-only link with the page that can't be installed", () => {
    expect(block("handle /s/*")).toContain("rewrite * /link.html");
    expect(block("handle /s/*")).toContain('Cache-Control "no-store"');
  });

  it("has browsers check the page, the worker, the manifest and the icons each time", () => {
    expect(block("handle")).toContain('header Cache-Control "no-cache"');
    expect(block("handle")).toContain("try_files {path} /index.html");
  });
});

describe("negative", () => {
  it("never answers a missing built file with the app's page", () => {
    expect(block("handle /assets/*")).toContain("file_server");
    expect(block("handle /assets/*")).not.toMatch(/try_files|rewrite|index\.html/);
  });
});

describe("edge cases", () => {
  it("tells no browser to keep a built file for good, since a 404 there would be kept too", () => {
    expect(caddyfile).not.toMatch(/immutable|max-age=(?!31536000"\n\t\tX-Content-Type)/);
  });
});
