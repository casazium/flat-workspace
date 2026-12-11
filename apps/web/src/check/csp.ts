import type { Plugin } from "vite";

/**
 * The import check's Content-Security-Policy (docs/design/import-check.md, section 6). `connect-src 'none'` is the
 * point: no script on the page, or in the importer's worker, can make a request of any kind, so a check can't send a
 * file anywhere. Scripts, styles and the worker load from our own origin only. Caddy sends these as headers
 * (deploy/staging/Caddyfile; a test keeps the two the same), and the built page carries the page's policy as a <meta>
 * too, so it holds even behind a server that sends none.
 */
const DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'none'",
  "worker-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
];
/** A <meta> policy can't set frame-ancestors, so the header adds it. */
export const CHECK_META_CSP = DIRECTIVES.join("; ");
export const CHECK_CSP = `${CHECK_META_CSP}; frame-ancestors 'none'`;
/**
 * The page's service worker fetches the page's own files to keep them, so it alone may connect to our origin. It runs
 * none of the check, and a worker's policy comes from its own response, not the page's.
 */
export const CHECK_SW_CSP = CHECK_CSP.replace("connect-src 'none'", "connect-src 'self'");

export const headerFor = (path: string): string => (path.split("?")[0] === "/check/sw.js" ? CHECK_SW_CSP : CHECK_CSP);

/**
 * Puts the policy in the built page, and sends it from `vite preview` as Caddy does. Two plugins, because Vite skips a
 * build-only plugin in preview. Neither acts in development: Vite's dev server injects inline scripts the policy
 * would block.
 */
export function checkPolicy(): Plugin[] {
  return [
    {
      name: "import-check:csp-meta",
      apply: "build",
      transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CHECK_META_CSP }, injectTo: "head-prepend" }],
    },
    {
      name: "import-check:csp-header",
      configurePreviewServer(server) {
        server.middlewares.use((request, response, next) => {
          response.setHeader("Content-Security-Policy", headerFor(request.url ?? "/"));
          next();
        });
      },
    },
  ];
}
