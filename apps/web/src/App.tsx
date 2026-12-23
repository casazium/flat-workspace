import type { ReactNode } from "react";
import { LinkPage, type LinkServices } from "./links/LinkPage.tsx";
import { LINK_PATH, tokenOfPath } from "./links/token.ts";
import { PricingPage } from "./pricing/PricingPage.tsx";
import { isLegalPath, LegalLinks, LegalPage, TERMS_PATH } from "./legal/LegalPage.tsx";
import { TabTitle } from "./tabTitle.ts";
import type { Api } from "./workspace/api.ts";
import type { LocalServices } from "./offline/local.ts";
import type { RowService } from "./rows/store.ts";
import type { Connect } from "./workspace/connection.ts";
import { InvitePage } from "./workspace/InvitePage.tsx";
import { ConsentPage } from "./oauth/ConsentPage.tsx";
import { outcomeOf } from "./workspace/SlackConnection.tsx";
import type { Device } from "./install/device.ts";
import { isSettings, MEMBERS_PATH } from "./workspace/settings.ts";
import { INBOX_PATH, TRASH_PATH, Workspace } from "./workspace/Workspace.tsx";

/** What the workspace routes talk to: apps/server through `api`, apps/sync through `connect`, PowerSync through `rows`. */
export type Services = { api: Api; connect: Connect; rows: RowService; local?: LocalServices; device?: Device };

/** `links`: what a read-only link's public page uses, made apart from `services` so it never opens the workspace's. */
export type AppProps = {
  path: string;
  search: string;
  hash?: string;
  navigate?: (path: string, options?: { replace?: boolean }) => void;
  services?: () => Services;
  links?: () => LinkServices;
};

/** A screen with its name in the browser's tab (decision 0131). The workspace and a read-only link name their own. */
const titled = (what: string, screen: ReactNode) => (
  <>
    <TabTitle what={what} />
    {screen}
  </>
);

/**
 * Routes: the workspace at "/" and "/p/<id>" (with "?w=<workspace>" in links from emails), invite links at
 * "/invite#<secret>" (and "/invite?resume" back from Google), the public pricing calculator at "/pricing"
 * (docs/design/partner-demo.md), the beta terms at "/terms" and privacy notice at "/privacy" (decision 0107), a read-only link's page at "/s/<token>" (M2 PR 12c), and the OAuth consent screen at
 * "/oauth/authorize" (and "/oauth/authorize?resume" back from Google; M6 PR 4a). Services are
 * made on first use, so the pricing page never opens a socket and a link's page never opens the workspace's rows.
 */
export function App({ path, search, hash = "", navigate = () => {}, services, links }: AppProps) {
  if (path === "/pricing") return titled("Pricing", <PricingPage search={search} />);
  if (isLegalPath(path)) return titled(path === TERMS_PATH ? "Beta terms" : "Privacy notice", <LegalPage path={path} />);
  if (path.startsWith(LINK_PATH) && links !== undefined) {
    const token = tokenOfPath(path);
    if (token !== null) return <LinkPage key={token} token={token} {...links()} />;
  }
  if (services !== undefined) {
    // An AI tool asking to connect over OAuth (M6 PR 4a): the consent screen, with the workspace's API only.
    if (path === "/oauth/authorize") return titled("Connect an app", <ConsentPage api={services().api} search={search} />);
    if (path === "/invite") {
      const { api, local } = services();
      const onJoined = (workspaceId: string) => {
        // The workspace just joined is the one to open.
        local?.rememberWorkspace(null, workspaceId);
        navigate("/", { replace: true });
      };
      const params = new URLSearchParams(search);
      return titled("Invite", <InvitePage api={api} secret={hash.replace(/^#/, "")} onJoined={onJoined} resume={params.has("resume")} returned={params.get("error")} />);
    }
    if (path === "/" || isSettings(path) || path === INBOX_PATH || path === TRASH_PATH || path.startsWith("/p/")) {
      const { api, connect, rows, local, device } = services();
      // Google sign-in that failed comes back to "/" with ?error=<code> (M2 PR 7).
      const signInError = path === "/" ? new URLSearchParams(search).get("error") : null;
      return <Workspace api={api} connect={connect} rows={rows} path={path} hash={hash} wanted={new URLSearchParams(search).get("w")} navigate={navigate} signInError={signInError} slackOutcome={path === MEMBERS_PATH ? outcomeOf(new URLSearchParams(search).get("slack")) : null} {...(local === undefined ? {} : { local })} {...(device === undefined ? {} : { device })} />;
    }
  }
  return titled(
    "Page not found",
    <main className="page">
      <h1>Page not found</h1>
      <p>
        <a href="/">Go to the workspace</a> or <a href="/pricing">see the pricing calculator</a>
      </p>
      <LegalLinks />
    </main>,
  );
}
