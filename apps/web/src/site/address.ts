/** Where the app is, for a build that doesn't say (docs/design/production-and-site.md, "Addresses"). */
export const APP_URL = "https://app.decklepad.com";
/** Where the public site is: what its pages give search engines as their address. */
export const SITE_URL = "https://decklepad.com";
/** VITE_APP_URL for a site put up before the app is open to anyone: the site offers no "Sign in". */
export const NO_APP = "none";

/**
 * VITE_APP_URL as an origin, production's when it's unset or blank, or null for "none". Anything else fails the build:
 * every link to the app would be wrong.
 */
export function appOrigin(given: string | undefined): string | null {
  const text = (given ?? "").trim();
  if (text === "") return APP_URL;
  if (text === NO_APP) return null;
  const url = URL.canParse(text) ? new URL(text) : null;
  const local = url?.protocol === "http:" && url.hostname === "localhost";
  if (url === null || !(url.protocol === "https:" || local) || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error('VITE_APP_URL must be the app\'s address alone, such as https://app.example.com, or "none"');
  }
  return url.origin;
}
