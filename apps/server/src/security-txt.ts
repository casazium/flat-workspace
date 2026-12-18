// security.txt (RFC 9116; decision 0101): where to report a security problem, at /.well-known/security.txt. Built from
// SECURITY_CONTACT, so each deployment names its own contact, and its Expires stays within a year as the RFC asks
// without a file that goes stale. Without SECURITY_CONTACT there is none (404), never the app's page in its place.
import type { FastifyInstance } from "fastify";

export const SECURITY_TXT_PATH = "/.well-known/security.txt";
/** How far ahead Expires is: half a year, so the file is always current and never claims more than a year. */
export const SECURITY_TXT_DAYS = 180;
const DAY_MS = 86_400_000;

/**
 * SECURITY_CONTACT as RFC 9116's Contact: an email address becomes a mailto: URI (written with mailto: or without), an
 * https URL is kept as it is.
 * Anything else is refused, so a mistake stops the server rather than publishing a contact nobody reads.
 */
export function readSecurityContact(value: string | undefined): string | null {
  const text = value?.trim() || null;
  if (text === null) return null;
  const refused = () => new RangeError(`SECURITY_CONTACT must be an email address or an https URL, not ${JSON.stringify(text)}`);
  // An address: a plain local part (nothing a URI would read, such as ? # % /), and its domain as the URL standard writes
  // it, so a Unicode one comes out in punycode and the mailto: URI stays valid.
  const email = /^(?:mailto:)?([A-Za-z0-9!$&'*+=^_`{|}~-]+(?:\.[A-Za-z0-9!$&'*+=^_`{|}~-]+)*)@([^\s@<>"/?#%:\\]{1,190}\.[^\s@<>"/?#%:\\.]{2,63})$/i.exec(text);
  if (email !== null && email[1]!.length <= 64) {
    let domain: string;
    try {
      domain = new URL(`https://${email[2]}`).hostname;
    } catch {
      throw refused();
    }
    return `mailto:${email[1]}@${domain}`;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw refused();
  }
  // Never a user name or password in a published address.
  if (url.protocol !== "https:" || /\s/.test(text) || url.username !== "" || url.password !== "") throw refused();
  return url.href;
}

/** The file's text, for `contact` (from readSecurityContact) on a server at `publicUrl`, as of `now`. */
export function securityTxt(contact: string, publicUrl: string, now: number): string {
  // From the start of today, so the text is the same all day and caches don't hold a dozen versions of it.
  const expires = new Date(Math.floor(now / DAY_MS) * DAY_MS + SECURITY_TXT_DAYS * DAY_MS).toISOString().replace(".000Z", "Z");
  return [`Contact: ${contact}`, `Expires: ${expires}`, "Preferred-Languages: en", `Canonical: ${publicUrl}${SECURITY_TXT_PATH}`, ""].join("\n");
}

export function registerSecurityTxt(app: FastifyInstance, deps: { contact: string | null; publicUrl: string; now?: () => number }): void {
  const { contact, publicUrl, now = Date.now } = deps;
  app.get(SECURITY_TXT_PATH, async (_request, reply) => {
    if (contact === null) return reply.status(404).type("text/plain; charset=utf-8").send("Not found\n");
    return reply.headers({ "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=86400" }).send(securityTxt(contact, publicUrl, now()));
  });
}
