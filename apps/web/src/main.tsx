import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App, type Services } from "./App.tsx";
import "./styles.css";
import { createApi } from "./workspace/api.ts";
import { syncConnector, syncUrl } from "./workspace/connection.ts";

/** Made once, on first use: one API client and one socket to apps/sync for the whole tab. */
export function lazyServices(make: () => Services): () => Services {
  let made: Services | undefined;
  return () => (made ??= make());
}

const services = lazyServices(() => {
  const api = createApi();
  const env = (import.meta as ImportMeta & { env?: { VITE_SYNC_URL?: string } }).env ?? {};
  return { api, connect: syncConnector(syncUrl(env, location), api.syncToken).connect };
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

if (typeof document !== "undefined" && document.getElementById("root") !== null) mount();
