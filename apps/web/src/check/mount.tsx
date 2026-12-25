import { checkDrop, journal } from "@workspace/import/browser";
import { createRoot, type Root } from "react-dom/client";
import { CheckPage, type CheckServices } from "./CheckPage.tsx";

/** Offers text as a file to save: a link to an object URL, clicked and let go. Nothing goes over the network. */
export function saveText(doc: Document, name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = doc.createElement("a");
  link.href = url;
  link.download = name;
  doc.body.append(link);
  link.click();
  link.remove();
  // Revoked later, not at once: some browsers start the download only after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** sessionStorage, or nothing where a browser refuses it (some private modes); the crash journal then keeps nothing. */
export function sessionStore(win: Pick<Window, "sessionStorage">): Storage | null {
  try {
    return win.sessionStorage;
  } catch {
    return null;
  }
}

export function browserServices(win: Window & typeof globalThis, contactEmail: string | undefined, publicSite = false): CheckServices {
  return { home: publicSite ? "/" : undefined, check: checkDrop, journal: journal(sessionStore(win)), contactEmail, now: () => new Date(), save: (name, text) => saveText(win.document, name, text) };
}

/**
 * The page's own service worker, at /check/sw.js with the scope /check/: it keeps the page and the importer's worker,
 * so a check works offline once the page has loaded. Only in built pages, so development always loads fresh code.
 */
export function registerCheckShell(nav: Pick<Navigator, "serviceWorker"> | undefined, production: boolean): boolean {
  if (!production || nav?.serviceWorker === undefined) return false;
  void nav.serviceWorker.register("/check/sw.js", { scope: "/check/" }).catch(() => {
    // Without it the check still works online.
  });
  return true;
}

export function mountCheck(doc: Document, services: CheckServices): Root {
  const root = doc.getElementById("root");
  if (root === null) throw new Error("no #root element to mount into");
  const app = createRoot(root);
  app.render(<CheckPage services={services} />);
  return app;
}
