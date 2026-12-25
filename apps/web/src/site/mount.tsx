import { createElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { NO_APP } from "./address.ts";
import { INTERACTIVE, isInteractive } from "./interactive.ts";

/** Takes over the page the build wrote (prerender.tsx), so its sliders, fields and demonstration work. */
export function mountSite(doc: Document): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  const { page, app } = root.dataset;
  if (!isInteractive(page) || app === undefined) throw new Error("the page doesn't say which it is");
  return hydrateRoot(root, createElement(INTERACTIVE[page], { appUrl: app === NO_APP ? null : app }));
}
