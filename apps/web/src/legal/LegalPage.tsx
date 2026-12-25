import { Markdown } from "./markdown.tsx";
import privacy from "./privacy.md?raw";
import terms from "./terms.md?raw";

/**
 * The public beta terms at /terms and privacy notice at /privacy (decision 0107). Their text is the Markdown beside
 * this file, so changing a word changes only that file; changing the terms also needs a new TERMS_VERSION, which asks
 * everyone to accept them again.
 */

export const TERMS_PATH = "/terms";
export const PRIVACY_PATH = "/privacy";
/** The licenses of the work by others in the app, written by the build (src/notices; decision 0156). */
export const LICENSES_PATH = "/licenses.txt";
export const LEGAL_TEXT = { [TERMS_PATH]: terms, [PRIVACY_PATH]: privacy } as const;
export type LegalPath = keyof typeof LEGAL_TEXT;

export const isLegalPath = (path: string): path is LegalPath => path === TERMS_PATH || path === PRIVACY_PATH;

export function LegalPage({ path }: { path: LegalPath }) {
  return (
    <main className="page legal">
      <Markdown source={LEGAL_TEXT[path]} />
      <LegalLinks />
    </main>
  );
}

/** The links under sign-in, joining and the legal pages themselves. */
export function LegalLinks() {
  return (
    <p className="hint legal-links">
      <a href={TERMS_PATH}>Beta terms</a> · <a href={PRIVACY_PATH}>Privacy notice</a> · <a href={LICENSES_PATH}>Open-source licenses</a>
    </p>
  );
}
