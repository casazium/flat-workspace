import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { linkPage } from "../offline/precache.ts";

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

describe("positive, which copy of the app it is (decision 0137)", () => {
  const read = {
    staging: readFileSync(new URL("../../../../deploy/staging/docker-compose.yml", import.meta.url), "utf8"),
    coolify: readFileSync(new URL("../../../../deploy/coolify/docker-compose.yml", import.meta.url), "utf8"),
    docker: readFileSync(new URL("../../../../deploy/staging/Dockerfile", import.meta.url), "utf8"),
    example: readFileSync(new URL("../../../../deploy/staging/.env.example", import.meta.url), "utf8"),
  };

  it("is a build setting of both deployments, empty unless set, and given to the build before it runs", () => {
    for (const file of ["staging", "coolify"] as const) expect(read[file], file).toContain('VITE_ENVIRONMENT_NOTICE: "${ENVIRONMENT_NOTICE:-}"');
    const arg = read.docker.indexOf('ARG VITE_ENVIRONMENT_NOTICE=""');
    expect(arg).toBeGreaterThan(read.docker.indexOf("FROM deps AS web"));
    expect(arg).toBeLessThan(read.docker.indexOf("RUN pnpm --filter @workspace/web build"));
    expect(read.example).toMatch(/^ENVIRONMENT_NOTICE=$/m);
  });
});

describe("positive, the site's own headers (M7 PR 6)", () => {
  const site = caddyfile.split("\n\theader {\n")[1]!.split("\n\t}\n")[0]!;
  const policy = (text: string) => /Content-Security-Policy"? (?:content=)?"([^"]+)"/.exec(text)?.[1] ?? "";

  it("sends HSTS for a year, subdomains included, no sniffing, no framing, no referrer and the permissions it never needs", () => {
    expect(site).toContain('Strict-Transport-Security "max-age=31536000; includeSubDomains"');
    expect(site).toContain('X-Content-Type-Options "nosniff"');
    expect(site).toContain('X-Frame-Options "DENY"');
    expect(site).toContain('Referrer-Policy "no-referrer"');
    for (const feature of ["camera", "microphone", "geolocation", "payment", "usb"]) expect(site).toMatch(new RegExp(`Permissions-Policy "[^"]*\\b${feature}=\\(\\)`));
  });

  it("keeps the app out of search engines, with a read-only link's own stricter word left in place (decision 0137)", () => {
    expect(site).toContain('X-Robots-Tag "noindex"');
    expect(block("handle /s/*")).toContain('X-Robots-Tag "noindex, nofollow, noarchive"');
    expect(caddyfile.match(/X-Robots-Tag/g)).toHaveLength(2);
    // Under /sync, so the page service's health check is passed on to it.
    expect(block("handle /sync*")).toContain("reverse_proxy sync:4322");
  });

  it("allows scripts only from itself, never eval, and sets each directive that has no fallback", () => {
    const csp = policy(site);
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(csp).not.toMatch(/'unsafe-eval'|script-src[^;]*'unsafe-inline'/);
    for (const directive of ["frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'"]) expect(csp).toContain(directive);
  });

  it("gives the page's own <meta> policy the header's, less what a <meta> can't hold", () => {
    const meta = policy(readFileSync(new URL("../../index.html", import.meta.url), "utf8"));
    expect(meta).not.toBe("");
    expect(meta).toBe(policy(site).replace(" frame-ancestors 'none';", ""));
  });
});

describe("negative", () => {
  it("answers PowerSync's administration and sync-rules API with 404, before anything is passed on to it", () => {
    const matcher = /\n\t@powersyncAdmin path ([^\n]+)\n/.exec(caddyfile)?.[1]?.split(" ") ?? [];
    expect(matcher).toEqual(expect.arrayContaining(["/powersync/api/admin", "/powersync/api/admin/*", "/powersync/api/sync-rules", "/powersync/api/sync-rules/*"]));
    expect(block("handle @powersyncAdmin")).toBe("\t\trespond 404");
    // Caddy runs handle blocks before handle_path ones, whatever their order in the file; kept first anyway, as read.
    expect(caddyfile.indexOf("\n\thandle @powersyncAdmin {")).toBeGreaterThan(0);
    expect(caddyfile.indexOf("\n\thandle @powersyncAdmin {")).toBeLessThan(caddyfile.indexOf("\n\thandle_path /powersync/* {"));
  });

  it("trusts no forwarded address unless the deployment names its proxies", () => {
    expect(caddyfile).toContain("trusted_proxies static {$TRUSTED_PROXIES:127.0.0.1/32}");
    expect(caddyfile).toContain("trusted_proxies_strict");
  });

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
    expect(caddyfile).not.toMatch(/immutable|max-age=(?!31536000; includeSubDomains"\n\t\tX-Content-Type)/);
  });

  it("never asks to be preloaded into browsers' HSTS lists, which can't be undone in time if a name must go back to HTTP", () => {
    const hsts = /Strict-Transport-Security "([^"]*)"/.exec(caddyfile)?.[1];
    expect(hsts).toBe("max-age=31536000; includeSubDomains");
    expect(hsts).not.toMatch(/preload/i);
  });
});

describe("edge cases, a read-only link's page", () => {
  it("allows the images it is shown in both policies it gets, as a browser enforces both", () => {
    const images = (text: string) => /img-src ([^;]*);/.exec(text)![1]!;
    const served = images(block("handle /s/*"));
    expect(served.split(" ")).toContain("blob:");
    const app = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(images(linkPage(app))).toBe(served);
    // The app itself shows none from blob: URLs.
    expect(images(app)).not.toContain("blob:");
  });
});
