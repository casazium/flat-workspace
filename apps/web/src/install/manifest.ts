import { icon } from "./icons.ts";
import { PRODUCT_NAME, VERSION_META } from "./names.ts";

/**
 * What makes the app installable (M1b PR 1; decision 0072): its web app manifest, its icons, and the tags that name them.
 * The build puts the tags in the workspace's page only. A read-only link's page is a copy without them, so a browser
 * never offers a visitor the app, and nobody installs a link.
 */
export const APP_NAME = PRODUCT_NAME;
const LIGHT = "#ffffff";
const DARK = "#14181d";

export const MANIFEST = {
  id: "/",
  name: APP_NAME,
  short_name: APP_NAME,
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: LIGHT,
  theme_color: LIGHT,
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

let made: Record<string, string | Uint8Array> | undefined;
/** Every file an installed app needs besides the build's own, by where it is served from. */
export function installFiles(): Record<string, string | Uint8Array> {
  return (made ??= {
    "manifest.webmanifest": JSON.stringify(MANIFEST),
    "icons/icon-192.png": icon(192),
    "icons/icon-512.png": icon(512),
    "icons/maskable-512.png": icon(512, true),
    "icons/apple-180.png": icon(180, true),
  });
}

const TAGS = `    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="icon" type="image/png" href="/icons/icon-192.png" />
    <link rel="apple-touch-icon" href="/icons/apple-180.png" />
    <meta name="apple-mobile-web-app-title" content="${APP_NAME}" />
    <meta name="theme-color" content="${LIGHT}" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="${DARK}" media="(prefers-color-scheme: dark)" />
`;

/** The workspace's page: the built one with the tags above and its version. */
export function installable(html: string, version: string): string {
  const end = html.lastIndexOf("</head>");
  if (end === -1) throw new Error("precache: the page has no </head>");
  const at = html.lastIndexOf("\n", end) + 1;
  return `${html.slice(0, at)}${TAGS}    <meta name="${VERSION_META}" content="${version}" />\n${html.slice(at)}`;
}
