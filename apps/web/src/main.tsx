import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App, type Services } from "./App.tsx";
import type { LinkServices } from "./links/LinkPage.tsx";
import { linkOpener } from "./links/session.ts";
import { LINK_PATH } from "./links/token.ts";
import "./styles.css";
import { createApi } from "./workspace/api.ts";
import { browserDevice, type DeviceWindow } from "./install/device.ts";
import { indexedDbServices } from "./offline/local.ts";
import { browserRows, sessionCheck } from "./rows/browser.ts";
import { EnvironmentNotice } from "./EnvironmentNotice.tsx";
import { syncConnector, syncUrl } from "./workspace/connection.ts";

function safeLocalStorage(): Storage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

/** Made once, on first use: one API client and one socket to apps/sync for the whole tab. */
export function lazyServices<T>(make: () => T): () => T {
  let made: T | undefined;
  return () => (made ??= make());
}

/** Made as the page loads rather than on first use: the browser says only once, early, that the app can be installed. */
const device = lazyServices(() => browserDevice(window as unknown as DeviceWindow, safeLocalStorage()));

const services = lazyServices(() => {
  const api = createApi(undefined, "", safeLocalStorage());
  // Written out as import.meta.env so Vite replaces it at build time.
  const env = { VITE_SYNC_URL: import.meta.env.VITE_SYNC_URL as string | undefined };
  const rows = browserRows({ origin: location.origin, token: api.powersyncToken, storage: safeLocalStorage(), signedIn: sessionCheck(api.account) });
  return { api, connect: syncConnector(syncUrl(env, location), api.syncToken).connect, rows, local: indexedDbServices, device: device() };
});

/** A read-only link's page (M2 PR 12c): its own API calls and socket, and nothing of the workspace's. */
const links = lazyServices<LinkServices>(() => ({
  open: linkOpener(),
  connector: (tokens: () => Promise<string>) => syncConnector(syncUrl({ VITE_SYNC_URL: import.meta.env.VITE_SYNC_URL as string | undefined }, location), tokens),
}));

/** Which copy of the app this is, set as it is built: nothing in production (decision 0137). */
const NOTICE = import.meta.env.VITE_ENVIRONMENT_NOTICE as string | undefined;

/** Follows the address bar: links inside the app push a path; back and forward re-render. */
export function Root({ where, history: h, services: s, links: l = links }: { where: Location; history: History; services: () => Services; links?: () => LinkServices }) {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const onPop = () => setVersion((v) => v + 1);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  // Replacing, after an invite, drops the invite's secret from the tab's history.
  const navigate = (path: string, { replace = false } = {}) => {
    const from = where.pathname;
    if (replace) h.replaceState(null, "", path);
    else {
      h.pushState(null, "", path);
      // What opens is read from its top, wherever the last one was scrolled to, as a loaded page is. A place on the page
      // already open is left to the page, which brings it into view. Back and forward are left to the browser.
      if (!path.includes("#") || where.pathname !== from) scrollTo(0, 0);
    }
    setVersion((v) => v + 1);
  };
  return <App path={where.pathname} search={where.search} hash={where.hash} navigate={navigate} services={s} links={l} />;
}

/** Mounts the app into `#root`. Exported so a test can mount it; the page calls it on load. */
export function mount(doc: Document = document, where: Location = location, h: History = history, s: () => Services = services, environment: string | undefined = NOTICE): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  const app = createRoot(root);
  app.render(
    <>
      <EnvironmentNotice text={environment} />
      <Root where={where} history={h} services={s} />
    </>,
  );
  return app;
}

/**
 * The offline app shell (step 8): registered only in built apps, so development always loads fresh code, and never
 * from a read-only link's page (M2 PR 12c), which keeps nothing in the browser of someone without an account.
 */
export function registerShell(nav: Pick<Navigator, "serviceWorker"> | undefined, production: boolean, path = "/"): boolean {
  if (!production || nav?.serviceWorker === undefined || path.startsWith(LINK_PATH)) return false;
  void nav.serviceWorker.register("/sw.js").catch(() => {
    // Without the worker the app still works online; it just won't open offline.
  });
  return true;
}

if (typeof document !== "undefined" && document.getElementById("root") !== null) {
  // Never for a read-only link's page, which installs nothing.
  if (!location.pathname.startsWith(LINK_PATH)) device();
  mount();
  registerShell(typeof navigator === "undefined" ? undefined : navigator, import.meta.env.PROD, location.pathname);
}
