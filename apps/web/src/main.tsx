import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App, type Services } from "./App.tsx";
import "./styles.css";
import { createApi } from "./workspace/api.ts";
import { indexedDbServices } from "./offline/local.ts";
import { browserRows, sessionCheck } from "./rows/browser.ts";
import { syncConnector, syncUrl } from "./workspace/connection.ts";

function safeLocalStorage(): Storage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

/** Made once, on first use: one API client and one socket to apps/sync for the whole tab. */
export function lazyServices(make: () => Services): () => Services {
  let made: Services | undefined;
  return () => (made ??= make());
}

const services = lazyServices(() => {
  const api = createApi();
  // Written out as import.meta.env so Vite replaces it at build time.
  const env = { VITE_SYNC_URL: import.meta.env.VITE_SYNC_URL as string | undefined };
  const rows = browserRows({ origin: location.origin, token: api.powersyncToken, storage: safeLocalStorage(), signedIn: sessionCheck(api.account) });
  return { api, connect: syncConnector(syncUrl(env, location), api.syncToken).connect, rows, local: indexedDbServices };
});

/** Follows the address bar: links inside the app push a path; back and forward re-render. */
export function Root({ where, history: h, services: s }: { where: Location; history: History; services: () => Services }) {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const onPop = () => setVersion((v) => v + 1);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  // Replacing, after an invite, drops the invite's secret from the tab's history.
  const navigate = (path: string, { replace = false } = {}) => {
    if (replace) h.replaceState(null, "", path);
    else h.pushState(null, "", path);
    setVersion((v) => v + 1);
  };
  return <App path={where.pathname} search={where.search} hash={where.hash} navigate={navigate} services={s} />;
}

/** Mounts the app into `#root`. Exported so a test can mount it; the page calls it on load. */
export function mount(doc: Document = document, where: Location = location, h: History = history, s: () => Services = services): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  const app = createRoot(root);
  app.render(<Root where={where} history={h} services={s} />);
  return app;
}

/** The offline app shell (step 8): registered only in built apps, so development always loads fresh code. */
export function registerShell(nav: Pick<Navigator, "serviceWorker"> | undefined, production: boolean): boolean {
  if (!production || nav?.serviceWorker === undefined) return false;
  void nav.serviceWorker.register("/sw.js").catch(() => {
    // Without the worker the app still works online; it just won't open offline.
  });
  return true;
}

if (typeof document !== "undefined" && document.getElementById("root") !== null) {
  mount();
  registerShell(typeof navigator === "undefined" ? undefined : navigator, import.meta.env.PROD);
}
