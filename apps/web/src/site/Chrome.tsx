import type { ReactNode } from "react";

/** What every page of the public site has round it: who it is, where else to go, and how to ask for access (decision 0150). */

export const CONTACT = "support@decklepad.com";
/** Who makes Decklepad: the same business the beta terms name (src/legal/terms.md; decision 0091). */
const MAKER = "https://casazium.com/";
const REQUEST = `mailto:${CONTACT}?subject=Request%20access`;

/** The pages in the top bar. On a phone, which has no room for them there, the footer has them all. */
const TOP = [
  ["/#try", "Try it"],
  ["/pricing", "Pricing"],
  ["/security", "Security"],
  ["/help", "Help"],
] as const;
const FOOT = [
  ["/pricing", "Pricing"],
  ["/check/", "Import check"],
  ["/from-obsidian", "Moving from Obsidian"],
  ["/security", "Security"],
  ["/help", "Help"],
  ["/terms", "Terms"],
  ["/privacy", "Privacy"],
  // Of the work by others in the site, written by the build (src/notices; decision 0156).
  ["/licenses.txt", "Open-source licenses"],
] as const;

/** `appUrl` null: the app isn't open to sign in to yet, so the site doesn't offer it. */
export type SiteProps = { appUrl: string | null };

/** `path`: the page being shown, marked in the lists of pages. */
export function Chrome({ appUrl, path, children }: SiteProps & { path: string; children: ReactNode }) {
  const link = ([href, name]: readonly [string, string]) => (
    <a key={href} href={href} aria-current={href === path ? "page" : undefined}>
      {name}
    </a>
  );
  return (
    <>
      <a className="skip" href="#main">Skip to the page</a>
      <header className="top-band">
        <div className="wrap top">
          <a className="brand" href="/">
            Decklepad <span className="by">by Casazium</span>
          </a>
          <nav aria-label="Main">{TOP.map(link)}</nav>
          <div className="top-end">
            {appUrl === null ? null : <a href={`${appUrl}/`}>Sign in</a>}
            <a className="button dark" href={REQUEST}>Request access</a>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1}>
        {children}
      </main>

      <footer className="ink">
        <div className="wrap band">
          <div className="split">
            <div>
              <h2>Bring one project and see how it feels</h2>
              <p>We’re in beta, inviting teams a few at a time and helping each one move in.</p>
            </div>
            <div className="ask">
              <a className="button yellow-button" href={REQUEST}>Request access</a>
              <p>or write to {CONTACT}</p>
            </div>
          </div>
          <div className="foot">
            <p className="maker">
              Decklepad is made by <a href={MAKER}>Casazium</a>, a one-person software company in New Hampshire, USA.
            </p>
            {FOOT.map(link)}
          </div>
        </div>
      </footer>
    </>
  );
}
