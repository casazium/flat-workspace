import { renderToString } from "react-dom/server";
import type { Plugin } from "vite";
import { appOrigin } from "./address.ts";
import { HomePage } from "./HomePage.tsx";

const EMPTY_ROOT = '<div id="root"></div>';

/** The page's HTML with the page written into it, and the app's address for the script that takes it over. */
export function withPage(html: string, appUrl: string): string {
  if (!html.includes(EMPTY_ROOT)) throw new Error("no empty #root element to write the page into");
  // A function, so a "$" in the page's words (its prices) isn't read as a replacement pattern.
  return html.replace(EMPTY_ROOT, () => `<div id="root" data-app="${appUrl}">${renderToString(<HomePage appUrl={appUrl} />)}</div>`);
}

/**
 * Writes the home page into the HTML as it's built, so it reads before its script runs, or without it, and search
 * engines see its words. Development does the same, so both take the page over the same way.
 */
export function prerender(appUrl: string | undefined): Plugin {
  const origin = appOrigin(appUrl);
  return { name: "site:prerender", transformIndexHtml: { order: "pre", handler: (html) => withPage(html, origin) } };
}
