import { createRoot, type Root } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";

/** Mounts the app into `#root`. Exported so a test can mount it; the page calls it on load. */
export function mount(doc: Document = document, where: Location = location): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  const app = createRoot(root);
  app.render(<App path={where.pathname} search={where.search} />);
  return app;
}

if (typeof document !== "undefined" && document.getElementById("root") !== null) mount();
