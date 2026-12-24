/** Where the app is, for a build that doesn't say (docs/design/production-and-site.md, "Addresses"). */
export const APP_URL = "https://app.decklepad.com";

/** VITE_APP_URL as an origin, or production's when it's unset or blank. Anything else fails the build: every link to the app would be wrong. */
export function appOrigin(given: string | undefined): string {
  const text = (given ?? "").trim();
  if (text === "") return APP_URL;
  const url = URL.canParse(text) ? new URL(text) : null;
  const local = url?.protocol === "http:" && url.hostname === "localhost";
  if (url === null || !(url.protocol === "https:" || local) || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("VITE_APP_URL must be the app's address alone, such as https://app.example.com");
  }
  return url.origin;
}
