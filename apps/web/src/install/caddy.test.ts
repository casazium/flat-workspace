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
  it("neither holds back nor compresses AI's streamed answers (M6)", () => {
    expect(block("handle /api/ai/inline")).toContain("flush_interval -1");
    expect(block("handle /api/ai/inline")).toContain("header_up X-Real-IP {client_ip}");
    expect(caddyfile).toContain("@compressible not path /api/ai/inline /mcp\n\tencode @compressible zstd gzip");
    expect(caddyfile).not.toMatch(/^\tencode zstd/m);
    // Caddy picks the first handle that matches, in the order written, so the stream's must come before /api/*'s.
    expect(caddyfile.indexOf("handle /api/ai/inline {")).toBeLessThan(caddyfile.indexOf("handle /api/* {"));
  });

  it("passes the MCP server's replies on as written, uncompressed, and only /mcp itself (M6 PR 3b)", () => {
    expect(block("handle /mcp")).toContain("reverse_proxy server:4323");
    expect(block("handle /mcp")).toContain("flush_interval -1");
    expect(block("handle /mcp")).toContain("header_up X-Real-IP {client_ip}");
    expect(caddyfile).not.toMatch(/handle \/mcp\*|handle \/mcp\/\*/);
  });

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
