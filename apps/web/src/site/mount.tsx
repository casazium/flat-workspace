import { hydrateRoot, type Root } from "react-dom/client";
import { appOrigin } from "./address.ts";
import { HomePage } from "./HomePage.tsx";

/** Takes over the page the build wrote (prerender.tsx), so its price slider and chat demonstration work. */
export function mountSite(doc: Document): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  return hydrateRoot(root, <HomePage appUrl={appOrigin(root.dataset["app"])} />);
}
