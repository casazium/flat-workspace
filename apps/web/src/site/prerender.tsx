import { renderToString } from "react-dom/server";
import type { Plugin } from "vite";
import { appOrigin, NO_APP, SITE_URL } from "./address.ts";
import { isInteractive } from "./interactive.ts";
import { PAGES, type SitePage } from "./pages.tsx";

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** A page's whole HTML, its words written in, so it reads before its script runs, or without one. */
export function documentOf(page: SitePage, appUrl: string | null): string {
  const { path, title, description, Body } = page;
  const address = path === null ? null : SITE_URL + path;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escape(title)}</title>`,
    `<meta name="description" content="${escape(description)}" />`,
    // A page that isn't there has no address to give, and isn't one to find.
    ...(address === null
      ? ['<meta name="robots" content="noindex" />']
      : [`<link rel="canonical" href="${address}" />`, `<meta property="og:title" content="${escape(title)}" />`, `<meta property="og:description" content="${escape(description)}" />`, '<meta property="og:type" content="website" />', `<meta property="og:url" content="${address}" />`]),
    '<meta name="theme-color" content="#ffd23f" />',
    '<meta name="referrer" content="no-referrer" />',
    '<link rel="preload" href="/fonts/figtree/figtree.woff2" as="font" type="font/woff2" crossorigin />',
    '<link rel="stylesheet" href="../src/site/site.css" />',
    "</head>",
    "<body>",
    `<div id="root" data-page="${path ?? ""}" data-app="${appUrl ?? NO_APP}">${renderToString(<Body appUrl={appUrl} />)}</div>`,
    ...(isInteractive(path ?? undefined) ? ['<script type="module" src="./main.tsx"></script>'] : []),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** The addresses for search engines: every page, the import check, and none that isn't there. */
export const sitemap = (): string =>
  ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...[...PAGES.flatMap((p) => (p.path === null ? [] : [p.path])), "/check/"].map((path) => `<url><loc>${SITE_URL}${path}</loc></url>`), "</urlset>", ""].join("\n");

export const robots = (): string => `User-agent: *\nAllow: /\nSitemap: ${SITE_URL}/sitemap.xml\n`;

/**
 * Writes each page as it's built. The files in site/ only name the pages: what is in them is replaced. Development
 * does the same, so both take a page over the same way.
 */
export function prerender(appUrl: string | undefined): Plugin {
  const origin = appOrigin(appUrl);
  return {
    name: "site:prerender",
    transformIndexHtml: {
      order: "pre",
      handler: (_html, { path }) => {
        const page = PAGES.find((p) => `/${p.file}` === path);
        if (page === undefined) throw new Error(`no page of the site is written to ${path}`);
        return documentOf(page, origin);
      },
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source: sitemap() });
      this.emitFile({ type: "asset", fileName: "robots.txt", source: robots() });
    },
  };
}
