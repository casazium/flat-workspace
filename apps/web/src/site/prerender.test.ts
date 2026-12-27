import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHECK_CSP, CHECK_SW_CSP } from "../check/csp.ts";
import { PAGES, type SitePage } from "./pages.tsx";
import { documentOf, prerender, robots, sitemap } from "./prerender.tsx";

const APP = "https://app.example.com";
const repo = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
const built = (url: string | undefined, path: string) => (prerender(url).transformIndexHtml as { handler: (html: string, ctx: { path: string }) => string }).handler("ignored", { path });
const home = PAGES[0]!;
const missing = PAGES.find((p) => p.path === null)!;
const caddy = repo("deploy/site/Caddyfile");

describe("positive", () => {
  it("writes each page whole into its file: its words, title, address and what it says to a search engine", () => {
    for (const page of PAGES) {
      const html = built(APP, `/${page.file}`);
      expect(html).toBe(documentOf(page, APP));
      expect(html).toContain(`<div id="root" data-page="${page.path ?? ""}" data-app="${APP}">`);
      expect(html).toMatch(/<h1>[^<]{4,}/);
      expect(html.match(/<title>/g)).toHaveLength(1);
      if (page.path !== null) expect(html).toContain(`<link rel="canonical" href="https://decklepad.com${page.path}" />`);
    }
  });

  it("opens production's app unless a build says another, or none", () => {
    expect(built(undefined, "/index.html")).toContain('href="https://app.decklepad.com/"');
    expect(built(APP, "/index.html")).toContain(`href="${APP}/"`);
    expect(built("none", "/index.html")).toContain('data-app="none"');
    expect(built("none", "/index.html")).not.toContain("Sign in");
  });

  it("gives search engines every page and the import check", () => {
    expect([...sitemap().matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1])).toEqual(["/", "/pricing", "/security", "/help", "/from-obsidian", "/terms", "/privacy", "/check/"].map((p) => `https://decklepad.com${p}`));
    expect(robots()).toContain("Sitemap: https://decklepad.com/sitemap.xml");
    const files: string[] = [];
    (prerender(APP).generateBundle as unknown as (this: { emitFile: (f: { fileName: string }) => void }) => void).call({ emitFile: (f) => void files.push(f.fileName) });
    expect(files).toEqual(["sitemap.xml", "robots.txt"]);
  });

  it("is served with the policy the import check's page has, and the check's worker with its own", () => {
    expect([...caddy.matchAll(/Content-Security-Policy "([^"]+)"/g)].map((m) => m[1])).toEqual([CHECK_CSP, CHECK_SW_CSP]);
  });
});

describe("negative", () => {
  it("fails the build on a wrong address, or a file no page is written to", () => {
    expect(() => prerender("https://app.example.com/pricing")).toThrow("VITE_APP_URL");
    expect(() => built(APP, "/other.html")).toThrow("no page of the site is written to /other.html");
  });

  it("gives the page for an address that isn't there no address, and asks that it not be found", () => {
    const html = documentOf(missing, APP);
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(html).not.toMatch(/canonical|og:url/);
    expect(documentOf(home, APP)).not.toContain("noindex");
  });

  it("sends no script with a page that's only read", () => {
    expect(PAGES.filter((p) => documentOf(p, APP).includes("<script")).map((p) => p.path)).toEqual(["/", "/pricing"]);
  });

  it("speaks for its own name alone when it says HTTPS only", () => {
    expect(caddy).toContain('Strict-Transport-Security "max-age=31536000"\n');
    expect(caddy.replace(/#.*/g, "")).not.toMatch(/includeSubDomains|preload/);
  });
});

describe("edge cases", () => {
  it("escapes what a title or description could break out of", () => {
    const odd: SitePage = { ...home, title: 'A "b" <c> & d', description: '"><script>x</script>' };
    const html = documentOf(odd, null);
    expect(html).toContain("<title>A &quot;b&quot; &lt;c> &amp; d</title>");
    expect(html).toContain('content="&quot;>&lt;script>x&lt;/script>"');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it("the server gives each page of text one address: the list in its settings is the site's", () => {
    const named = /\^\/\(([a-z|-]+)\)/.exec(caddy)![1]!.split("|");
    expect(named).toEqual(PAGES.flatMap((p) => (p.path === null || p.path === "/" ? [] : [p.path.slice(1)])));
  });

  it("the app sends on only the addresses the site has, and only once it's told where the site is", () => {
    const app = repo("deploy/staging/Caddyfile");
    const moved = app.split("@moved {")[1]!.split("\n\t}")[0]!;
    expect(moved).toContain('expression `"{$PUBLIC_SITE_URL}".matches("^https://[^/ ]+$")`');
    expect(moved.match(/path (.*)/)![1]!.split(" ")).toEqual(["/pricing", "/check", "/check/"]);
    for (const file of ["deploy/staging/docker-compose.yml", "deploy/coolify/docker-compose.yml"]) expect(repo(file)).toContain("PUBLIC_SITE_URL: ${PUBLIC_SITE_URL:-}");
  });
});
