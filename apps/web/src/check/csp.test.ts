import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHECK_CSP, CHECK_META_CSP, CHECK_SW_CSP, checkPolicy, headerFor } from "./csp.ts";

const directives = (policy: string) => new Map(policy.split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1).join(" ")]));
const caddyfile = readFileSync(new URL("../../../../deploy/staging/Caddyfile", import.meta.url), "utf8");
/** The policy Caddy sends inside a `handle <path> {` block. */
const caddyPolicy = (path: string) => caddyfile.split(`handle ${path} {`)[1]?.split("\n\t}")[0]?.match(/Content-Security-Policy "([^"]+)"/)?.[1];

type Middleware = (req: { url?: string }, res: { setHeader(name: string, value: string): void }, next: () => void) => void;
function preview(): Middleware {
  let used: Middleware | undefined;
  (checkPolicy()[1]!.configurePreviewServer as (server: unknown) => void)({ middlewares: { use: (fn: Middleware) => (used = fn) } });
  return used!;
}

describe("positive", () => {
  it("blocks every request a page script can make, and loads scripts, styles and workers from our origin only", () => {
    const page = directives(CHECK_CSP);
    expect(page.get("connect-src")).toBe("'none'");
    expect(page.get("form-action")).toBe("'none'");
    expect(page.get("frame-ancestors")).toBe("'none'");
    for (const d of ["default-src", "script-src", "style-src", "img-src", "worker-src"]) expect(page.get(d), d).toBe("'self'");
  });

  it("isn't overridden by the site-wide headers: the site's header block deletes nothing", () => {
    // A Caddy header block that deletes a header is deferred to when the response is written, so it would put the
    // site's policy back over the page's. Deletions go in a header line of their own.
    const site = caddyfile.split("\theader {")[1]!.split("\n\t}")[0]!;
    expect(site).toContain("Content-Security-Policy");
    expect(site.split("\n").filter((line) => /^\s*-/.test(line))).toEqual([]);
    expect(caddyfile).toContain("\theader -Server\n");
  });

  it("is what Caddy sends for the page and for its service worker", () => {
    expect(caddyPolicy("/check/*")).toBe(CHECK_CSP);
    expect(caddyPolicy("/check/sw.js")).toBe(CHECK_SW_CSP);
    expect(caddyfile).toContain("redir /check /check/ 308");
  });

  it("puts the page's policy in the built page, and sends the headers from vite preview", () => {
    const [meta, header] = checkPolicy();
    expect(meta!.apply).toBe("build");
    // Vite leaves a build-only plugin out of preview, so the header plugin must apply there.
    expect(header!.apply).toBeUndefined();
    expect(header!.transformIndexHtml).toBeUndefined();
    expect((meta!.transformIndexHtml as () => unknown)()).toEqual([{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CHECK_META_CSP }, injectTo: "head-prepend" }]);
    const sent: [string, string][] = [];
    let passed = 0;
    for (const url of ["/check/", "/check/sw.js", "/check/assets/main.js"]) preview()({ url }, { setHeader: (n, v) => void sent.push([n, v]) }, () => void passed++);
    expect(sent).toEqual([["Content-Security-Policy", CHECK_CSP], ["Content-Security-Policy", CHECK_SW_CSP], ["Content-Security-Policy", CHECK_CSP]]);
    expect(passed).toBe(3);
  });
});

describe("negative", () => {
  it("allows no inline or evaluated script, no other origin, and no plugins", () => {
    for (const policy of [CHECK_CSP, CHECK_SW_CSP, CHECK_META_CSP]) {
      expect(policy).not.toMatch(/unsafe|https?:|\*|data:|blob:/);
      expect(directives(policy).get("object-src")).toBe("'none'");
      expect(directives(policy).get("base-uri")).toBe("'none'");
    }
  });

  it("lets only the service worker connect, and only to our origin", () => {
    const page = directives(CHECK_CSP);
    const sw = directives(CHECK_SW_CSP);
    expect(sw.get("connect-src")).toBe("'self'");
    sw.delete("connect-src");
    page.delete("connect-src");
    expect(sw).toEqual(page);
    expect(headerFor("/check/sw.js.map")).toBe(CHECK_CSP);
    expect(headerFor("/other/check/sw.js")).toBe(CHECK_CSP);
  });
});

describe("edge cases", () => {
  it("leaves frame-ancestors out of the <meta> policy, where browsers ignore it, and keeps everything else", () => {
    expect(CHECK_META_CSP).not.toContain("frame-ancestors");
    expect(CHECK_CSP).toBe(`${CHECK_META_CSP}; frame-ancestors 'none'`);
  });

  it("matches the worker's path with a query string, and treats a missing URL as the page", () => {
    expect(headerFor("/check/sw.js?v=2")).toBe(CHECK_SW_CSP);
    const sent: string[] = [];
    preview()({}, { setHeader: (_n, v) => void sent.push(v) }, () => {});
    expect(sent).toEqual([CHECK_CSP]);
  });
});
